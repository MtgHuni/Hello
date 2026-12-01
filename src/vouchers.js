// Vouchers (« bon de sortie »): the photo of the paper signed when money leaves, a JPEG reduced on the
// phone, kept with its expense in expense_files (in the base, so in backups; removed with the expense).
const { fail } = require('./util');

// The voucher sent as base64: a JPEG, 3 MB at most.
function voucherParam(value) {
  const data = Buffer.from(typeof value === 'string' ? value : '', 'base64');
  if (!data.length) fail(400, 'Joignez la photo du bon de sortie.', 'voucher_required');
  if (data[0] !== 0xff || data[1] !== 0xd8 || data.length > 3e6) fail(400, 'Photo du bon de sortie illisible.');
  return data;
}

const keepVoucher = (db, expenseId, data, userId) =>
  db
    .prepare(
      "INSERT INTO expense_files (expense_id, mime, data, user_id) VALUES (?, ?, ?, ?) ON CONFLICT (expense_id) DO UPDATE SET data = excluded.data, user_id = excluded.user_id, created_at = datetime('now')",
    )
    .run(expenseId, 'image/jpeg', data, userId);

const voucherOf = (db, expenseId) => {
  const f = db.prepare('SELECT data FROM expense_files WHERE expense_id = ?').get(expenseId);
  return f ? Buffer.from(f.data) : null;
};

module.exports = { voucherParam, keepVoucher, voucherOf };
