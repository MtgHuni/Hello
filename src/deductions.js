// Deductions from an agent's pay, set by hand on the agent's record (2026-12-01, the user's choice: nothing
// automatic): a credit the agent granted (up to what the customer still owes on it) or an expense they
// entered (up to its amount), kept from a month's pay. Rows of staff_deductions with manual = 1; the
// automatic rows of version 32 are left over and never counted.
const { round, fail } = require('./util');
const { creditAllocation } = require('./loyalty');
const { isShiftTransport } = require('./transport');

// The payment method once written for a credit settled by a deduction (versions 41 only, removed by 42).
const DEDUCTION_METHOD = 'retenue sur salaire';

// A month's deductions of an agent, with what each is about.
function deductionLines(db, staffId, month) {
  return db
    .prepare(
      `SELECT d.id, d.sale_id, d.expense_id, d.amount, d.note, d.created_at, d.covered_at, d.refund_of, d.auto,
         c.name AS customer_name, s.created_at AS sale_at, s.amount AS sale_amount, COALESCE(s.shift_id, e.shift_id) AS shift_id,
         e.description AS expense_description, e.expense_date AS expense_day, e.amount AS expense_amount
       FROM staff_deductions d
       LEFT JOIN sales s ON s.id = d.sale_id AND s.created_at = d.source_at LEFT JOIN customers c ON c.id = s.customer_id
       LEFT JOIN expenses e ON e.id = d.expense_id AND e.created_at = d.source_at
       WHERE d.staff_id = ? AND d.pay_month = ? AND d.manual = 1 ORDER BY d.id`,
    )
    .all(staffId, month);
}

// How a deduction reads: « Crédit de Marie du 12/09/2026 », « Dépense « Carton » du 03/10/2026 ».
function deductionLabel(d, date = (day) => day) {
  if (d.refund_of) return `Remboursé : crédit de ${d.customer_name || 'un client'}${d.sale_at ? ` du ${date(d.sale_at)}` : ''}`;
  const what = d.sale_id
    ? `Crédit de ${d.customer_name || 'un client'}${d.sale_at ? ` du ${date(d.sale_at)}` : ' (annulé)'}`
    : `Dépense n°${d.expense_id} ${d.expense_description ? `« ${d.expense_description} »` : '(annulée)'}${d.expense_day ? ` du ${date(d.expense_day)}` : ''}${d.expense_amount ? ` (${d.expense_amount.toFixed(2)} $)` : ''}`;
  return d.note ? `${what} · ${d.note}` : what;
}

// What is already kept for a source (from any agent).
const keptOn = (db, { saleId = null, expenseId = null, at }) =>
  db.prepare('SELECT ROUND(COALESCE(SUM(amount), 0), 2) AS v FROM staff_deductions WHERE manual = 1 AND sale_id IS ? AND expense_id IS ? AND source_at = ?').get(saleId, expenseId, at).v;

// What can be kept from an agent: the credits they granted that the customer still owes, the expenses they
// entered in the last three months; each with what is left to keep.
function deductionSources(db, staff) {
  const credits = db
    .prepare(
      `SELECT s.id, s.created_at, s.amount, s.shift_id, s.customer_id, c.name AS customer_name, p.name AS product_name, s.liters,
         date(s.created_at, 'localtime', '+1 month') < date('now', 'localtime') AS old
       FROM sales s JOIN customers c ON c.id = s.customer_id JOIN products p ON p.id = s.product_id
       WHERE s.kind = 'credit' AND NOT c.internal AND c.type != 'account'
         AND s.staff_id = ?
       ORDER BY s.created_at DESC, s.id DESC`,
    )
    .all(staff.id);
  const unpaid = new Map();
  for (const customerId of new Set(credits.map((c) => c.customer_id))) {
    for (const item of creditAllocation(db, customerId)) if (!item.old) unpaid.set(item.id, item.unpaid);
  }
  const creditRows = credits
    .map((c) => ({ ...c, unpaid: unpaid.get(c.id) || 0 }))
    .map((c) => ({ ...c, left: round(c.unpaid - keptOn(db, { saleId: c.id, at: c.created_at })) }))
    .filter((c) => c.left > 0.005);
  // Any expense of the last three months (never an agent's own pay), with what is left to keep on it.
  const expenses = db
    .prepare(
      `SELECT id, created_at, expense_date, amount, category, description, beneficiary, shift_id FROM expenses
       WHERE staff_id IS NULL AND repaid_by IS NULL AND expense_date >= date('now', 'localtime', '-3 months')
         AND (client_ref IS NULL OR client_ref != 'transport-' || shift_id)
       ORDER BY expense_date DESC, id DESC`,
    )
    .all()
    .map((e) => ({ ...e, left: round(e.amount - keptOn(db, { expenseId: e.id, at: e.created_at })) }))
    .filter((e) => e.left > 0.005);
  // Every credit still owed and not kept yet, at once (those over a month old are kept by themselves).
  return { credits: creditRows, expenses, toKeep: creditRows };
}

// The source checked and what can still be kept on it.
function checkSource(db, staff, { saleId, expenseId }) {
  if (expenseId) return expenseSource(db, expenseId);
  const found = deductionSources(db, staff);
  const source = found.credits.find((c) => c.id === saleId);
  if (source) return source;
  const sale = db
    .prepare('SELECT s.kind, s.staff_id, s.customer_id, c.type, c.internal, st.name AS agent FROM sales s JOIN customers c ON c.id = s.customer_id LEFT JOIN staff st ON st.id = s.staff_id WHERE s.id = ?')
    .get(saleId);
  if (!sale || sale.kind !== 'credit') fail(400, 'Ce crédit n’existe plus (annulé ou payé à la pompe).', 'not_deductible');
  if (sale.staff_id !== staff.id) fail(400, sale.agent ? `Ce crédit a été accordé par ${sale.agent}.` : 'Ce crédit n’a pas d’agent : choisissez « Accordé par… » sur le poste.', 'not_deductible');
  if (sale.type === 'account' || sale.internal) fail(400, 'Le crédit d’un abonné ou d’un client interne ne se retient pas.', 'not_deductible');
  if (unpaidOf(db, sale.customer_id, saleId) < 0.005) fail(400, 'Ce crédit est déjà payé par le client.', 'not_deductible');
  fail(400, 'Ce crédit est déjà retenu.', 'not_deductible');
}

// An expense kept from an agent's pay: what is left to keep on it (any agent).
function expenseSource(db, expenseId) {
  const e = db.prepare('SELECT id, created_at, expense_date, amount, category, description, staff_id, shift_id, client_ref, repaid_by FROM expenses WHERE id = ?').get(expenseId);
  if (!e) fail(400, 'Cette dépense n’existe plus.', 'not_deductible');
  // The shift's transport (Réglages) is the station's, never kept from an agent.
  if (isShiftTransport(e)) fail(400, 'Le transport du poste ne se retient pas.', 'not_deductible');
  if (e.staff_id) fail(400, 'C’est déjà de l’argent donné à un agent (avance ou salaire).', 'not_deductible');
  if (e.repaid_by) fail(400, 'Cette dépense est déjà remboursée par une entrée de caisse.', 'not_deductible');
  const left = round(e.amount - keptOn(db, { expenseId: e.id, at: e.created_at }));
  if (left < 0.005) fail(400, 'Cette dépense est déjà retenue en entier.', 'not_deductible');
  return { ...e, left };
}

// The deductions made on expenses, by expense: who, how much, on which month's pay.
function expenseDeductions(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = db
    .prepare(
      `SELECT d.id, d.expense_id, d.amount, d.pay_month, d.staff_id, st.name AS agent FROM staff_deductions d JOIN staff st ON st.id = d.staff_id
       JOIN expenses e ON e.id = d.expense_id AND e.created_at = d.source_at
       WHERE d.manual = 1 AND d.reason = 'retenue' AND d.refund_of IS NULL AND d.expense_id IN (${ids.map(() => '?').join(',')}) ORDER BY d.id`,
    )
    .all(...ids);
  for (const r of rows) out.set(r.expense_id, [...(out.get(r.expense_id) || []), r]);
  return out;
}

// The salary of a month paid: each credit kept that month is covered for the station (the agent paid it),
// with what the customer still owed on it then. The customer still owes it.
function settleDeductions(db, staff, month) {
  const rows = db
    .prepare(
      `SELECT d.id, d.sale_id, s.customer_id FROM staff_deductions d JOIN sales s ON s.id = d.sale_id AND s.created_at = d.source_at
       WHERE d.staff_id = ? AND d.pay_month = ? AND d.manual = 1 AND d.reason = 'retenue' AND d.refund_of IS NULL AND d.covered_at IS NULL`,
    )
    .all(staff.id, month);
  for (const d of rows) {
    db.prepare("UPDATE staff_deductions SET covered_at = datetime('now'), cover_unpaid = ? WHERE id = ?").run(unpaidOf(db, d.customer_id, d.sale_id), d.id);
  }
  return rows.length;
}

// What a customer still owes on one credit.
function unpaidOf(db, customerId, saleId) {
  return creditAllocation(db, customerId).find((i) => !i.old && i.id === saleId)?.unpaid ?? 0;
}

// The customer pays a covered credit: that money goes back to the agent, on the current month's pay
// (rows « rendu », refund_of the deduction; a payment cancelled takes it back). Run before the pay is read.
function syncRefunds(db, month) {
  const covered = db
    .prepare(
      `SELECT d.*, s.customer_id, s.id AS live_sale,
         (SELECT ROUND(COALESCE(-SUM(r.amount), 0), 2) FROM staff_deductions r WHERE r.refund_of = d.id) AS refunded
       FROM staff_deductions d LEFT JOIN sales s ON s.id = d.sale_id AND s.created_at = d.source_at
       WHERE d.manual = 1 AND d.reason = 'retenue' AND d.covered_at IS NOT NULL AND d.sale_id IS NOT NULL`,
    )
    .all();
  const insert = db.prepare(
    "INSERT INTO staff_deductions (staff_id, sale_id, source_at, amount, reason, pay_month, manual, refund_of) VALUES (?, ?, ?, ?, 'rendu', ?, 1, ?)",
  );
  let moves = 0;
  for (const d of covered) {
    const unpaid = d.live_sale ? unpaidOf(db, d.customer_id, d.sale_id) : 0;
    if (d.cover_unpaid == null) {
      // Covered before version 42: what was owed is taken as it stands now.
      db.prepare('UPDATE staff_deductions SET cover_unpaid = ? WHERE id = ?').run(unpaid, d.id);
      d.cover_unpaid = unpaid;
    }
    const repaid = round(Math.max(0, Math.min(d.amount, d.cover_unpaid - unpaid)));
    const delta = round(repaid - d.refunded);
    if (Math.abs(delta) >= 0.005) {
      insert.run(d.staff_id, d.sale_id, d.source_at, -delta, month, d.id);
      moves++;
    }
  }
  return moves;
}

// What the agents have covered and the customers still owe them: not the station's to collect.
function coveredOutstanding(db) {
  return round(
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS v FROM staff_deductions
         WHERE manual = 1 AND sale_id IS NOT NULL AND ((reason = 'retenue' AND covered_at IS NOT NULL) OR refund_of IS NOT NULL)`,
      )
      .get().v,
  );
}

// The covered credits of customers, with the agent: « couvert par retenue · Paul » on their statement.
function coveredSales(db, customerId) {
  return new Map(
    db
      .prepare(
        `SELECT d.sale_id, st.name FROM staff_deductions d JOIN staff st ON st.id = d.staff_id JOIN sales s ON s.id = d.sale_id AND s.created_at = d.source_at
         WHERE s.customer_id = ? AND d.manual = 1 AND d.reason = 'retenue' AND d.covered_at IS NOT NULL`,
      )
      .all(customerId)
      .map((r) => [r.sale_id, r.name]),
  );
}

// A deduction removed: only while nothing was given back for it.
function unsettle(db, deduction) {
  if (deduction.refund_of) fail(409, 'Un remboursement ne se retire pas.');
  const back = db.prepare('SELECT COUNT(*) AS n FROM staff_deductions WHERE refund_of = ?').get(deduction.id).n;
  if (back) fail(409, 'Le client a déjà payé une partie de ce crédit : la retenue ne se retire plus.');
}

// A credit over a month old, still owed and not kept, is kept by itself on the month still open, unless it
// was forgiven for that month. A deduction not covered yet shrinks when the customer pays first.
function autoDeductions(db, staff, month) {
  // A credit cancelled (or corrected to another time) after it was kept: its deduction, not covered yet, goes.
  db.prepare(
    `DELETE FROM staff_deductions WHERE staff_id = ? AND manual = 1 AND reason = 'retenue' AND covered_at IS NULL AND sale_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = staff_deductions.sale_id AND s.created_at = staff_deductions.source_at)`,
  ).run(staff.id);
  // Customer paid before the salary: an uncovered deduction never keeps more than is still owed.
  const open = db
    .prepare(
      `SELECT d.id, d.amount, d.sale_id, d.source_at, s.customer_id FROM staff_deductions d JOIN sales s ON s.id = d.sale_id AND s.created_at = d.source_at
       WHERE d.staff_id = ? AND d.manual = 1 AND d.reason = 'retenue' AND d.covered_at IS NULL ORDER BY d.id DESC`,
    )
    .all(staff.id);
  for (const d of open) {
    const owed = unpaidOf(db, d.customer_id, d.sale_id);
    const kept = keptOn(db, { saleId: d.sale_id, at: d.source_at });
    const excess = round(kept - owed);
    if (excess < 0.005) continue;
    if (excess >= d.amount - 0.005) db.prepare('DELETE FROM staff_deductions WHERE id = ?').run(d.id);
    else db.prepare('UPDATE staff_deductions SET amount = ? WHERE id = ?').run(round(d.amount - excess), d.id);
  }
  const skipped = db.prepare('SELECT 1 FROM deduction_skips WHERE staff_id = ? AND sale_id = ? AND source_at = ? AND month = ?');
  const insert = db.prepare(
    "INSERT INTO staff_deductions (staff_id, sale_id, source_at, amount, reason, pay_month, manual, auto) VALUES (?, ?, ?, ?, 'retenue', ?, 1, 1)",
  );
  let made = 0;
  for (const c of deductionSources(db, staff).credits) {
    if (!c.old || c.left < 0.005 || skipped.get(staff.id, c.id, c.created_at, month)) continue;
    insert.run(staff.id, c.id, c.created_at, c.left, month);
    made++;
  }
  return made;
}

module.exports = { expenseDeductions, autoDeductions, deductionLines, deductionLabel, deductionSources, checkSource, settleDeductions, syncRefunds, coveredOutstanding, coveredSales, unsettle, DEDUCTION_METHOD };
