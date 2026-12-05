const express = require('express');
const { SALARY, getSettings } = require('../db');
const { fail, num, str, oneOf, dateParam, money, round, transaction } = require('../util');
const { requireRole, requireAdmin } = require('../auth');
const { audit } = require('../audit');
const { FUNCTIONS, monthLabel, ofMonth, addMonths, currentMonth, salaryOf, sheetOf, sheetsOf, payroll, sourceOf, activityOf } = require('../payroll');
const { payslipPdf } = require('../payslip');
const { voucherParam, keepVoucher, voucherOf } = require('../vouchers');
const { deductionSources, checkSource, settleDeductions, syncRefunds, unsettle, autoDeductions } = require('../deductions');

const manager = requireRole('manager');
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const SOURCES = ['espèces', 'mobile money', 'poste'];
// A salary paid earlier and not entered: written on the agent's pay, never in the cash book (method
// 'hors caisse' has no account there) nor in a shift's money.
const PAID_BEFORE = 'hors caisse';
const SOURCE_LABEL = { espèces: 'espèces', 'mobile money': 'mobile money', poste: 'argent du poste', [PAID_BEFORE]: 'déjà payé, hors caisse' };

// Agents: the admin keeps the records and the salaries; the manager gives the advances and pays;
// the owner reads. An advance or a payment is an expense « Salaires » linked to the agent.
module.exports = function staffRoutes(db, { mailer }) {
  const router = express.Router();

  const monthParam = (value, label) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !MONTH.test(value)) fail(400, `${label} doit être au format AAAA-MM.`);
    return value;
  };
  const notAfterNow = (month) => {
    if (month > currentMonth(db)) fail(400, 'Choisissez un mois passé ou le mois en cours.');
    return month;
  };

  const select = 'SELECT st.*, u.name AS user_name FROM staff st LEFT JOIN users u ON u.id = st.user_id';
  function staffRow(id) {
    const st = db.prepare(`${select} WHERE st.id = ?`).get(id);
    if (!st) fail(404, 'Agent introuvable.');
    return { ...st, salary: salaryOf(db, st, currentMonth(db)).base };
  }

  // A team login linked to one record at most.
  function userParam(value, staffId = null) {
    if (value === undefined) return undefined;
    if (value === null || value === '' || value === 0) return null;
    const user = db.prepare("SELECT id, name FROM users WHERE id = ? AND role IN ('admin', 'manager', 'attendant', 'owner')").get(Number(value));
    if (!user) fail(400, 'Compte inconnu.');
    const other = db.prepare('SELECT name FROM staff WHERE user_id = ? AND id IS NOT ?').get(user.id, staffId);
    if (other) fail(409, `Ce compte est déjà relié à la fiche de ${other.name}.`, 'duplicate');
    return user.id;
  }

  // A month whose salary was paid and nothing is left to pay: no more deductions on it.
  const paidMonth = (sheet) => !!sheet && sheet.paid > 0.005 && sheet.due < 0.005;
  // The month deductions go to: this one, or the next once this one is paid.
  const openMonth = (staff) => {
    const month = currentMonth(db);
    return month >= staff.pay_from && paidMonth(sheetOf(db, staff, month)) ? addMonths(month, 1) : month;
  };
  // Credits over a month old kept by themselves (not for an agent gone, nor before their first month counted).
  const autoKeep = (staff) => {
    const month = openMonth(staff);
    if (month < staff.pay_from || (staff.left_on && staff.left_on < `${month}-01`)) return;
    transaction(db, () => {
      moveStranded(staff, month);
      autoDeductions(db, staff, month);
    });
  };
  // A deduction put on a month whose salary was already paid, after that payment, was never kept from it
  // (uncovered, or marked covered by version 42 from a payment of version 41): it goes to the month still open.
  const moveStranded = (staff, month) => {
    const rows = db
      .prepare(
        `SELECT d.id, d.pay_month, d.covered_at, d.created_at,
           (SELECT MAX(e.created_at) FROM expenses e WHERE e.staff_id = d.staff_id AND e.pay_month = d.pay_month AND e.pay_kind = 'salaire') AS salary_at
         FROM staff_deductions d
         WHERE d.staff_id = ? AND d.manual = 1 AND d.reason = 'retenue' AND d.refund_of IS NULL AND d.pay_month < ?`,
      )
      .all(staff.id, month)
      .filter((d) => !d.covered_at || !d.salary_at || d.salary_at < d.created_at);
    const paid = new Map();
    for (const d of rows) {
      if (!paid.has(d.pay_month)) paid.set(d.pay_month, paidMonth(sheetOf(db, staff, d.pay_month)));
      if (!paid.get(d.pay_month)) continue;
      db.prepare('DELETE FROM staff_deductions WHERE refund_of = ?').run(d.id);
      db.prepare('UPDATE staff_deductions SET pay_month = ?, covered_at = NULL, cover_unpaid = NULL WHERE id = ?').run(month, d.id);
    }
  };


  // A login linked to an agent: the credits it entered with nobody named become theirs (« Accordé par »).
  const grantedByLogin = (staffId, userId) => userId && db.prepare('UPDATE sales SET staff_id = ? WHERE staff_id IS NULL AND user_id = ?').run(staffId, userId);

  router.get('/staff', manager, (req, res) => {
    syncRefunds(db, currentMonth(db));
    for (const st of db.prepare('SELECT * FROM staff').all()) autoKeep(st);
    const month = notAfterNow(monthParam(req.query.month, 'Le mois') || currentMonth(db));
    const first = db.prepare('SELECT MIN(pay_from) AS m FROM staff').get().m;
    res.json({ ...payroll(db, month), firstMonth: first && first < currentMonth(db) ? first : currentMonth(db) });
  });

  router.get('/staff/:id', manager, (req, res) => {
    syncRefunds(db, currentMonth(db));
    const staff = staffRow(req.params.id);
    autoKeep(staff);
    // Up to this month, or the next one when a deduction already went to it (this month paid).
    const ahead = db.prepare('SELECT MAX(pay_month) AS m FROM staff_deductions WHERE staff_id = ? AND manual = 1').get(staff.id).m;
    const until = ahead && ahead > currentMonth(db) ? ahead : currentMonth(db);
    const months = sheetsOf(db, staff, until).reverse().map((m) => ({ ...m, activity: activityOf(db, staff, m.month) }));
    res.json({
      staff,
      salaries: db.prepare('SELECT from_month, amount FROM staff_salaries WHERE staff_id = ? ORDER BY from_month DESC').all(staff.id),
      months,
      // Credits over a month old granted by the agent, still owed: keep them or not, on the current month's
      // pay, or the next one once it is paid.
      toKeep: deductionSources(db, staff).toKeep,
      deductionMonth: openMonth(staff),
    });
  });

  router.get('/staff/:id/payslip.pdf', manager, (req, res) => {
    syncRefunds(db, currentMonth(db));
    const staff = staffRow(req.params.id);
    autoKeep(staff);
    const month = notAfterNow(monthParam(req.query.month, 'Le mois') || currentMonth(db));
    const sheet = sheetOf(db, staff, month);
    const vouchers = Object.fromEntries([...sheet.advances, ...sheet.payments].filter((e) => e.voucher).map((e) => [e.id, voucherOf(db, e.id)]));
    const pdf = payslipPdf({ staff, sheet, activity: activityOf(db, staff, month), vouchers, stationName: getSettings(db).stationName });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="bulletin-${staff.id}-${month}.pdf"`);
    res.send(pdf);
  });

  router.post('/staff', manager, requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = str(b.name, 'Le nom', { max: 100 });
    const phone = str(b.phone, 'Le téléphone', { required: false, max: 30 });
    const fn = oneOf(b.function, 'La fonction', FUNCTIONS);
    const hiredOn = dateParam(b.hiredOn, 'La date d’entrée');
    if (!hiredOn) fail(400, 'La date d’entrée est obligatoire.');
    const leftOn = dateParam(b.leftOn || undefined, 'La date de départ');
    if (leftOn && leftOn < hiredOn) fail(400, 'Le départ ne peut pas précéder l’entrée.');
    const payFrom = notAfterNow(monthParam(b.payFrom, 'Le mois de début de paie') || currentMonth(db));
    const salary = num(b.salary, 'Le salaire', { min: 0, max: 1e6 });
    const userId = userParam(b.userId) ?? null;
    const id = transaction(db, () => {
      const id = Number(
        db
          .prepare('INSERT INTO staff (name, phone, function, hired_on, left_on, pay_from, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(name, phone, fn, hiredOn, leftOn, payFrom, userId).lastInsertRowid,
      );
      db.prepare('INSERT INTO staff_salaries (staff_id, from_month, amount) VALUES (?, ?, ?)').run(id, payFrom, salary);
      grantedByLogin(id, userId);
      audit(db, req, { category: 'agents', action: 'staff_added', entity: 'staff', id, summary: `Agent ajouté : ${name} (${fn}, ${money(salary)} par mois dès ${monthLabel(payFrom)})` });
      return id;
    });
    res.status(201).json(staffRow(id));
  });

  router.put('/staff/:id', manager, requireAdmin, (req, res) => {
    const before = staffRow(req.params.id);
    const b = req.body || {};
    const name = b.name === undefined ? before.name : str(b.name, 'Le nom', { max: 100 });
    const phone = b.phone === undefined ? before.phone : str(b.phone, 'Le téléphone', { required: false, max: 30 });
    const fn = b.function === undefined ? before.function : oneOf(b.function, 'La fonction', FUNCTIONS);
    const hiredOn = b.hiredOn === undefined ? before.hired_on : dateParam(b.hiredOn, 'La date d’entrée') || fail(400, 'La date d’entrée est obligatoire.');
    const leftOn = b.leftOn === undefined ? before.left_on : dateParam(b.leftOn || undefined, 'La date de départ');
    if (leftOn && leftOn < hiredOn) fail(400, 'Le départ ne peut pas précéder l’entrée.');
    const userId = b.userId === undefined ? before.user_id : userParam(b.userId, before.id);
    const salary = num(b.salary, 'Le salaire', { min: 0, max: 1e6, required: false });
    const salaryFrom = monthParam(b.salaryFrom, 'Le mois du nouveau salaire') || currentMonth(db);
    if (salary != null && salaryFrom < before.pay_from) fail(400, `Le salaire ne peut pas changer avant ${monthLabel(before.pay_from)}.`);
    transaction(db, () => {
      db.prepare('UPDATE staff SET name = ?, phone = ?, function = ?, hired_on = ?, left_on = ?, user_id = ? WHERE id = ?').run(name, phone, fn, hiredOn, leftOn, userId, before.id);
      grantedByLogin(before.id, userId);
      const oldSalary = salary == null ? null : salaryOf(db, before, salaryFrom).base;
      if (salary != null) {
        db.prepare('INSERT INTO staff_salaries (staff_id, from_month, amount) VALUES (?, ?, ?) ON CONFLICT (staff_id, from_month) DO UPDATE SET amount = excluded.amount').run(before.id, salaryFrom, salary);
      }
      const changes = [
        name !== before.name ? `nom ${before.name} → ${name}` : null,
        fn !== before.function ? `${before.function} → ${fn}` : null,
        phone !== before.phone ? `téléphone ${before.phone || '—'} → ${phone || '—'}` : null,
        hiredOn !== before.hired_on ? `entrée le ${hiredOn}` : null,
        leftOn !== before.left_on ? (leftOn ? `parti le ${leftOn}` : 'départ retiré') : null,
        userId !== before.user_id ? (userId ? 'compte relié' : 'compte retiré') : null,
        salary != null && salary !== oldSalary ? `salaire ${money(oldSalary)} → ${money(salary)} dès ${monthLabel(salaryFrom)}` : null,
      ].filter(Boolean);
      if (changes.length) audit(db, req, { category: 'agents', action: 'staff_updated', entity: 'staff', id: before.id, summary: `Agent modifié : ${name} (${changes.join(', ')})`, before });
    });
    res.json(staffRow(before.id));
  });

  // An advance or a salary paid: an expense « Salaires » of the agent, counted for its month. From the
  // cash book (cash or mobile money), or from the open shift's money (an expense of that shift).
  function payOut(req, staff, { kind, month, date, amount, source, reason = null, voucher = null }) {
    let shift = null;
    if (source === 'poste') {
      shift = db.prepare("SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
      if (!shift) fail(409, 'Aucun poste ouvert.');
      if (shift.station_closed_at) fail(409, 'La station est fermée : faites l’ouverture pour continuer le poste.', 'station_closed');
    }
    const description = kind === 'avance' ? (reason ? `Avance à ${staff.name} : ${reason}` : `Avance sur salaire : ${staff.name}`) : `Salaire ${ofMonth(month)} : ${staff.name}`;
    const id = transaction(db, () => {
      const id = Number(
        db
          .prepare(
            `INSERT INTO expenses (expense_date, category, amount, description, beneficiary, method, shift_id, user_id, staff_id, pay_month, pay_kind)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(date, SALARY, amount, description, staff.name, source === 'poste' ? 'espèces' : source, shift?.id ?? null, req.user.id, staff.id, month, kind).lastInsertRowid,
      );
      if (voucher) keepVoucher(db, id, voucher, req.user.id);
      // The salary paid: the credits kept from it are paid by the agent.
      if (kind === 'salaire') settleDeductions(db, staff, month);
      audit(db, req, {
        category: 'agents',
        action: kind === 'avance' ? 'staff_advance' : 'staff_payment',
        entity: 'expenses',
        id,
        summary: `${kind === 'avance' ? 'Avance' : `Salaire ${ofMonth(month)}`} payé${kind === 'avance' ? 'e' : ''} à ${staff.name} : ${money(amount)} (${SOURCE_LABEL[source]}${shift ? ` n°${shift.id}` : ''})${reason ? ` — ${reason}` : ''}`,
      });
      return id;
    });
    const e = db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
    return { ...e, source: sourceOf(e) };
  }
  const today = () => db.prepare("SELECT date('now', 'localtime') AS d").get().d;
  const amountParam = (v) => round(num(v, 'Le montant', { min: 0.01, max: 1e6 }));

  router.post('/staff/:id/advances', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const b = req.body || {};
    const source = oneOf(b.source, 'D’où sort l’argent', SOURCES);
    // From the shift's money: today, like any expense of the shift.
    const date = source === 'poste' ? today() : dateParam(b.date, 'La date') || today();
    if (date > today()) fail(400, 'La date ne peut pas être après aujourd’hui.');
    const month = date.slice(0, 7);
    if (month < staff.pay_from) fail(400, `Rien n’est compté pour ${staff.name} avant ${monthLabel(staff.pay_from)}.`);
    const reason = str(b.reason, 'Le motif', { required: false, max: 200 }) || null;
    const voucher = b.voucher ? voucherParam(b.voucher) : null;
    res.status(201).json(payOut(req, staff, { kind: 'avance', month, date, amount: amountParam(b.amount), source, reason, voucher }));
  });

  router.post('/staff/:id/payments', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const b = req.body || {};
    const month = notAfterNow(monthParam(b.month, 'Le mois') || fail(400, 'Le mois est obligatoire.'));
    if (month < staff.pay_from) fail(400, `Rien n’est compté pour ${staff.name} avant ${monthLabel(staff.pay_from)}.`);
    const source = oneOf(b.source, 'D’où sort l’argent', [...SOURCES, PAID_BEFORE]);
    // The voucher (« bon de sortie »), when there is one.
    const voucher = b.voucher ? voucherParam(b.voucher) : null;
    // From the shift's money: today; else the day it was paid, never after today.
    const date = source === 'poste' ? today() : dateParam(b.date, 'La date') || today();
    if (date > today()) fail(400, 'La date ne peut pas être après aujourd’hui.');
    res.status(201).json(payOut(req, staff, { kind: 'salaire', month, date, amount: amountParam(b.amount), source, voucher }));
  });

  // A salary payment's or advance's voucher attached afterwards (or replaced).
  router.put('/staff/:id/operations/:expenseId/voucher', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const e = db.prepare("SELECT * FROM expenses WHERE id = ? AND staff_id = ? AND pay_kind IN ('salaire', 'avance')").get(Number(req.params.expenseId), staff.id);
    if (!e) fail(404, 'Paiement introuvable.');
    keepVoucher(db, e.id, voucherParam(req.body?.voucher), req.user.id);
    audit(db, req, { category: 'agents', action: 'salary_voucher', entity: 'expenses', id: e.id, summary: `Bon de sortie joint ${e.pay_kind === 'avance' ? 'à l’avance' : `au salaire ${ofMonth(e.pay_month)}`} de ${staff.name} (${money(e.amount)})` });
    res.json({ ok: true });
  });

  // The agent who granted a credit (admin): shown with their month's activity.
  router.put('/staff/credits/:saleId', manager, requireAdmin, (req, res) => {
    const sale = db.prepare("SELECT s.*, c.name AS customer_name FROM sales s JOIN customers c ON c.id = s.customer_id WHERE s.id = ? AND s.kind = 'credit'").get(req.params.saleId);
    if (!sale) fail(404, 'Crédit introuvable.');
    const staffId = req.body?.staffId ? staffRow(req.body.staffId).id : null;
    transaction(db, () => {
      db.prepare('UPDATE sales SET staff_id = ? WHERE id = ?').run(staffId, sale.id);
      const name = staffId ? staffRow(staffId).name : 'l’agent de son compte';
      audit(db, req, { category: 'agents', action: 'credit_agent', entity: 'sales', id: sale.id, summary: `Crédit de ${sale.customer_name} (${money(sale.amount)}) accordé par ${name}`, before: { staff_id: sale.staff_id } });
    });
    res.json({ sale_id: sale.id, staff_id: staffId });
  });

  // An amount entered wrongly, corrected from the agent's record; paid with a closed shift's money,
  // that shift is reconciled again.
  router.put('/staff/:id/operations/:expenseId', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const e = db.prepare('SELECT e.*, s.status AS shift_status FROM expenses e LEFT JOIN shifts s ON s.id = e.shift_id WHERE e.id = ? AND e.staff_id = ?').get(req.params.expenseId, staff.id);
    if (!e) fail(404, 'Opération introuvable.');
    const amount = amountParam(req.body?.amount);
    transaction(db, () => {
      db.prepare('UPDATE expenses SET amount = ? WHERE id = ?').run(amount, e.id);
      audit(db, req, {
        category: 'agents',
        action: 'staff_operation_corrected',
        entity: 'expenses',
        id: e.id,
        summary: `${e.pay_kind === 'avance' ? 'Avance' : 'Paiement de salaire'} corrigé${e.pay_kind === 'avance' ? 'e' : ''} : ${staff.name}, ${money(e.amount)} → ${money(amount)} (${monthLabel(e.pay_month)})`,
        before: e,
        after: { ...e, amount },
      });
      if (e.shift_status === 'closed') mailer.services.reconcile(e.shift_id);
    });
    const after = db.prepare('SELECT * FROM expenses WHERE id = ?').get(e.id);
    res.json({ ...after, source: sourceOf(after) });
  });

  // Cancelled from the agent's record: the expense goes (kept in the journal); paid with a shift's
  // money already closed, that shift is reconciled again.
  router.delete('/staff/:id/operations/:expenseId', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const e = db.prepare('SELECT e.*, s.status AS shift_status FROM expenses e LEFT JOIN shifts s ON s.id = e.shift_id WHERE e.id = ? AND e.staff_id = ?').get(req.params.expenseId, staff.id);
    if (!e) fail(404, 'Opération introuvable.');
    transaction(db, () => {
      db.prepare('DELETE FROM expenses WHERE id = ?').run(e.id);
      audit(db, req, {
        category: 'agents',
        action: 'staff_operation_deleted',
        entity: 'expenses',
        id: e.id,
        summary: `${e.pay_kind === 'avance' ? 'Avance' : 'Paiement de salaire'} annulé${e.pay_kind === 'avance' ? 'e' : ''} : ${staff.name}, ${money(e.amount)} (${monthLabel(e.pay_month)})`,
        before: e,
      });
      if (e.shift_status === 'closed') mailer.services.reconcile(e.shift_id);
    });
    res.status(204).end();
  });

  // ---------- Deductions, set by hand (src/deductions.js) ----------

  // What can be kept from the agent: the credits they granted still owed, the expenses they entered.
  router.get('/staff/:id/deductions/sources', manager, (req, res) => res.json(deductionSources(db, staffRow(req.params.id))));

  router.post('/staff/:id/deductions', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const b = req.body || {};
    const saleId = b.saleId ? Number(b.saleId) : null;
    // An expense to pay back (from the expense itself, or chosen on the record): referred to precisely.
    const expenseId = !saleId && b.expenseId ? Number(b.expenseId) : null;
    if (!saleId && !expenseId) fail(400, 'Choisissez un crédit ou une dépense.');
    const month = monthParam(b.month, 'Le mois') || openMonth(staff);
    const note = str(b.note, 'La remarque', { required: false, max: 200 }) || null;
    if (paidMonth(sheetOf(db, staff, month))) fail(409, `Le salaire ${ofMonth(month)} est déjà payé.`, 'month_paid');
    const id = transaction(db, () => {
      const source = checkSource(db, staff, { saleId, expenseId });
      const amount = round(num(b.amount ?? source.left, 'Le montant', { min: 0.01, max: 1e8 }));
      if (amount > source.left + 0.005) fail(400, `Au plus ${money(source.left)} sur ${saleId ? 'ce crédit' : 'cette dépense'}.`);
      const r = db
        .prepare("INSERT INTO staff_deductions (staff_id, sale_id, expense_id, source_at, amount, reason, pay_month, user_id, manual, note) VALUES (?, ?, ?, ?, ?, 'retenue', ?, ?, 1, ?)")
        .run(staff.id, saleId, expenseId, source.created_at, amount, month, req.user.id, note);
      const what = saleId ? `crédit de ${source.customer_name}` : `dépense n°${source.id} « ${source.description} » du ${source.expense_date}`;
      audit(db, req, { category: 'agents', action: 'staff_deduction', entity: 'staff', id: staff.id, summary: `Retenue sur le salaire ${ofMonth(month)} de ${staff.name} : ${money(amount)} (${what})` });
      return Number(r.lastInsertRowid);
    });
    res.status(201).json({ id });
  });

  // A deduction kept by itself, forgiven: it leaves this month and is not kept by itself again before the next.
  router.post('/staff/:id/deductions/:deductionId/forgive', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const d = db.prepare('SELECT * FROM staff_deductions WHERE id = ? AND staff_id = ? AND manual = 1 AND auto = 1').get(Number(req.params.deductionId), staff.id);
    if (!d) fail(404, 'Retenue introuvable.');
    if (d.covered_at) fail(409, 'Le salaire de ce mois est payé : la retenue est réglée.');
    transaction(db, () => {
      db.prepare('INSERT OR REPLACE INTO deduction_skips (staff_id, sale_id, source_at, user_id, month) VALUES (?, ?, ?, ?, ?)').run(staff.id, d.sale_id, d.source_at, req.user.id, d.pay_month);
      db.prepare('DELETE FROM staff_deductions WHERE id = ?').run(d.id);
      audit(db, req, { category: 'agents', action: 'staff_deduction_forgiven', entity: 'staff', id: staff.id, summary: `Retenue pardonnée à ${staff.name} pour ${monthLabel(d.pay_month)} : ${money(d.amount)} (reportée au mois suivant)`, before: d });
    });
    res.json({ ok: true });
  });

  router.delete('/staff/:id/deductions/:deductionId', manager, (req, res) => {
    const staff = staffRow(req.params.id);
    const d = db.prepare('SELECT * FROM staff_deductions WHERE id = ? AND staff_id = ? AND manual = 1').get(Number(req.params.deductionId), staff.id);
    if (!d) fail(404, 'Retenue introuvable.');
    transaction(db, () => {
      unsettle(db, d);
      db.prepare('DELETE FROM staff_deductions WHERE id = ?').run(d.id);
    });
    audit(db, req, { category: 'agents', action: 'staff_deduction_removed', entity: 'staff', id: staff.id, summary: `Retenue retirée du salaire ${ofMonth(d.pay_month)} de ${staff.name} : ${money(d.amount)}`, before: d });
    res.status(204).end();
  });

  return router;
};
