const express = require('express');
const { getSettings } = require('../db');
const { requireRole, requireAdmin } = require('../auth');
const { audit } = require('../audit');
const { fail, num } = require('../util');
const { rentsOf, rentSheet, rentPdf } = require('../rent');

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
    pdf(res, rentPdf({ landlord: c, sheet, stationName: getSettings(db).stationName }), `loyer-${month}.pdf`);
  });

  // The blank sheet, to fill in by hand.
  router.get('/rent/template.pdf', manager, (req, res) => {
    pdf(res, rentPdf({ landlord: null, sheet: null, stationName: getSettings(db).stationName }), 'fiche-loyer-vierge.pdf');
  });

  return router;
};
