const { getSettings } = require('./db');

// The transport paid on every shift, out of the shift's own money: one expense « Transport » added
// when the shift opens, at the amount set in Réglages (0: none). Its key makes it once per shift;
// the manager corrects or cancels it like any other expense. It is taken out of the money at the
// closing only: the reliefs (and the other checkpoints) leave it out (`isShiftTransport()`).
const transportRef = (shiftId) => `transport-${shiftId}`;
const isShiftTransport = (expense) => expense.client_ref === transportRef(expense.shift_id);

function addShiftTransport(db, shiftId) {
  const amount = getSettings(db).shiftTransport;
  if (!(amount > 0) || !shiftId) return;
  db.prepare(
    `INSERT OR IGNORE INTO expenses (expense_date, category, amount, description, method, shift_id, client_ref)
     VALUES (date('now', 'localtime'), 'Transport', ?, 'Transport du poste', 'espèces', ?, ?)`,
  ).run(amount, shiftId, transportRef(shiftId));
}

// The setting changed: the open shift's transport follows it (2026-12-24: it stayed at 5 $ when the
// setting went to 3,75 $ during the shift), and goes when it is set to 0.
function setShiftTransport(db, shiftId) {
  if (!shiftId) return;
  const amount = getSettings(db).shiftTransport;
  if (!(amount > 0)) return void db.prepare('DELETE FROM expenses WHERE shift_id = ? AND client_ref = ?').run(shiftId, transportRef(shiftId));
  db.prepare('UPDATE expenses SET amount = ? WHERE shift_id = ? AND client_ref = ?').run(amount, shiftId, transportRef(shiftId));
  addShiftTransport(db, shiftId);
}

module.exports = { addShiftTransport, setShiftTransport, isShiftTransport };
