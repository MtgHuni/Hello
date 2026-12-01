const express = require('express');
const { getSettings } = require('../db');
const { requireRole, requireAdmin } = require('../auth');
const { audit } = require('../audit');
const { fail, num, str, transaction } = require('../util');
const { emailParam } = require('./mail');
const { customerNamed, mergeCustomers } = require('./customers');
const { refreshCustomer } = require('../loyalty');
const { rentsOf, rentSheet, rentHistory, rentPdf, RENT } = require('../rent');
const { monthLabel } = require('../payroll');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const thisMonth = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
function monthParam(value, label = 'Le mois') {
  const m = value ? String(value) : thisMonth();
  if (!MONTH_RE.test(m)) fail(400, `${label} est invalide.`);
  return m;
}

// The station's rent: its own section « Loyer » (#/loyer), one landlord. Behind the scenes the landlord
// is a customer « Interne » (the attendants pick them for the fuel they take, never owed), named by
// the setting rent_landlord.
module.exports = function rentRoutes(db) {
  const router = express.Router();
  const manager = requireRole('manager');
  const pdf = (res, buffer, name) => res.type('application/pdf').set('Content-Disposition', `inline; filename="${name}"`).send(buffer);

  const landlordId = () =>
    Number(db.prepare("SELECT value FROM settings WHERE key = 'rent_landlord'").get()?.value) || db.prepare('SELECT customer_id FROM rents LIMIT 1').get()?.customer_id || null;
  const landlordRow = () => {
    const id = landlordId();
    return id ? db.prepare('SELECT id, name, phone, email, address FROM customers WHERE id = ?').get(id) || null : null;
  };
  const needLandlord = () => landlordRow() || fail(400, 'Ajoutez d’abord le propriétaire.', 'no_landlord');
  const before = (id) => db.prepare('SELECT id, created_at, amount, note FROM old_debts WHERE customer_id = ? ORDER BY created_at, id').all(id);
  // Every fuel credit the landlord took, newest first, with its month.
  const fuelOf = (id) =>
    db
      .prepare(
        `SELECT s.id, s.created_at, s.shift_id, s.liters, s.unit_price, s.amount, p.name AS product_name, strftime('%Y-%m', s.created_at, 'localtime') AS month
         FROM sales s JOIN products p ON p.id = s.product_id WHERE s.customer_id = ? AND s.kind = 'credit' ORDER BY s.created_at DESC, s.id DESC`,
      )
      .all(id);
  const state = (month) => {
    const c = landlordRow();
    if (!c) return { month, landlord: null, rents: [], sheet: null, before: [], fuel: [], history: [] };
    const until = month > thisMonth() ? month : thisMonth();
    const rents = rentsOf(db, c.id);
    // The fuel of months before the first rent: not counted in the rent.
    const outside = rents.length ? fuelOf(c.id).filter((f) => f.month < rents[0].from_month) : fuelOf(c.id);
    return { month, landlord: c, rents, sheet: rentSheet(db, c.id, month), before: before(c.id), fuel: fuelOf(c.id), outside, history: rentHistory(db, c.id, until).reverse() };
  };

  router.get('/rent', manager, (req, res) => res.json(state(monthParam(req.query.month))));

  // The landlord's details. A first landlord whose name is already a customer takes that record.
  router.put('/rent/landlord', requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = str(b.name, 'Le nom du propriétaire', { max: 120 });
    const phone = str(b.phone, 'Le téléphone', { required: false, max: 30 }) || null;
    const email = emailParam(b.email);
    const address = str(b.address, 'L’adresse', { required: false, max: 200 }) || null;
    const current = landlordRow();
    transaction(db, () => {
      let id = current?.id;
      // A customer of that name: the landlord is that record (asked first when the landlord has one already,
      // whose operations and rent then move to it).
      const picked = b.customerId ? db.prepare('SELECT id, name FROM customers WHERE id = ?').get(Number(b.customerId)) || fail(404, 'Client introuvable.') : null;
      const other = picked && picked.id !== id ? picked : customerNamed(db, name, id || 0);
      if (other && id) {
        if (!b.link) fail(409, `Un client s’appelle déjà « ${other.name} ».`, 'landlord_link', { customer: other.name });
        const row = (cid) => db.prepare('SELECT c.*, (SELECT login FROM users WHERE customer_id = c.id) AS login FROM customers c WHERE c.id = ?').get(cid);
        const from = row(id);
        const into = row(other.id);
        if (from.login && into.login) fail(409, `${from.name} et ${into.name} ont chacun un accès client.`, 'both_logins');
        mergeCustomers(db, from, into);
      }
      if (other) id = other.id;
      // The landlord's name stays unique once the record is chosen.
      const namesake = picked && customerNamed(db, name, id);
      if (namesake) fail(409, `Un client s’appelle déjà « ${namesake.name} ».`, 'duplicate');
      if (id) {
        // A customer record taken as the landlord keeps what the form leaves empty.
        const was = other ? db.prepare('SELECT phone, email, address FROM customers WHERE id = ?').get(id) : {};
        db.prepare("UPDATE customers SET name = ?, phone = ?, email = ?, address = ?, type = 'individual', internal = 1, needs_review = 0, active = 1 WHERE id = ?").run(
          name,
          phone ?? was.phone ?? null,
          email ?? was.email ?? null,
          address ?? was.address ?? null,
          id,
        );
      } else {
        id = Number(db.prepare("INSERT INTO customers (type, internal, name, phone, email, address) VALUES ('individual', 1, ?, ?, ?, ?)").run(name, phone, email, address).lastInsertRowid);
      }
      db.prepare("INSERT INTO settings (key, value) VALUES ('rent_landlord', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(id));
      refreshCustomer(db, id);
      audit(db, req, { category: 'clients', action: 'landlord', entity: 'customers', id, summary: `Propriétaire : ${name}`, before: current, after: { name, phone, email, address } });
    });
    res.json(state(monthParam(b.month)));
  });

  // The landlord removed with everything of the rent: rent lines, fuel before the app, the setting; their
  // record too when nothing else is on it (fuel credits stay with their shifts, the record then stays « Interne »).
  router.delete('/rent/landlord', requireAdmin, (req, res) => {
    const c = needLandlord();
    let kept = false;
    transaction(db, () => {
      const was = { landlord: c, rents: rentsOf(db, c.id), before: before(c.id) };
      db.prepare('DELETE FROM rents WHERE customer_id = ?').run(c.id);
      db.prepare('DELETE FROM old_debts WHERE customer_id = ?').run(c.id);
      db.prepare("DELETE FROM settings WHERE key = 'rent_landlord'").run();
      const used =
        db.prepare('SELECT (SELECT COUNT(*) FROM sales WHERE customer_id = ?) + (SELECT COUNT(*) FROM payments WHERE customer_id = ?) + (SELECT COUNT(*) FROM purchase_requests WHERE customer_id = ?) + (SELECT COUNT(*) FROM users WHERE customer_id = ?) AS n').get(c.id, c.id, c.id, c.id).n;
      if (used) kept = true;
      else {
        for (const t of ['mail_log', 'customer_mail_prefs', 'customer_price_deltas', 'mail_tokens']) db.prepare(`DELETE FROM ${t} WHERE customer_id = ?`).run(c.id);
        db.prepare('DELETE FROM customers WHERE id = ?').run(c.id);
      }
      audit(db, req, { category: 'clients', action: 'landlord_removed', entity: 'customers', id: c.id, summary: `Propriétaire ${c.name} supprimé${kept ? ' (sa fiche client reste, avec son carburant pris)' : ''}`, before: was });
    });
    res.json({ ...state(monthParam(req.query.month)), kept });
  });

  // A rent from a month on (0 ends it).
  router.put('/rent', requireAdmin, (req, res) => {
    const c = needLandlord();
    const amount = num(req.body?.amount, 'Le loyer', { min: 0, max: 1e7 });
    const from = monthParam(req.body?.from, 'Le mois de départ');
    const was = rentsOf(db, c.id);
    db.prepare('INSERT INTO rents (customer_id, from_month, amount) VALUES (?, ?, ?) ON CONFLICT (customer_id, from_month) DO UPDATE SET amount = excluded.amount').run(c.id, from, amount);
    audit(db, req, { category: 'clients', action: 'rent', entity: 'customers', id: c.id, summary: `Loyer de ${c.name} : ${amount} $ par mois dès ${from}`, before: was, after: rentsOf(db, c.id) });
    res.json(state(monthParam(req.body?.month)));
  });

  // A rent line corrected (amount, first month) or removed.
  const rentLine = (c, from) => db.prepare('SELECT * FROM rents WHERE customer_id = ? AND from_month = ?').get(c.id, from) || fail(404, 'Ligne introuvable.');
  router.put('/rent/lines/:from', requireAdmin, (req, res) => {
    const c = needLandlord();
    const line = rentLine(c, req.params.from);
    const amount = num(req.body?.amount, 'Le loyer', { min: 0, max: 1e7 });
    const from = monthParam(req.body?.from, 'Le mois de départ');
    const was = rentsOf(db, c.id);
    transaction(db, () => {
      if (from !== line.from_month && db.prepare('SELECT 1 FROM rents WHERE customer_id = ? AND from_month = ?').get(c.id, from)) fail(409, `Un loyer commence déjà en ${monthLabel(from)}.`, 'duplicate');
      db.prepare('UPDATE rents SET from_month = ?, amount = ? WHERE customer_id = ? AND from_month = ?').run(from, amount, c.id, line.from_month);
      audit(db, req, { category: 'clients', action: 'rent', entity: 'customers', id: c.id, summary: `Loyer de ${c.name} corrigé : ${amount} $ par mois dès ${from}`, before: was, after: rentsOf(db, c.id) });
    });
    res.json(state(monthParam(req.body?.month)));
  });
  router.delete('/rent/lines/:from', requireAdmin, (req, res) => {
    const c = needLandlord();
    const line = rentLine(c, req.params.from);
    const was = rentsOf(db, c.id);
    db.prepare('DELETE FROM rents WHERE customer_id = ? AND from_month = ?').run(c.id, line.from_month);
    audit(db, req, { category: 'clients', action: 'rent', entity: 'customers', id: c.id, summary: `Loyer de ${c.name} dès ${line.from_month} supprimé`, before: was, after: rentsOf(db, c.id) });
    res.json(state(monthParam(req.query.month)));
  });

  // The fuel taken before the app: an old debt of the landlord's record, never owed, rent paid ahead.
  router.post('/rent/before', manager, (req, res) => {
    const c = needLandlord();
    const amount = Math.round(num(req.body?.amount, 'Le montant', { min: 0.01, max: 1e8 }) * 100) / 100;
    const note = str(req.body?.note, 'La remarque', { required: false, max: 200 }) || null;
    const id = Number(db.prepare('INSERT INTO old_debts (customer_id, amount, note, user_id) VALUES (?, ?, ?, ?)').run(c.id, amount, note, req.user.id).lastInsertRowid);
    audit(db, req, { category: 'clients', action: 'rent_before', entity: 'old_debts', id, summary: `Carburant pris avant l’application par ${c.name} : ${amount.toFixed(2)} $${note ? ` (${note})` : ''}` });
    res.status(201).json(state(monthParam(req.body?.month)));
  });
  router.put('/rent/before/:id', manager, (req, res) => {
    const c = needLandlord();
    const d = db.prepare('SELECT * FROM old_debts WHERE id = ? AND customer_id = ?').get(Number(req.params.id), c.id);
    if (!d) fail(404, 'Ligne introuvable.');
    const amount = Math.round(num(req.body?.amount, 'Le montant', { min: 0.01, max: 1e8 }) * 100) / 100;
    const note = str(req.body?.note, 'La remarque', { required: false, max: 200 }) || null;
    db.prepare('UPDATE old_debts SET amount = ?, note = ? WHERE id = ?').run(amount, note, d.id);
    audit(db, req, { category: 'clients', action: 'rent_before', entity: 'old_debts', id: d.id, summary: `Carburant pris avant l’application corrigé : ${amount.toFixed(2)} $`, before: d, after: { amount, note } });
    res.json(state(monthParam(req.body?.month)));
  });
  router.delete('/rent/before/:id', manager, (req, res) => {
    const c = needLandlord();
    const d = db.prepare('SELECT * FROM old_debts WHERE id = ? AND customer_id = ?').get(Number(req.params.id), c.id);
    if (!d) fail(404, 'Ligne introuvable.');
    db.prepare('DELETE FROM old_debts WHERE id = ?').run(d.id);
    audit(db, req, { category: 'clients', action: 'rent_before_removed', entity: 'old_debts', id: d.id, summary: `Carburant pris avant l’application retiré : ${d.amount.toFixed(2)} $`, before: d });
    res.json(state(monthParam(req.query.month)));
  });

  router.get('/rent.pdf', manager, (req, res) => {
    const c = needLandlord();
    const month = monthParam(req.query.month);
    const sheet = rentSheet(db, c.id, month);
    if (!sheet) fail(404, 'Pas de loyer pour ce mois.');
    const file = db.prepare('SELECT data FROM expense_files WHERE expense_id = ?');
    const vouchers = Object.fromEntries(sheet.cash.filter((e) => e.voucher).map((e) => [e.id, Buffer.from(file.get(e.id).data)]));
    pdf(res, rentPdf({ landlord: c, sheet, vouchers, stationName: getSettings(db).stationName }), `loyer-${month}.pdf`);
  });

  // The voucher (« bon de sortie »): a JPEG reduced on the phone, 3 MB at most.
  function voucherParam(value) {
    const data = Buffer.from(typeof value === 'string' ? value : '', 'base64');
    if (!data.length) fail(400, 'Joignez la photo du bon de sortie.', 'voucher_required');
    if (data[0] !== 0xff || data[1] !== 0xd8 || data.length > 3e6) fail(400, 'Photo du bon de sortie illisible.');
    return data;
  }
  const keepVoucher = (expenseId, data, userId) =>
    db
      .prepare(
        "INSERT INTO expense_files (expense_id, mime, data, user_id) VALUES (?, ?, ?, ?) ON CONFLICT (expense_id) DO UPDATE SET data = excluded.data, user_id = excluded.user_id, created_at = datetime('now')",
      )
      .run(expenseId, 'image/jpeg', data, userId);

  // Paying the rent: an expense « Loyer » from the till, the mobile money or the open shift's money,
  // with its voucher.
  router.post('/rent/payments', manager, (req, res) => {
    const c = needLandlord();
    if (!rentsOf(db, c.id).length) fail(400, 'Définissez d’abord le loyer.');
    const b = req.body || {};
    const amount = Math.round(num(b.amount, 'Le montant', { min: 0.01, max: 1e8 }) * 100) / 100;
    const source = ['caisse', 'mobile money', 'poste'].includes(b.source) ? b.source : fail(400, 'Choisissez d’où vient l’argent.');
    const data = voucherParam(b.voucher);
    let shiftId = null;
    if (source === 'poste') {
      shiftId = db.prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get()?.id;
      if (!shiftId) fail(409, 'Aucun poste ouvert : payez avec la caisse ou le mobile money.', 'no_open_shift');
    }
    const month = thisMonth();
    const id = transaction(db, () => {
      const e = db
        .prepare(
          `INSERT INTO expenses (expense_date, category, amount, description, beneficiary, method, shift_id, user_id)
           VALUES (date('now', 'localtime'), ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(RENT, amount, `Loyer ${monthLabel(month)}`, c.name, source === 'mobile money' ? 'mobile money' : 'espèces', shiftId, req.user.id);
      const expenseId = Number(e.lastInsertRowid);
      keepVoucher(expenseId, data, req.user.id);
      const from = source === 'poste' ? `argent du poste n°${shiftId}` : source;
      audit(db, req, { category: 'caisse', action: 'rent_payment', entity: 'expenses', id: expenseId, summary: `Loyer payé à ${c.name} : ${amount.toFixed(2)} $ (${from}), bon de sortie joint` });
      return expenseId;
    });
    res.status(201).json({ id, ...state(month) });
  });

  // A voucher attached afterwards to an expense « Loyer » (or replaced), and the picture itself.
  const rentExpense = (id) => {
    const e = db.prepare('SELECT id, category, amount, expense_date FROM expenses WHERE id = ?').get(id);
    if (!e) fail(404, 'Dépense introuvable.');
    if (e.category !== RENT) fail(400, 'Le bon de sortie se joint à un paiement du loyer.');
    return e;
  };
  router.put('/expenses/:id/voucher', manager, (req, res) => {
    const e = rentExpense(Number(req.params.id));
    keepVoucher(e.id, voucherParam(req.body?.voucher), req.user.id);
    audit(db, req, { category: 'caisse', action: 'rent_voucher', entity: 'expenses', id: e.id, summary: `Bon de sortie joint au loyer du ${e.expense_date} (${e.amount.toFixed(2)} $)` });
    res.json({ ok: true });
  });
  router.get('/expenses/:id/voucher', manager, (req, res) => {
    const f = db.prepare('SELECT mime, data FROM expense_files WHERE expense_id = ?').get(Number(req.params.id));
    if (!f) fail(404, 'Pas de bon de sortie.');
    res.type(f.mime).set('Cache-Control', 'private, max-age=3600').send(Buffer.from(f.data));
  });

  return router;
};
