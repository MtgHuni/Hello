// Deductions from an agent's pay, set by hand on the agent's record (2026-12-01, the user's choice: nothing
// automatic): a credit the agent granted (up to what the customer still owes on it) or an expense they
// entered (up to its amount), kept from a month's pay. Rows of staff_deductions with manual = 1; the
// automatic rows of version 32 are left over and never counted.
const { round, fail } = require('./util');
const { creditAllocation, refreshCustomer } = require('./loyalty');

// The payment method of a credit settled by a deduction from an agent's salary: no money moves (the salary
// paid is that much smaller), so the cash book, the shifts and the receipts leave it out.
const DEDUCTION_METHOD = 'retenue sur salaire';

// A month's deductions of an agent, with what each is about.
function deductionLines(db, staffId, month) {
  return db
    .prepare(
      `SELECT d.id, d.sale_id, d.expense_id, d.amount, d.note, d.created_at, d.payment_id,
         c.name AS customer_name, s.created_at AS sale_at, s.amount AS sale_amount,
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
  const what = d.sale_id
    ? `Crédit de ${d.customer_name || 'un client'}${d.sale_at ? ` du ${date(d.sale_at)}` : ' (annulé)'}`
    : `Dépense ${d.expense_description ? `« ${d.expense_description} »` : '(annulée)'}${d.expense_day ? ` du ${date(d.expense_day)}` : ''}`;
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
      `SELECT s.id, s.created_at, s.amount, s.customer_id, c.name AS customer_name, p.name AS product_name, s.liters,
         date(s.created_at, 'localtime', '+1 month') < date('now', 'localtime') AS old,
         EXISTS (SELECT 1 FROM deduction_skips k WHERE k.staff_id = ? AND k.sale_id = s.id AND k.source_at = s.created_at
           AND k.created_at > datetime('now', '-1 month')) AS skipped
       FROM sales s JOIN customers c ON c.id = s.customer_id JOIN products p ON p.id = s.product_id
       WHERE s.kind = 'credit' AND NOT c.internal AND c.type != 'account'
         AND s.staff_id = ?
       ORDER BY s.created_at DESC, s.id DESC`,
    )
    .all(staff.id, staff.id);
  const unpaid = new Map();
  for (const customerId of new Set(credits.map((c) => c.customer_id))) {
    for (const item of creditAllocation(db, customerId)) if (!item.old) unpaid.set(item.id, item.unpaid);
  }
  const creditRows = credits
    .map((c) => ({ ...c, unpaid: unpaid.get(c.id) || 0 }))
    .map((c) => ({ ...c, left: round(c.unpaid - keptOn(db, { saleId: c.id, at: c.created_at })) }))
    .filter((c) => c.left > 0.005);
  const expenses = false
    ? db
        .prepare(
          `SELECT id, created_at, expense_date, amount, category, description FROM expenses
           WHERE user_id = ? AND staff_id IS NULL AND expense_date >= date('now', 'localtime', '-3 months')
           ORDER BY expense_date DESC, id DESC`,
        )
        .all(staff.user_id)
        .map((e) => ({ ...e, left: round(e.amount - keptOn(db, { expenseId: e.id, at: e.created_at })) }))
        .filter((e) => e.left > 0.005)
    : [];
  // Over a month old, still owed, not kept nor set aside: the manager decides, keep or not.
  const toDecide = creditRows.filter((c) => c.old && !c.skipped && c.left >= c.unpaid - 0.005);
  return { credits: creditRows, expenses, toDecide };
}

// The source checked and what can still be kept on it.
function checkSource(db, staff, { saleId, expenseId }) {
  const found = deductionSources(db, staff);
  const source = saleId ? found.credits.find((c) => c.id === saleId) : found.expenses.find((e) => e.id === expenseId);
  if (!source) fail(400, saleId ? 'Ce crédit n’est pas à retenir sur cet agent.' : 'Cette dépense n’est pas à retenir sur cet agent.');
  return source;
}

// The salary of a month paid: each credit kept that month is paid by the agent (a payment of the customer,
// written once; settled FIFO with the customer's other debts like any payment).
function settleDeductions(db, staff, month, userId) {
  const rows = db
    .prepare(
      `SELECT d.id, d.amount, s.customer_id FROM staff_deductions d JOIN sales s ON s.id = d.sale_id AND s.created_at = d.source_at
       WHERE d.staff_id = ? AND d.pay_month = ? AND d.manual = 1 AND d.payment_id IS NULL`,
    )
    .all(staff.id, month);
  const customers = new Set();
  for (const d of rows) {
    const p = db.prepare('INSERT INTO payments (customer_id, amount, method, reference, user_id) VALUES (?, ?, ?, ?, ?)').run(d.customer_id, d.amount, DEDUCTION_METHOD, `Retenue sur le salaire de ${staff.name}`, userId);
    db.prepare('UPDATE staff_deductions SET payment_id = ? WHERE id = ?').run(Number(p.lastInsertRowid), d.id);
    customers.add(d.customer_id);
  }
  for (const c of customers) refreshCustomer(db, c);
  return rows.length;
}

// A deduction removed: the payment it wrote goes too.
function unsettle(db, deduction) {
  if (!deduction.payment_id) return;
  const p = db.prepare('SELECT customer_id FROM payments WHERE id = ?').get(deduction.payment_id);
  db.prepare('DELETE FROM payments WHERE id = ?').run(deduction.payment_id);
  if (p) refreshCustomer(db, p.customer_id);
}

module.exports = { deductionLines, deductionLabel, deductionSources, checkSource, settleDeductions, unsettle, DEDUCTION_METHOD };
