const express = require('express');
const { fail, num, str, oneOf, round, transaction } = require('../util');
const { requireRole } = require('../auth');
const { audit } = require('../audit');
const { openMeters, soldByTank } = require('../liveStock');
const { SUPPLIER_PAYMENT } = require('../db');
const { deliveryPaid, withPaid } = require('../cashbook');

const manager = requireRole('manager');

// Paid on the spot in cash (out of the cash book), with the open shift's money (an expense of that
// shift, deducted from what the attendants hand over), taken on credit (a debt to the supplier), or
// already paid before the app (neither: it only made the stock).
const PAYMENT_LABEL = { cash: 'payée comptant', shift: 'payée avec l’argent du poste', credit: 'à crédit', prepaid: 'déjà payée' };
function paymentOf(b) {
  const payment = oneOf(b.payment || 'cash', 'Le paiement', Object.keys(PAYMENT_LABEL));
  return { payment, payMethod: payment === 'cash' || payment === 'shift' ? 'espèces' : null };
}
// Paid with the shift's money: the part from the till (0 or nothing: all from the shift), never the whole amount.
function tillPartOf(payment, raw, amount) {
  if (payment !== 'shift' || raw === undefined || raw === null || raw === '') return null;
  const part = round(num(raw, 'La part de la caisse', { min: 0, max: 1e9 }));
  if (!part) return null;
  if (amount && part >= amount - 0.005) fail(400, 'La part de la caisse doit être inférieure au montant : choisissez « Caisse » pour tout payer par la caisse.');
  return part;
}
function checkPayment(payment, supplier, amount) {
  if (payment === 'shift' && !supplier) fail(400, 'Indiquez le fournisseur payé avec l’argent du poste.');
  if (payment === 'shift' && !amount) fail(400, 'Indiquez le prix d’achat : c’est ce qui sort de l’argent du poste.');
  if (payment !== 'credit') return;
  if (!supplier) fail(400, 'Indiquez le fournisseur : la livraison à crédit devient une dette envers lui.');
  if (!amount) fail(400, 'Indiquez le montant dû : c’est ce que la station devra au fournisseur.');
}

module.exports = function stockRoutes(db, { mailer } = {}) {
  const router = express.Router();

  const getTank = (id) => {
    const tank = db.prepare('SELECT * FROM tanks WHERE id = ?').get(id);
    if (!tank) fail(400, 'Cuve inconnue.');
    return tank;
  };

  // A supplier named on a delivery gets a record (for its contacts), under its first spelling.
  const supplierName = (name) => {
    if (!name) return name;
    db.prepare('INSERT OR IGNORE INTO suppliers (name) VALUES (?)').run(name);
    return db.prepare('SELECT name FROM suppliers WHERE name = ?').get(name).name;
  };

  // During the open shift, a delivery or a dip reads the index of the nozzles fed by the tank:
  // the fuel sold so far comes off the stock (src/liveStock.js). Without an index, the last one taken counts.
  // The station closed for the night (evening closing, no morning opening yet): a delivery or a dip
  // waits for the opening, so its index follows the morning's (2026-11-15, the user's choice).
  const stationClosed = () => !!db.prepare("SELECT 1 FROM shifts WHERE status = 'open' AND station_closed_at IS NOT NULL").get();
  const requireOpen = (what) => {
    if (stationClosed()) fail(409, `La station est fermée : faites d’abord l’ouverture, puis ${what}.`, 'station_closed');
  };
  function stockNow(tank, given) {
    const list = Array.isArray(given) ? given : [];
    const meters = openMeters(db);
    const fresh = new Map();
    for (const m of meters.filter((x) => x.tankId === tank.id)) {
      const g = list.find((x) => Number(x.nozzleId) === m.nozzleId);
      if (g === undefined || g.meter === '' || g.meter == null) continue;
      const meter = round(num(g.meter, `L’index (${m.label})`, { max: 1e12 }));
      if (meter < m.latest - 0.001) fail(400, `L’index (${m.label}) ne peut pas être inférieur au dernier relevé (${m.latest}).`);
      fresh.set(m.nozzleId, meter);
    }
    const sold = soldByTank(db, meters, fresh).get(tank.id) || 0;
    const readings = meters.filter((m) => fresh.has(m.nozzleId)).map((m) => ({ shiftId: m.shiftId, nozzleId: m.nozzleId, meter: fresh.get(m.nozzleId) }));
    return { sold, live: round(tank.book_stock - sold), readings };
  }
  // A delivery paid with the shift's money is an expense of the open shift.
  const openShift = () => {
    const shift = db.prepare("SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
    if (!shift) fail(409, 'Aucun poste ouvert : la livraison ne peut pas être payée avec l’argent du poste.', 'no_open_shift');
    return shift;
  };
  const shiftExpense = (req, { tank, liters, supplier, reference, amount }) =>
    Number(
      db
        .prepare(
          `INSERT INTO expenses (expense_date, category, amount, description, beneficiary, method, reference, shift_id, user_id)
           VALUES (date('now', 'localtime'), ?, ?, ?, ?, 'espèces', ?, ?, ?)`,
        )
        .run(SUPPLIER_PAYMENT, amount, `Livraison ${tank.name}, ${liters} L`, supplier, reference, openShift().id, req.user.id).lastInsertRowid,
    );
  // The tanker driver's trip, paid with the delivery: an expense « Transport » from the till, the mobile money
  // or the open shift's money (2026-12-06, the user's request: « les 15 $ qu'on paie à chaque fois »).
  const TRIP_SOURCES = ['espèces', 'mobile money', 'poste'];
  // « À crédit »: the trip is owed (deliveries.trip_due) until « Payer la course » (2026-12-22, the user's request;
  // 'plus tard' was its first name, still accepted).
  const LATER = 'credit';
  // date: a trip corrected afterwards from the till or the mobile money keeps the delivery's day in the cash book.
  const tripExpense = (req, { deliveryId, tank, supplier, amount, source, date = null }) =>
    Number(
      db
        .prepare(
          `INSERT INTO expenses (expense_date, category, amount, description, beneficiary, method, shift_id, user_id)
           VALUES (COALESCE(?, date('now', 'localtime')), 'Transport', ?, ?, ?, ?, ?, ?)`,
        )
        .run(source === 'poste' ? null : date, amount, `Course du ravitailleur · livraison n°${deliveryId} (${tank.name})`, supplier, source === 'poste' ? 'espèces' : source, source === 'poste' ? openShift().id : null, req.user.id).lastInsertRowid,
    );
  // The expense of a delivery or of its trip: changed or removed with the delivery, its shift reconciled
  // again when closed (2026-12-26, the user's request: « modifier le paiement d'une livraison, tout recommencer »).
  const linkedExpense = (id) => {
    const e = id && db.prepare('SELECT e.*, s.status AS shift_status FROM expenses e LEFT JOIN shifts s ON s.id = e.shift_id WHERE e.id = ?').get(id);
    if (!e) return null;
    const kept = db.prepare('SELECT 1 FROM staff_deductions WHERE manual = 1 AND expense_id = ? AND source_at = ?').get(e.id, e.created_at);
    if (kept) fail(409, `La dépense n°${e.id} est retenue sur un agent : retirez d’abord la retenue.`, 'kept');
    return e;
  };
  const reconcileShift = (e) => {
    if (e?.shift_id && e.shift_status && e.shift_status !== 'open') mailer?.services?.reconcile?.(e.shift_id);
  };
  // The trip as it stands: its amount and where it came from (the open shift, the till, the mobile money, on credit).
  const tripOf = (d, e) => (e ? { amount: e.amount, source: e.shift_id ? 'poste' : e.method } : d.trip_due > 0 ? { amount: d.trip_due, source: LATER } : { amount: 0, source: null });

  const saveReadings = (readings, source, sourceId) => {
    for (const r of readings) db.prepare('INSERT INTO stock_readings (shift_id, nozzle_id, meter, source, source_id) VALUES (?, ?, ?, ?, ?)').run(r.shiftId, r.nozzleId, r.meter, source, sourceId);
  };

  // The indexes to ask at a delivery or a dip: the open shift's nozzles, each with its last index.
  router.get('/stock/meters', manager, (req, res) => {
    res.json(openMeters(db).map((m) => ({ nozzleId: m.nozzleId, tankId: m.tankId, label: m.label, latest: m.latest })));
  });

  // Read before a delivery or a dip form opens.
  router.get('/stock/status', manager, (req, res) => res.json({ stationClosed: stationClosed() }));

  router.get('/deliveries', manager, (req, res) => {
    res.json(
      db
        .prepare(
          `SELECT d.*, t.name AS tank_name, p.name AS product_name, u.name AS user_name, te.amount AS trip_amount,
             CASE WHEN te.id IS NOT NULL THEN CASE WHEN te.shift_id IS NOT NULL THEN 'poste' ELSE te.method END WHEN d.trip_due > 0 THEN 'credit' END AS trip_source,
             CASE WHEN d.trip_expense_id IS NULL THEN d.trip_due END AS trip_owed
           FROM deliveries d JOIN tanks t ON t.id = d.tank_id JOIN products p ON p.id = t.product_id
           LEFT JOIN users u ON u.id = d.user_id LEFT JOIN expenses te ON te.id = d.trip_expense_id
           WHERE (? IS NULL OR d.tank_id = ?)
           ORDER BY d.id DESC LIMIT 200`,
        )
        .all(req.query.tankId ?? null, req.query.tankId ?? null)
        .map(withPaid(deliveryPaid(db))),
    );
  });

  // A delivery adds the litres actually received (measured) to the book stock;
  // the gap with the litres ordered is the supplier shortfall.
  router.post('/deliveries', manager, (req, res) => {
    const b = req.body || {};
    requireOpen('la livraison');
    const tank = getTank(num(b.tankId, 'La cuve', { integer: true, min: 1 }));
    const ordered = num(b.litersOrdered, 'Les litres commandés', { min: 0.01, max: 1e7 });
    const received = num(b.litersReceived ?? ordered, 'Les litres reçus', { min: 0.01, max: 1e7 });
    const unitCost = num(b.unitCost, "Le prix d'achat", { required: false, max: 1000 });
    const supplier = str(b.supplier, 'Le fournisseur', { required: false, max: 100 });
    const reference = str(b.reference, 'La référence', { required: false, max: 100 });
    const { payment, payMethod } = paymentOf(b);
    // The driver's trip, as sent by the form (prefilled with the station's amount; empty or 0: none), and
    // where it is paid from.
    const trip = round(b.tripFee === undefined || b.tripFee === null || b.tripFee === '' ? 0 : num(b.tripFee, 'La course du ravitailleur', { min: 0, max: 10000 }));
    const tripSource = trip > 0 ? oneOf(b.tripSource === 'plus tard' ? LATER : b.tripSource || 'poste', 'D’où sort la course', [...TRIP_SOURCES, LATER]) : null;
    if (tripSource === 'poste') openShift();
    const computed = unitCost ? round(unitCost * received) : null;
    const amount = b.amount === undefined || b.amount === '' || b.amount === null ? computed : round(num(b.amount, 'Le montant de la facture', { min: 0.01, max: 1e9 }));
    checkPayment(payment, supplier, amount);
    const tillPart = tillPartOf(payment, b.tillPart, amount);
    if (payment === 'shift') openShift();
    const { live, readings } = stockNow(tank, b.meters);
    if (live + received > tank.capacity + 0.5 && !b.force) {
      fail(409, `${tank.name} contiendrait ${round(live + received)} L pour une capacité de ${tank.capacity} L (stock actuel ${live} L + ${received} L reçus). Vérifiez l’index et les litres reçus.`, 'over_capacity');
    }

    const id = transaction(db, () => {
      const r = db
        .prepare(
          `INSERT INTO deliveries (tank_id, supplier, reference, liters_ordered, liters_received, unit_cost, book_before, user_id, payment, amount, pay_method)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(tank.id, supplierName(supplier), reference, ordered, received, unitCost ?? (amount ? round(amount / received, 4) : null), live, req.user.id, payment, amount, payMethod);
      if (payment === 'shift') {
        const expenseId = shiftExpense(req, { tank, liters: received, supplier: supplierName(supplier), reference, amount: round(amount - (tillPart || 0)) });
        db.prepare('UPDATE deliveries SET expense_id = ?, till_part = ? WHERE id = ?').run(expenseId, tillPart, r.lastInsertRowid);
      }
      if (trip > 0 && tripSource === LATER) db.prepare('UPDATE deliveries SET trip_due = ? WHERE id = ?').run(trip, r.lastInsertRowid);
      else if (trip > 0) {
        const tripId = tripExpense(req, { deliveryId: Number(r.lastInsertRowid), tank, supplier: supplierName(supplier), amount: trip, source: tripSource });
        db.prepare('UPDATE deliveries SET trip_expense_id = ? WHERE id = ?').run(tripId, r.lastInsertRowid);
      }
      db.prepare('UPDATE tanks SET book_stock = ? WHERE id = ?').run(round(tank.book_stock + received), tank.id);
      saveReadings(readings, 'delivery', Number(r.lastInsertRowid));
      return r.lastInsertRowid;
    });
    res.status(201).json(db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id));
  });

  // A trip owed, paid now: its expense « Transport » from the till, the mobile money or the open shift's money.
  router.post('/deliveries/:id/trip', manager, (req, res) => {
    const d = db.prepare('SELECT d.*, t.name AS tank_name FROM deliveries d JOIN tanks t ON t.id = d.tank_id WHERE d.id = ?').get(req.params.id);
    if (!d) fail(404, 'Livraison introuvable.');
    if (!(d.trip_due > 0) || d.trip_expense_id) fail(409, 'Pas de course à payer sur cette livraison.', 'no_trip');
    const source = oneOf(req.body?.source || 'poste', 'D’où sort la course', TRIP_SOURCES);
    if (source === 'poste') requireOpen('le paiement de la course');
    const tripId = transaction(db, () => {
      const id = tripExpense(req, { deliveryId: d.id, tank: { name: d.tank_name }, supplier: d.supplier, amount: d.trip_due, source });
      db.prepare('UPDATE deliveries SET trip_expense_id = ? WHERE id = ?').run(id, d.id);
      audit(db, req, { category: 'caisse', action: 'trip_paid', entity: 'deliveries', id: d.id, summary: `Course du ravitailleur payée (livraison n°${d.id}) : ${d.trip_due.toFixed(2)} $` });
      return id;
    });
    res.json({ ok: true, expenseId: tripId });
  });

  // Litres added to (or taken from) a tank by a correction of a delivery made at `since`. A dip after it
  // measured the real fuel: the stock stays, that dip's variance takes the difference. Else the book stock
  // moves, with the stock left at each closing since.
  function moveStock(tankId, delta, since) {
    if (Math.abs(delta) < 0.001) return;
    const dip = db.prepare('SELECT * FROM dips WHERE tank_id = ? AND created_at > ? ORDER BY id LIMIT 1').get(tankId, since);
    const closings = `UPDATE shift_tank_stock SET stock_after = ROUND(stock_after + ?, 2)
      WHERE tank_id = ? AND shift_id IN (SELECT id FROM shifts WHERE closed_at > ? AND closed_at <= ?)`;
    db.prepare(closings).run(delta, tankId, since, dip ? dip.created_at : '9999');
    if (dip) db.prepare('UPDATE dips SET book_stock = ROUND(book_stock + ?, 2), variance = ROUND(variance - ?, 2) WHERE id = ?').run(delta, delta, dip.id);
    else db.prepare('UPDATE tanks SET book_stock = ROUND(book_stock + ?, 2) WHERE id = ?').run(delta, tankId);
  }

  // Every detail of a delivery can be corrected: tank, litres, purchase price, supplier, delivery note,
  // amount and payment. The stock follows the litres (moveStock).
  router.put('/deliveries/:id', manager, (req, res) => {
    const d = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
    if (!d) fail(404, 'Livraison introuvable.');
    const b = req.body || {};
    const tank = b.tankId === undefined ? getTank(d.tank_id) : getTank(num(b.tankId, 'La cuve', { integer: true, min: 1 }));
    const ordered = b.litersOrdered === undefined ? d.liters_ordered : num(b.litersOrdered, 'Les litres commandés', { min: 0.01, max: 1e7 });
    const received = b.litersReceived === undefined ? d.liters_received : num(b.litersReceived, 'Les litres reçus', { min: 0.01, max: 1e7 });
    const unitCost = b.unitCost === undefined ? d.unit_cost : num(b.unitCost === '' ? null : b.unitCost, "Le prix d'achat", { required: false, max: 1000 });
    const { payment, payMethod } = paymentOf({ payment: b.payment ?? d.payment });
    const supplier = b.supplier === undefined ? d.supplier : str(b.supplier, 'Le fournisseur', { required: false, max: 100 });
    const reference = b.reference === undefined ? d.reference : str(b.reference, 'La référence', { required: false, max: 100 });
    const amount =
      b.amount === undefined ? d.amount : b.amount === '' || b.amount === null ? (unitCost ? round(unitCost * received) : null) : round(num(b.amount, 'Le montant', { min: 0.01, max: 1e9 }));
    checkPayment(payment, supplier, amount);
    const tillPart = tillPartOf(payment, b.tillPart === undefined ? (payment === d.payment ? d.till_part : null) : b.tillPart, amount);
    const fromShift = payment === 'shift' ? round(amount - (tillPart || 0)) : null;
    const expense = linkedExpense(d.expense_id);
    // The trip, changed like at the entry: removed and written again when its amount or its source moves.
    const tripExp = linkedExpense(d.trip_expense_id);
    const tripBefore = tripOf(d, tripExp);
    const trip = b.tripFee === undefined ? tripBefore.amount : round(b.tripFee === null || b.tripFee === '' ? 0 : num(b.tripFee, 'La course du ravitailleur', { min: 0, max: 10000 }));
    const tripSource = trip > 0 ? oneOf(b.tripSource === undefined ? tripBefore.source || 'poste' : b.tripSource === 'plus tard' ? LATER : b.tripSource, 'D’où sort la course', [...TRIP_SOURCES, LATER]) : null;
    const tripMoved = trip !== tripBefore.amount || (trip > 0 && tripSource !== tripBefore.source);
    if (tripMoved && tripSource === 'poste') openShift();
    if (payment === 'shift' && !expense) openShift();
    // More fuel than the tank holds now (no dip since the delivery to absorb it).
    const added = tank.id === d.tank_id ? received - d.liters_received : received;
    const dipSince = db.prepare('SELECT 1 FROM dips WHERE tank_id = ? AND created_at > ?').get(tank.id, d.created_at);
    if (added > 0.001 && !dipSince && !b.force) {
      const { live } = stockNow(tank);
      if (live + added > tank.capacity + 0.5) {
        fail(409, `${tank.name} contiendrait ${round(live + added)} L pour une capacité de ${tank.capacity} L. Vérifiez la cuve et les litres reçus.`, 'over_capacity');
      }
    }
    const after = { tank_id: tank.id, liters_ordered: ordered, liters_received: received, unit_cost: unitCost ?? (amount ? round(amount / received, 4) : null), payment, pay_method: payMethod, supplier, reference, amount, till_part: tillPart };
    transaction(db, () => {
      if (tank.id === d.tank_id) moveStock(tank.id, round(received - d.liters_received), d.created_at);
      else {
        moveStock(d.tank_id, -d.liters_received, d.created_at);
        moveStock(tank.id, received, d.created_at);
      }
      let expenseId = d.expense_id;
      const description = `Livraison ${tank.name}, ${received} L`;
      if (payment === 'shift' && expense) {
        db.prepare('UPDATE expenses SET amount = ?, beneficiary = ?, reference = ?, description = ? WHERE id = ?').run(fromShift, supplierName(supplier), reference, description, expense.id);
      } else if (payment === 'shift') {
        expenseId = shiftExpense(req, { tank, liters: received, supplier: supplierName(supplier), reference, amount: fromShift });
      } else if (expense) {
        expenseId = null;
      }
      // The trip written again.
      let tripId = d.trip_expense_id;
      let tripDue = d.trip_due;
      if (tripMoved) {
        db.prepare('UPDATE deliveries SET trip_expense_id = NULL WHERE id = ?').run(d.id);
        if (tripExp) db.prepare('DELETE FROM expenses WHERE id = ?').run(tripExp.id);
        const day = db.prepare("SELECT date(?, 'localtime') AS day").get(d.created_at).day;
        tripId = trip > 0 && tripSource !== LATER ? tripExpense(req, { deliveryId: d.id, tank, supplier: supplierName(supplier), amount: trip, source: tripSource, date: day }) : null;
        tripDue = trip > 0 && tripSource === LATER ? trip : null;
      }
      db.prepare('UPDATE deliveries SET trip_expense_id = ?, trip_due = ?, till_part = ? WHERE id = ?').run(tripId, tripDue, tillPart, d.id);
      db.prepare(
        `UPDATE deliveries SET tank_id = ?, liters_ordered = ?, liters_received = ?, unit_cost = ?, payment = ?, pay_method = ?, supplier = ?, reference = ?, amount = ?, expense_id = ?
         WHERE id = ?`,
      ).run(tank.id, ordered, received, after.unit_cost, payment, payMethod, supplierName(supplier), reference, amount, expenseId, d.id);
      if (expense && payment !== 'shift') db.prepare('DELETE FROM expenses WHERE id = ?').run(expense.id);
      // A closed shift whose money paid the delivery or its trip is counted again.
      reconcileShift(expense);
      if (tripMoved) reconcileShift(tripExp);
      const before = { tank_id: d.tank_id, liters_ordered: d.liters_ordered, liters_received: d.liters_received, unit_cost: d.unit_cost, payment: d.payment, pay_method: d.pay_method, supplier: d.supplier, reference: d.reference, amount: d.amount, till_part: d.till_part };
      const changed = Object.keys(after).filter((k) => (after[k] ?? null) !== (before[k] ?? null));
      audit(db, req, {
        category: 'donnees',
        action: 'delivery_update',
        entity: 'deliveries',
        id: d.id,
        summary: `Livraison du ${d.created_at.slice(0, 10).split('-').reverse().join('/')} corrigée : ${tank.name}, ${received} L reçus, ${PAYMENT_LABEL[payment]}${amount ? `, ${amount} $` : ''}${tillPart ? ` (${fromShift} $ du poste, ${tillPart} $ de la caisse)` : ''}${tripMoved ? `, course ${trip > 0 ? `${trip} $ (${tripSource === LATER ? 'à crédit' : tripSource === 'poste' ? 'argent du poste' : tripSource})` : 'retirée'}` : ''}`,
        before: { ...before, trip: tripBefore },
        after: { ...after, changed, trip: { amount: trip, source: tripSource } },
      });
    });
    res.json(db.prepare('SELECT * FROM deliveries WHERE id = ?').get(d.id));
  });

  router.get('/dips', manager, (req, res) => {
    res.json(
      db
        .prepare(
          `SELECT d.*, t.name AS tank_name, u.name AS user_name
           FROM dips d JOIN tanks t ON t.id = d.tank_id LEFT JOIN users u ON u.id = d.user_id
           WHERE (? IS NULL OR d.tank_id = ?)
           ORDER BY d.id DESC LIMIT 200`,
        )
        .all(req.query.tankId ?? null, req.query.tankId ?? null),
    );
  });

  // A dip (physical measurement) is compared with the stock now, then becomes the new reference:
  // the variance is recorded and the book stock is reset. During the open shift, the fuel sold so far
  // stays in the book stock until the closing takes it off.
  router.post('/dips', manager, (req, res) => {
    requireOpen('le jaugeage');
    const tank = getTank(num(req.body?.tankId, 'La cuve', { integer: true, min: 1 }));
    const measured = num(req.body?.measured, 'Le volume mesuré', { max: tank.capacity * 1.05 });
    const note = str(req.body?.note, 'La note', { required: false, max: 300 });
    const { sold, live, readings } = stockNow(tank, req.body?.meters);
    const variance = round(measured - live);

    const id = transaction(db, () => {
      const r = db
        .prepare('INSERT INTO dips (tank_id, measured, book_stock, variance, note, user_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(tank.id, measured, live, variance, note, req.user.id);
      db.prepare('UPDATE tanks SET book_stock = ? WHERE id = ?').run(round(measured + sold), tank.id);
      saveReadings(readings, 'dip', Number(r.lastInsertRowid));
      return r.lastInsertRowid;
    });
    res.status(201).json(db.prepare('SELECT * FROM dips WHERE id = ?').get(id));
  });

  // A dip done wrongly is cancelled: the book stock moves back by its variance and the meters it read go.
  // Only the last dip of a tank: it is the reference the next one compares with.
  router.delete('/dips/:id', manager, (req, res) => {
    const dip = db.prepare('SELECT d.*, t.name AS tank_name FROM dips d JOIN tanks t ON t.id = d.tank_id WHERE d.id = ?').get(req.params.id);
    if (!dip) fail(404, 'Jaugeage introuvable.');
    const last = db.prepare('SELECT MAX(id) AS id FROM dips WHERE tank_id = ?').get(dip.tank_id).id;
    if (last !== dip.id) fail(409, `Seul le dernier jaugeage de ${dip.tank_name} peut être annulé.`);
    transaction(db, () => {
      db.prepare('UPDATE tanks SET book_stock = ROUND(book_stock - ?, 2) WHERE id = ?').run(dip.variance, dip.tank_id);
      db.prepare("DELETE FROM stock_readings WHERE source = 'dip' AND source_id = ?").run(dip.id);
      db.prepare('DELETE FROM dips WHERE id = ?').run(dip.id);
      audit(db, req, {
        category: 'donnees',
        action: 'dip_cancelled',
        entity: 'dips',
        id: dip.id,
        summary: `Jaugeage annulé : ${dip.tank_name}, ${dip.measured} L mesurés le ${dip.created_at.slice(0, 10).split('-').reverse().join('/')} (écart ${dip.variance > 0 ? '+' : ''}${dip.variance} L)`,
        before: dip,
      });
    });
    res.status(204).end();
  });

  return router;
};
