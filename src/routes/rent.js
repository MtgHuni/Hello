const express = require('express');
const { getSettings } = require('../db');
const { requireRole, requireAdmin } = require('../auth');
const { audit } = require('../audit');
const { fail, num, transaction } = require('../util');
const { rentsOf, rentSheet, rentPdf, RENT } = require('../rent');
const { monthLabel } = require('../payroll');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const thisMonth = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
function monthParam(value, label = 'Le mois') {
  const m = value ? String(value) : thisMonth();
  if (!MONTH_RE.test(m)) fail(400, `${label} est invalide.`);
  return m;
}

// The station's rent, on the landlord's record (a customer « Interne »).
module.exports = function rentRoutes(db) {
  const router = express.Router();
  const manager = requireRole('manager');
  const landlord = (id) => {
    const c = db.prepare('SELECT id, name, internal FROM customers WHERE id = ?').get(id);
    if (!c) fail(404, 'Client introuvable.');
    return c;
  };
  const pdf = (res, buffer, name) => res.type('application/pdf').set('Content-Disposition', `inline; filename="${name}"`).send(buffer);

  router.get('/customers/:id/rent', manager, (req, res) => {
    const c = landlord(Number(req.params.id));
    res.json({ rents: rentsOf(db, c.id), sheet: rentSheet(db, c.id, monthParam(req.query.month)) });
  });

  // A rent from a month on (0 ends it). Only a customer « Interne » pays nothing for the fuel they take.
  router.put('/customers/:id/rent', requireAdmin, (req, res) => {
    const c = landlord(Number(req.params.id));
    if (!c.internal) fail(400, 'Le propriétaire doit être un client « Interne ».', 'not_internal');
    const amount = num(req.body?.amount, 'Le loyer', { min: 0, max: 1e7 });
    const from = monthParam(req.body?.from, 'Le mois de départ');
    const before = rentsOf(db, c.id);
    db.prepare('INSERT INTO rents (customer_id, from_month, amount) VALUES (?, ?, ?) ON CONFLICT (customer_id, from_month) DO UPDATE SET amount = excluded.amount').run(c.id, from, amount);
    audit(db, req, { category: 'clients', action: 'rent', entity: 'customers', id: c.id, summary: `Loyer de ${c.name} : ${amount} $ par mois dès ${from}`, before, after: rentsOf(db, c.id) });
    res.json({ rents: rentsOf(db, c.id), sheet: rentSheet(db, c.id, monthParam(req.body?.month)) });
  });

  router.get('/customers/:id/rent.pdf', manager, (req, res) => {
    const c = landlord(Number(req.params.id));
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
      .prepare('INSERT INTO expense_files (expense_id, mime, data, user_id) VALUES (?, ?, ?, ?) ON CONFLICT (expense_id) DO UPDATE SET data = excluded.data, user_id = excluded.user_id, created_at = datetime(\'now\')')
      .run(expenseId, 'image/jpeg', data, userId);

  // Paying the rent: an expense « Loyer » from the till, the mobile money or the open shift's money,
  // with its voucher.
  router.post('/customers/:id/rent/payments', manager, (req, res) => {
    const c = landlord(Number(req.params.id));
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
    const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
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
    res.status(201).json({ id, sheet: rentSheet(db, c.id, month) });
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
