const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../src/app');

let server;
let baseUrl;
let db;
let locals;

before(async () => {
  const app = createApp({ dbFile: ':memory:' });
  db = app.locals.db;
  locals = app.locals;
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://localhost:${server.address().port}`;
});

after(() => server.close());

// Minimal client that keeps its own session cookie.
function client() {
  let cookie = '';
  return async (method, url, body) => {
    if (method === 'POST' && /^\/api\/shifts\/\d+\/sales$/.test(url) && body && body.staffId === undefined && !body.noAgent) {
      const agent = db.prepare("SELECT id FROM staff WHERE left_on IS NULL OR left_on >= date('now', 'localtime') ORDER BY id LIMIT 1").get();
      if (agent) body = { ...body, staffId: agent.id };
    }
    if (body?.noAgent) body = Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'noAgent'));
    const res = await fetch(baseUrl + url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const raw = res.status === 204 ? null : Buffer.from(await res.arrayBuffer());
    let data = null;
    try {
      data = raw && JSON.parse(raw.toString('utf8'));
    } catch {}
    return { status: res.status, data, raw, type: res.headers.get('content-type') };
  };
}

const gerant = client();
const pompiste = client();
const ctx = {};
const today = () => new Date().toLocaleDateString('sv-SE');
const customer = async (id) => (await gerant('GET', `/api/customers/${id}`)).data;
// The manager's daily closing, with every nozzle: those given move, the others keep their start index.
const closeShift = (shift, ends, money) =>
  gerant('POST', `/api/shifts/${shift.id}/close`, { readings: shift.readings.map((r) => ({ nozzleId: r.nozzle_id, endMeter: ends[r.nozzle_id] ?? r.start_meter })), ...money });
const dieselOf = (shift) => shift.readings.find((r) => r.product_id === ctx.diesel.id);
// Timestamps are to the second: steps that must not share one are spaced.
const nextSecond = () => new Promise((r) => setTimeout(r, 1100));
const round2 = (n) => Math.round(n * 100) / 100;

test('premier lancement : configuration de la station', async () => {
  assert.strictEqual((await gerant('GET', '/api/setup')).data.needsSetup, true);
  assert.strictEqual((await gerant('GET', '/api/dashboard')).status, 401);

  const res = await gerant('POST', '/api/setup', {
    stationName: 'Station Test',
    name: 'Gérant',
    login: 'gerant',
    password: 'motdepasse1',
    dieselPrice: 1.2,
    petrolPrice: 1.5,
  });
  assert.strictEqual(res.status, 201);
  assert.strictEqual((await gerant('POST', '/api/setup', {})).status, 400);
  const again = { stationName: 'Autre', name: 'Intrus', login: 'intrus', password: 'motdepasse2', dieselPrice: 1, petrolPrice: 1 };
  assert.strictEqual((await gerant('POST', '/api/setup', again)).status, 409, 'déjà configurée');

  const me = (await gerant('GET', '/api/auth/me')).data;
  assert.strictEqual(me.user.role, 'manager');
  assert.strictEqual(me.settings.combosPerLiter, 1);
  assert.strictEqual(me.settings.combosEnabled, false, 'combos désactivés par défaut');
  assert.strictEqual(me.settings.cdfRate, undefined, 'tout en dollars');
  // The combo tests below need the programme on.
  await gerant('PUT', '/api/settings', { combosEnabled: true });
  assert.strictEqual(me.settings.individualCreditLimit, 50);
  assert.strictEqual(me.settings.subscriberCreditLimit, 500);

  ctx.pumps = (await gerant('GET', '/api/pumps')).data;
  ctx.tanks = (await gerant('GET', '/api/tanks')).data;
  ctx.products = (await gerant('GET', '/api/products')).data;
  ctx.diesel = ctx.products.find((p) => p.name === 'Gasoil');
  ctx.dieselPump = ctx.pumps.find((p) => p.nozzles[0].product_name === 'Gasoil');
});

test('livraison puis jaugeage', async () => {
  const tank = ctx.tanks.find((t) => t.product_name === 'Gasoil');
  await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 10000, litersReceived: 9950 });
  const dip = await gerant('POST', '/api/dips', { tankId: tank.id, measured: 9940 });
  assert.strictEqual(dip.data.variance, -10);
});

test('catégories de clients : prix abonnés réglés dans les paramètres, pas de plafond', async () => {
  await gerant('POST', '/api/users', { name: 'Paul', login: 'paul', password: 'pompiste1', role: 'attendant' });
  assert.strictEqual((await pompiste('POST', '/api/auth/login', { login: 'PAUL', password: 'pompiste1' })).status, 200);
  assert.strictEqual((await pompiste('GET', '/api/dashboard')).status, 403);

  ctx.fleet = (await gerant('POST', '/api/customers', { type: 'account', name: 'Transports Kivu', creditLimit: 99999 })).data;
  ctx.person = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Marie' })).data;

  const product = await gerant('PUT', `/api/products/${ctx.diesel.id}`, { subscriberPrice: 1.4 });
  assert.strictEqual(product.data.subscriber_price, 1.4);
});

test('poste : prix abonné, crédit sans combos, un crédit à la fois, rapprochement', async () => {
  const opened = await pompiste('POST', '/api/shifts', {});
  assert.strictEqual(opened.status, 201);
  const shift = opened.data;
  const nozzle = dieselOf(shift);
  assert.strictEqual(shift.readings.length, ctx.pumps.flatMap((p) => p.nozzles).length, 'le poste couvre toutes les pompes');
  assert.strictEqual(nozzle.unit_price, 1.2);
  assert.strictEqual(nozzle.subscriber_price, 1.4);
  assert.strictEqual((await pompiste('POST', '/api/shifts', {})).status, 409);

  const sell = (body) => pompiste('POST', `/api/shifts/${shift.id}/sales`, { nozzleId: nozzle.nozzle_id, ...body });

  // Subscriber on credit: 50 L × 1,40 = 70 $; combos only once paid.
  const fleetCredit = await sell({ customerId: ctx.fleet.id, liters: 50, payment: 'credit' });
  assert.strictEqual(fleetCredit.data.amount, 70);
  assert.strictEqual(fleetCredit.data.points, 0);
  assert.strictEqual(fleetCredit.data.points_due, 50);

  // Paid sales are not entered: the indexes count them.
  const paid = await sell({ customerId: ctx.person.id, liters: 20.5, payment: 'paid' });
  assert.strictEqual(paid.status, 400);
  assert.strictEqual(paid.data.code, 'paid');

  // Particulier credit: 40 L = 48 $; no new credit while he owes it.
  assert.strictEqual((await sell({ customerId: ctx.person.id, liters: 40, payment: 'credit' })).status, 201);
  const over = await sell({ customerId: ctx.person.id, liters: 5, payment: 'credit' });
  assert.strictEqual(over.status, 409);
  assert.strictEqual(over.data.code, 'has_credit');

  // No combos yet (< 100): no exchange.
  const tooFew = await sell({ customerId: ctx.person.id, amount: 1, payment: 'combo' });
  assert.strictEqual(tooFew.status, 409);
  assert.strictEqual(tooFew.data.code, 'combos');

  assert.strictEqual((await customer(ctx.person.id)).customer.loyalty_points, 0, 'crédit : combos seulement une fois payé');

  // 500 L at 1,20 = 600 $ + subscriber surcharge 50 × 0,20 = 10 $ → 610 $;
  // credit 70 + 48 = 118 $ → 492 $ to hand over; 490 $ declared.
  // 50 L paid by mobile money as they are sold: 60 $ of mobile money, nothing typed at closing.
  const momoRef = 'momo-test-1';
  const momo = await pompiste('POST', `/api/shifts/${shift.id}/momo`, { productId: ctx.diesel.id, liters: 50, clientRef: momoRef });
  assert.strictEqual(momo.status, 201);
  assert.strictEqual(momo.data.amount, 60);
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/momo`, { productId: ctx.diesel.id, liters: 50, clientRef: momoRef })).data.id, momo.data.id, 'pas de doublon');
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/momo`, { productId: 999, liters: 5 })).status, 400);
  assert.strictEqual((await pompiste('GET', `/api/shifts/${shift.id}`)).data.momo_total, 60);
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/close`, {})).status, 403, 'la clôture est celle du gérant');
  const closed = await closeShift(shift, { [nozzle.nozzle_id]: 500 }, { cash: 430, mobileMoney: 999 });
  assert.strictEqual(closed.status, 200);
  assert.ok(closed.data.next_shift_id > shift.id, 'le poste suivant s’ouvre aussitôt');
  assert.strictEqual(closed.data.total_amount, 610);
  assert.strictEqual(closed.data.credit_amount, 118);
  assert.strictEqual(closed.data.expected_amount, 492);
  assert.strictEqual(closed.data.mobile_money, 60, 'le total saisi, pas un montant tapé');
  assert.strictEqual(closed.data.variance, -2);
  assert.strictEqual(closed.data.status, 'closed');
  assert.deepStrictEqual(
    (await gerant('GET', '/api/shifts?status=closed')).data.find((s) => s.id === shift.id).liters_by_product.map((p) => [p.product_id, p.liters]),
    [[ctx.diesel.id, 500], [ctx.products.find((p) => p.id !== ctx.diesel.id).id, 0]],
    'litres séparés par carburant',
  );

  // End-of-shift PDF report: sales from the indexes, credits, expenses.
  const report = await pompiste('GET', `/api/shifts/${shift.id}/report.pdf`);
  assert.strictEqual(report.status, 200);
  assert.match(report.type, /application\/pdf/);
  assert.strictEqual(report.raw.subarray(0, 5).toString(), '%PDF-');
  // Accents are written as WinAnsi octal escapes: é = \351.
  const pdfText = report.raw.toString('latin1');
  assert.ok(pdfText.includes('(Ventes calcul\\351es par les index)'));
  assert.ok(pdfText.includes('(Cr\\351dits accord\\351s)'));

  const dash = (await gerant('GET', '/api/dashboard')).data;
  assert.strictEqual(dash.last7.at(-1).amount, 610, 'ventes selon les index + supplément abonnés, comme le poste');
  assert.ok(dash.alerts.some((a) => a.text.includes('écart de caisse')));
  // A remark for the attendant, read in the history. There is no validation step.
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/remark`, { comment: 'x' })).status, 403);
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/remark`, { comment: 'Expliquez l’écart, svp.' })).data.manager_comment, 'Expliquez l’écart, svp.');
  assert.strictEqual((await pompiste('GET', '/api/shifts')).data.find((s) => s.id === shift.id).remark_unread, 1);
  assert.deepStrictEqual((await pompiste('GET', '/api/shifts/remarks/unread')).data.map((r) => r.id), [shift.id]);
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/validate`, {})).status, 404);
  assert.strictEqual((await gerant('GET', `/api/shifts/${shift.id}`)).data.comment_seen_at, null, 'le gérant ne la marque pas lue');
  assert.strictEqual((await pompiste('GET', `/api/shifts/${shift.id}`)).data.manager_comment, 'Expliquez l’écart, svp.');
  assert.deepStrictEqual((await pompiste('GET', '/api/shifts/remarks/unread')).data, []);
  assert.ok((await gerant('GET', `/api/shifts/${shift.id}`)).data.comment_seen_at, 'lue par le pompiste');
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/remark`, { comment: '' })).data.manager_comment, null, 'remarque retirée');

  const state = (await pompiste('GET', '/api/shifts/state')).data;
  assert.strictEqual(state.shift.id, closed.data.next_shift_id);
  assert.strictEqual(state.onDuty, true, 'le pompiste présent continue sur le poste suivant');
  ctx.shift = state.shift;
  assert.strictEqual(dieselOf(ctx.shift).start_meter, 500);
  assert.strictEqual((await pompiste('GET', `/api/shifts/${ctx.shift.id}/report.pdf`)).status, 409, 'pas de rapport avant la clôture');
});

test('les combos d’une vente à crédit arrivent quand elle est entièrement payée', async () => {
  await gerant('POST', `/api/customers/${ctx.fleet.id}/payments`, { amount: 70, method: 'espèces' });
  assert.strictEqual((await customer(ctx.fleet.id)).customer.loyalty_points, 50);

  await gerant('POST', `/api/customers/${ctx.person.id}/payments`, { amount: 20, method: 'espèces' });
  let marie = await customer(ctx.person.id);
  assert.strictEqual(marie.customer.loyalty_points, 0, 'paiement partiel : pas encore de combos');
  assert.strictEqual(marie.combos.pending, 40);
  assert.strictEqual(marie.balance, 28);

  // Paid at the pump, during the open shift.
  const pay = await pompiste('POST', `/api/shifts/${ctx.shift.id}/payments`, { customerId: ctx.person.id, amount: 28 });
  assert.strictEqual(pay.data.balance, 0);
  marie = await customer(ctx.person.id);
  assert.strictEqual(marie.customer.loyalty_points, 40);
  assert.strictEqual(marie.combos.pending, 0);

  // Cancelling: the attendant only asks, the manager decides.
  const url = `/api/shifts/${ctx.shift.id}/payments/${pay.data.id}`;
  assert.strictEqual((await pompiste('DELETE', url)).status, 403);
  assert.strictEqual((await pompiste('POST', `${url}/cancel`, { reason: 'Erreur de montant' })).status, 202);
  assert.strictEqual((await pompiste('POST', `${url}/cancel`)).status, 409, 'déjà demandée');
  assert.strictEqual((await customer(ctx.person.id)).customer.loyalty_points, 40, 'toujours compté en attendant le gérant');
  let detail = (await gerant('GET', `/api/shifts/${ctx.shift.id}`)).data;
  assert.strictEqual(detail.pending_cancellations, 1);
  assert.strictEqual(detail.payments.find((p) => p.id === pay.data.id).cancel_reason, 'Erreur de montant');
  assert.ok((await gerant('GET', '/api/dashboard')).data.alerts.some((a) => a.text.includes('annulation demandée')));

  // Refused: the payment stays; asked again and accepted: it goes, with the combos.
  assert.strictEqual((await gerant('POST', `${url}/keep`)).status, 204);
  assert.strictEqual((await gerant('GET', `/api/shifts/${ctx.shift.id}`)).data.pending_cancellations, 0);
  await pompiste('POST', `${url}/cancel`);
  assert.strictEqual((await gerant('DELETE', url)).status, 204);
  assert.strictEqual((await customer(ctx.person.id)).customer.loyalty_points, 0);
  await pompiste('POST', `/api/shifts/${ctx.shift.id}/payments`, { customerId: ctx.person.id, amount: 28 });
});

test('échange de combos contre du carburant, déduit de la caisse', async () => {
  await gerant('PUT', '/api/settings', { comboThreshold: 40, comboValue: 0.05 });
  const nozzle = dieselOf(ctx.shift);
  const sell = (body) => pompiste('POST', `/api/shifts/${ctx.shift.id}/sales`, { nozzleId: nozzle.nozzle_id, customerId: ctx.person.id, payment: 'combo', ...body });

  const tooMuch = await sell({ amount: 5 }); // 100 combos needed, 40 available
  assert.strictEqual(tooMuch.status, 409);

  // 2 $ = 40 combos → 1,67 L at 1,20 $/L.
  const exchange = await sell({ amount: 2 });
  assert.strictEqual(exchange.status, 201);
  assert.strictEqual(exchange.data.kind, 'combo');
  assert.strictEqual(exchange.data.combos_used, 40);
  assert.strictEqual(exchange.data.liters, 1.67);
  assert.strictEqual(exchange.data.points, 0);
  assert.strictEqual((await customer(ctx.person.id)).customer.loyalty_points, 0);

  // Combos désactivés : rien n'est gagné et l'échange est refusé ; réactivés, tout revient.
  assert.strictEqual((await gerant('PUT', '/api/settings', { combosEnabled: false })).data.combosEnabled, false);
  assert.strictEqual((await pompiste('GET', '/api/setup')).data.combosEnabled, false);
  const noEarn = await sell({ amount: 1, payment: 'credit' });
  assert.strictEqual(noEarn.status, 201);
  assert.strictEqual(noEarn.data.points, 0);
  assert.strictEqual(noEarn.data.points_due, 0);
  assert.strictEqual((await sell({ amount: 1 })).status, 409, 'échange refusé');
  assert.strictEqual((await gerant('PUT', '/api/settings', { combosEnabled: true })).data.combosEnabled, true);

  // An expense entered by mistake: its cancellation is asked, still pending at closing time.
  const expense = await pompiste('POST', `/api/shifts/${ctx.shift.id}/expenses`, { category: 'Autre', amount: 3, description: 'Erreur' });
  await pompiste('POST', `/api/shifts/${ctx.shift.id}/expenses/${expense.data.id}/cancel`);

  // 10 L at 1,20 = 12 $ + 118 $ received (90 $ of it on the customers' records, in the shift too)
  // − 2 $ in combos − 1 $ credit − 3 $ expense = 124 $.
  const closed = await closeShift(ctx.shift, { [nozzle.nozzle_id]: 510 }, { cash: 127 });
  assert.strictEqual(closed.data.combo_amount, 2);
  assert.strictEqual(closed.data.payments_amount, 118);
  assert.strictEqual(closed.data.expected_amount, 124);
  assert.strictEqual(closed.data.variance, 3);

  // The manager decides after the closing; accepting it redoes the reconciliation.
  assert.strictEqual((await gerant('DELETE', `/api/shifts/${ctx.shift.id}/expenses/${expense.data.id}`)).status, 204);
  const after = (await gerant('GET', `/api/shifts/${ctx.shift.id}`)).data;
  assert.strictEqual(after.expected_amount, 127);
  assert.strictEqual(after.variance, 0);
  assert.strictEqual(after.total_amount, 12);
  await gerant('PUT', '/api/settings', { comboThreshold: 100 });
});

test('abonnés : le mois précédent doit être payé avant le jour de paiement de chaque abonné', async () => {
  ctx.shift = (await pompiste('GET', '/api/shifts/current')).data;
  const nozzle = dieselOf(ctx.shift);
  const sale = (await pompiste('POST', `/api/shifts/${ctx.shift.id}/sales`, { nozzleId: nozzle.nozzle_id, customerId: ctx.fleet.id, liters: 10, payment: 'credit' })).data;
  // Last month: this sale; earlier still: the subscriber's first credit (already paid).
  db.prepare("UPDATE sales SET created_at = datetime('now', 'start of month', '-40 days') WHERE customer_id = ? AND id != ?").run(ctx.fleet.id, sale.id);
  db.prepare("UPDATE sales SET created_at = datetime('now', 'start of month', '-3 days') WHERE id = ?").run(sale.id);

  // Each subscriber has their own payment day; the station's setting is only the default of new ones.
  const graceDays = 1;
  assert.strictEqual((await gerant('PUT', `/api/customers/${ctx.fleet.id}`, { paymentDay: 31 })).status, 400);
  assert.strictEqual((await gerant('PUT', `/api/customers/${ctx.fleet.id}`, { paymentDay: graceDays })).data.payment_day, graceDays);
  await gerant('PUT', '/api/settings', { subscriberGraceDays: 20 });
  const fleet = await customer(ctx.fleet.id);
  assert.strictEqual(fleet.customer.payment_day, graceDays, 'le réglage ne change pas un abonné existant');
  assert.strictEqual(fleet.dues.paymentDay, graceDays);
  assert.strictEqual((await customer(ctx.person.id)).customer.payment_day, null, 'un particulier n’a pas de jour de paiement');
  assert.strictEqual(fleet.dues.overdue, 14);
  const late = new Date().getDate() > graceDays;
  assert.strictEqual(fleet.dues.late, late);

  const next = await pompiste('POST', `/api/shifts/${ctx.shift.id}/sales`, { nozzleId: nozzle.nozzle_id, customerId: ctx.fleet.id, liters: 1, payment: 'credit' });
  if (late) {
    assert.strictEqual(next.status, 409);
    assert.match(next.data.error, /retard/);
    const dash = (await gerant('GET', '/api/dashboard')).data;
    assert.ok(dash.alerts.some((a) => a.text.includes('Transports Kivu') && a.text.includes('mois')));
  } else {
    assert.strictEqual(next.status, 201);
  }
  await gerant('POST', `/api/customers/${ctx.fleet.id}/payments`, { amount: 100, method: 'espèces' });
  assert.strictEqual((await customer(ctx.fleet.id)).dues.overdue, 0);
  await gerant('PUT', '/api/settings', { subscriberGraceDays: 5 });
  await gerant('PUT', `/api/customers/${ctx.fleet.id}`, { paymentDay: 5 });
});

test('pompiste : client rapide (particulier), crédit accordé, règlement et dépense', async () => {
  const shift = ctx.shift;
  const nozzle = dieselOf(shift);

  const quick = await pompiste('POST', '/api/customers/quick', { name: 'Garage Mwami' });
  assert.strictEqual(quick.status, 201);
  assert.strictEqual(quick.data.type, 'individual');
  assert.strictEqual((await pompiste('POST', '/api/customers/quick', { name: 'garage mwami' })).data.code, 'duplicate');

  const sale = { customerId: quick.data.id, nozzleId: nozzle.nozzle_id, liters: 100, payment: 'credit' };
  // No credit limit any more: a first credit of any amount goes through, unflagged.
  const granted = await pompiste('POST', `/api/shifts/${shift.id}/sales`, sale);
  assert.strictEqual(granted.status, 201);
  assert.strictEqual(granted.data.over_limit, 0);
  const unpaid = (await pompiste('GET', `/api/customers/${quick.data.id}/unpaid`)).data;
  assert.deepStrictEqual([unpaid.balance, unpaid.credits.length, unpaid.credits[0].user_name, unpaid.credits[0].liters], [granted.data.amount, 1, 'Paul', 100]);

  // The answer was lost and the form sent again: same key, same credit, no duplicate.
  const resend = { customerId: ctx.fleet.id, nozzleId: nozzle.nozzle_id, liters: 1, clientRef: 'pompe-0001-abcd' };
  const first = await pompiste('POST', `/api/shifts/${shift.id}/sales`, resend);
  const again = await pompiste('POST', `/api/shifts/${shift.id}/sales`, resend);
  assert.strictEqual(again.data.id, first.data.id);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM sales WHERE client_ref = 'pompe-0001-abcd'").get().n, 1);

  const exp = await pompiste('POST', `/api/shifts/${shift.id}/expenses`, { category: 'Fournitures', amount: 15, description: 'Eau et savon' });
  assert.strictEqual(exp.status, 201);

  // A customer from before the app pays part of the notebook debt: created on the spot, the old debt declared. No card.
  const payer = await pompiste('POST', '/api/customers/quick', { name: 'Kambale Transport' });
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/payments`, { customerId: payer.data.id, amount: 20, method: 'carte' })).status, 400, 'pas de carte');
  const paid = await pompiste('POST', `/api/shifts/${shift.id}/payments`, { customerId: payer.data.id, amount: 20, method: 'mobile money', oldDebt: 50 });
  assert.strictEqual(paid.status, 201);
  assert.strictEqual(paid.data.balance, 30, 'reste 30 $ de l’ancienne dette');
  const kambale = await customer(payer.data.id);
  assert.ok(kambale.movements.some((m) => m.type === 'old_debt' && m.debit === 50 && m.shiftId === shift.id));
  assert.ok(kambale.movements.some((m) => m.type === 'payment' && m.shiftId === shift.id), 'chaque ligne mène à son poste');
  assert.strictEqual(kambale.customer.old_debt, 50);
  assert.strictEqual((await gerant('GET', '/api/customers/receivables')).data.rows.find((r) => r.id === payer.data.id).old, 30, 'ancienne dette : plus de 30 jours');
  // The manager adds another notebook debt, then removes it.
  assert.strictEqual((await pompiste('POST', `/api/customers/${payer.data.id}/old-debts`, { amount: 10 })).status, 403);
  assert.strictEqual((await gerant('POST', `/api/customers/${payer.data.id}/old-debts`, { amount: 15, note: 'cahier 2025' })).data.balance, 45);
  const added = (await customer(payer.data.id)).movements.find((m) => m.type === 'old_debt' && m.debit === 15);
  assert.strictEqual((await gerant('DELETE', `/api/customers/${payer.data.id}/old-debts/${added.id}`)).data.balance, 30);
  assert.ok((await gerant('GET', '/api/audit?category=clients')).data.some((a) => a.action === 'old_debt_removed'));
  // Paying more without an old debt: the surplus is an advance (negative balance), used by the next credit.
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/payments`, { customerId: payer.data.id, amount: 40 })).data.balance, -10);
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/sales`, { customerId: payer.data.id, nozzleId: nozzle.nozzle_id, amount: 6 })).status, 201);
  assert.strictEqual((await customer(payer.data.id)).balance, -4, 'le crédit est pris sur l’avance');

  const dash = (await gerant('GET', '/api/dashboard')).data;
  assert.ok(dash.alerts.some((a) => a.text.includes('à compléter')));

  const done = await gerant('PUT', `/api/customers/${quick.data.id}`, { phone: '+243 970 000 000', type: 'account' });
  assert.strictEqual(done.data.needs_review, 0);
});

test('client : inscription, demande d’achat confirmée en un geste', async () => {
  const moi = client();
  const reg = await moi('POST', '/api/register', { name: 'Jean Bahati', phone: '+243 990 111 222', password: 'jeanbahati' });
  assert.strictEqual(reg.status, 201);
  assert.strictEqual((await moi('POST', '/api/auth/login', { login: '+243 990 111 222', password: 'jeanbahati' })).status, 200);
  assert.strictEqual((await moi('POST', '/api/register', { name: 'X', phone: '+243990111222', password: 'jeanbahati' })).status, 409);

  assert.strictEqual((await moi('POST', '/api/me/requests', { productId: ctx.diesel.id, amount: 5, payment: 'combo' })).status, 400, 'pas assez de combos');
  assert.strictEqual((await moi('POST', '/api/me/requests', { productId: ctx.diesel.id, amount: 5, payment: 'paid' })).status, 400, 'le comptant se paie à la pompe');

  // On credit by default.
  const created = await moi('POST', '/api/me/requests', { productId: ctx.diesel.id, amount: 24, plate: 'GM-123' });
  assert.strictEqual(created.data.status, 'pending');
  assert.strictEqual(created.data.payment, 'credit');
  const mine = (await pompiste('GET', '/api/requests/pending')).data.find((r) => r.id === created.data.id);
  assert.strictEqual(mine.customer_name, 'Jean Bahati');

  const confirmed = await pompiste('POST', `/api/requests/${mine.id}/confirm`, {});
  assert.strictEqual(confirmed.data.liters, 20);
  assert.strictEqual(confirmed.data.kind, 'credit');
  assert.strictEqual(confirmed.data.points_due, 20);
  assert.strictEqual(confirmed.data.source, 'customer');
  assert.strictEqual((await pompiste('POST', `/api/requests/${mine.id}/confirm`, {})).status, 409);
  assert.strictEqual((await moi('GET', '/api/me/requests/current')).data.status, 'confirmed');

  // The manager cancels a sale that came from a request: the request goes with it (no 500).
  assert.strictEqual((await gerant('DELETE', `/api/shifts/${ctx.shift.id}/sales/${confirmed.data.id}`)).status, 204);
  assert.strictEqual(db.prepare('SELECT status FROM purchase_requests WHERE id = ?').get(mine.id).status, 'cancelled');

  const again = (await moi('POST', '/api/me/requests', { productId: ctx.diesel.id, liters: 5 })).data;
  assert.strictEqual((await pompiste('POST', `/api/requests/${again.id}/reject`, { note: 'Client parti' })).status, 204);
  const third = (await moi('POST', '/api/me/requests', { productId: ctx.diesel.id, liters: 5 })).data;
  assert.strictEqual((await moi('DELETE', `/api/me/requests/${third.id}`)).status, 204);

  const account = (await moi('GET', '/api/me/account')).data;
  assert.strictEqual(account.customer.loyalty_points, 0);
  assert.strictEqual(account.combos.threshold, 100);
  assert.strictEqual((await moi('GET', `/api/customers/${ctx.person.id}`)).status, 403);
});

test('accès : un pompiste ne voit pas le poste d’un autre ; mot de passe changé, autres sessions fermées', async () => {
  await gerant('POST', '/api/users', { name: 'Luc', login: 'luc', password: 'pompiste2', role: 'attendant' });
  const luc = client();
  const lucPhone = client();
  await luc('POST', '/api/auth/login', { login: 'luc', password: 'pompiste2' });
  await lucPhone('POST', '/api/auth/login', { login: 'luc', password: 'pompiste2' });
  assert.strictEqual((await luc('GET', `/api/shifts/${ctx.shift.id}`)).status, 403);
  assert.strictEqual((await luc('GET', `/api/shifts/${ctx.shift.id}/report.pdf`)).status, 403);
  assert.strictEqual((await gerant('POST', `/api/shifts/${ctx.shift.id}/constructor/1/keep`)).status, 404, 'type d’opération inconnu');

  assert.strictEqual((await luc('POST', '/api/auth/password', { current: 'pompiste2', password: 'pompiste3' })).status, 200);
  assert.strictEqual((await lucPhone('GET', '/api/auth/me')).status, 401, 'l’autre téléphone est déconnecté');
  assert.strictEqual((await luc('GET', '/api/auth/me')).status, 200, 'la session en cours reste ouverte');
});

test('actionnaire : consulte tout, ne modifie rien', async () => {
  assert.strictEqual((await gerant('POST', '/api/users', { name: 'Awa', login: 'awa', password: 'actionnaire1', role: 'owner' })).status, 201);
  const awa = client();
  await awa('POST', '/api/auth/login', { login: 'awa', password: 'actionnaire1' });
  assert.strictEqual((await awa('GET', '/api/auth/me')).data.user.role, 'owner');
  for (const url of ['/api/dashboard', '/api/shifts', `/api/shifts/${ctx.shift.id}`, '/api/customers', '/api/expenses', '/api/tanks', '/api/cashbook', '/api/audit', '/api/users']) {
    assert.strictEqual((await awa('GET', url)).status, 200, url);
  }
  const refused = await awa('POST', '/api/expenses', { amount: 5, category: 'Divers', description: 'x' });
  assert.strictEqual(refused.status, 403);
  assert.strictEqual(refused.data.code, 'read_only');
  assert.strictEqual((await awa('PUT', '/api/settings', { stationName: 'Autre' })).status, 403);
  const meters = ctx.shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.start_meter + 1000 }));
  assert.strictEqual((await awa('POST', `/api/shifts/${ctx.shift.id}/checkpoints/preview`, { readings: meters })).status, 200, 'vérifier les compteurs sans rien enregistrer');
  assert.strictEqual((await awa('GET', '/api/backup')).status, 403, 'la sauvegarde reste au gérant');
  assert.strictEqual((await awa('POST', '/api/auth/password', { current: 'actionnaire1', password: 'actionnaire2' })).status, 200, 'son propre mot de passe');
});

test('administrateur : seul à modifier les réglages et la caisse ; le gérant les consulte', async () => {
  assert.strictEqual((await gerant('GET', '/api/auth/me')).data.user.admin, true, 'le compte créé à l’installation est l’administrateur');
  assert.strictEqual((await gerant('POST', '/api/users', { name: 'Chef', login: 'chef', password: 'gerant123', role: 'manager' })).status, 201);
  const chef = client();
  await chef('POST', '/api/auth/login', { login: 'chef', password: 'gerant123' });
  for (const url of ['/api/settings', '/api/cashbook', '/api/users', '/api/products']) assert.strictEqual((await chef('GET', url)).status, 200, url);
  const refused = await chef('PUT', '/api/settings', { stationName: 'Autre' });
  assert.strictEqual(refused.status, 403);
  assert.strictEqual(refused.data.code, 'admin_only');
  assert.strictEqual((await chef('POST', '/api/cashbook/movements', { kind: 'apport', amount: 10 })).status, 403, 'la caisse');
  assert.strictEqual((await chef('POST', '/api/cashbook/counts', { account: 'cash', counted: 10 })).status, 403);
  assert.strictEqual((await chef('PUT', `/api/products/${ctx.diesel.id}`, { price: 9 })).status, 403, 'les prix');
  assert.strictEqual((await chef('POST', '/api/users', { name: 'X', login: 'x', password: 'motdepasse9', role: 'manager' })).status, 403, 'l’équipe');
  // The admin changes a member's login: a taken one is refused, the new one signs in.
  const chefUser = (await gerant('GET', '/api/users')).data.find((u) => u.login === 'chef');
  assert.strictEqual((await gerant('PUT', `/api/users/${chefUser.id}`, { login: 'PAUL' })).data.code, 'duplicate');
  assert.strictEqual((await gerant('PUT', `/api/users/${chefUser.id}`, { login: 'chef2' })).data.login, 'chef2');
  const chef2 = client();
  assert.strictEqual((await chef2('POST', '/api/auth/login', { login: 'chef2', password: 'gerant123' })).status, 200);
  assert.strictEqual((await gerant('PUT', `/api/users/${chefUser.id}`, { login: 'chef' })).status, 200);
  assert.strictEqual((await chef('GET', '/api/shifts')).status, 200, 'le reste du travail du gérant');
});

test('le gérant clôture à la place du pompiste (mobile money), puis corrige la clôture', async () => {
  const shift = (await gerant('GET', `/api/shifts/${ctx.shift.id}`)).data;
  const nozzle = dieselOf(shift);
  const start = nozzle.start_meter;
  const stock = () => db.prepare('SELECT book_stock FROM tanks WHERE id = ?').get(nozzle.tank_id).book_stock;
  const meter = () => db.prepare('SELECT meter FROM nozzles WHERE id = ?').get(nozzle.nozzle_id).meter;
  const stockBefore = stock();
  const count = { cash: 15, mobileMoney: 2 };

  const closed = await closeShift(shift, { [nozzle.nozzle_id]: start + 200 }, count);
  assert.strictEqual(closed.status, 200);
  assert.strictEqual(closed.data.variance, Math.round((15 + closed.data.mobile_money - closed.data.expected_amount) * 100) / 100);
  assert.strictEqual(stock(), stockBefore - 200);
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.action === 'shift_closed'));

  // The real end index was 250 L further: tank and meter follow the correction, closing time stays.
  const correction = { readings: shift.readings.map((r) => ({ nozzleId: r.nozzle_id, endMeter: r.nozzle_id === nozzle.nozzle_id ? start + 250 : r.start_meter })), ...count };
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/correct`, correction)).status, 400, 'motif obligatoire');
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/correct`, { ...correction, reason: 'x' })).status, 403);
  const fixed = await gerant('POST', `/api/shifts/${shift.id}/correct`, { ...correction, reason: 'Index mal lu' });
  assert.strictEqual(fixed.status, 200);
  assert.strictEqual(fixed.data.total_liters, 250);
  assert.strictEqual(fixed.data.closed_at, closed.data.closed_at);
  assert.strictEqual(stock(), stockBefore - 250);
  assert.strictEqual(meter(), start + 250);
  const next = (await gerant('GET', `/api/shifts/${closed.data.next_shift_id}`)).data;
  assert.strictEqual(dieselOf(next).start_meter, start + 250, 'le poste suivant repart de l’index corrigé');
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.action === 'shift_corrected' && a.reason === 'Index mal lu'));
});

test('installation neuve : pas d’inscription client avant le gérant ; origine étrangère refusée', async () => {
  const fresh = createApp({ dbFile: ':memory:' });
  const srv = await new Promise((resolve) => {
    const s = fresh.listen(0, () => resolve(s));
  });
  const url = `http://localhost:${srv.address().port}`;
  const post = (path, body, headers = {}) =>
    fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.strictEqual((await post('/api/register', { name: 'Trop Tôt', phone: '+243990000001', password: 'motdepasse' })).status, 409);
    assert.strictEqual((await (await fetch(`${url}/api/setup`)).json()).needsSetup, true, 'la station reste à configurer');
    assert.strictEqual((await post('/api/auth/login', { login: 'a', password: 'b' }, { Origin: 'https://ailleurs.example' })).status, 403);
    assert.strictEqual((await fetch(`${url}/api/health`)).status, 200);
  } finally {
    srv.close();
  }
});

test('dépenses et rapport avec marge', async () => {
  assert.strictEqual((await pompiste('GET', '/api/expenses')).status, 403);
  const created = await gerant('POST', '/api/expenses', { category: 'Électricité', amount: 300, description: 'Facture SNEL', method: 'mobile money' });
  assert.strictEqual(created.data.expense_date, today());
  const list = (await gerant('GET', `/api/expenses?from=${today()}&to=${today()}`)).data;
  assert.strictEqual(list.total, 315);
  const shiftExpense = list.expenses.find((e) => e.shift_id);
  assert.strictEqual((await gerant('DELETE', `/api/expenses/${shiftExpense.id}`)).status, 409);

  const tank = ctx.tanks.find((t) => t.product_name === 'Gasoil');
  await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 1000, litersReceived: 1000, unitCost: 1 });
  const rep = (await gerant('GET', `/api/reports/sales?from=${today()}&to=${today()}`)).data;
  assert.strictEqual(rep.totals.expenses, 315);
  assert.strictEqual(rep.totals.combos, 2);
  const diesel = rep.byProduct.find((p) => p.product === 'Gasoil');
  assert.strictEqual(diesel.avg_cost, 1);
  assert.strictEqual(typeof diesel.margin_per_liter, 'number');

  // Variances per attendant: shortages and surpluses apart, shifts beyond the 1 $ tolerance counted.
  const paul = rep.byAttendant.find((a) => a.attendant === 'Paul');
  const variances = rep.shifts.filter((s) => s.attendant === 'Paul').map((s) => s.variance);
  const sum = (list) => Math.round(list.reduce((a, b) => a + b, 0) * 100) / 100;
  assert.ok(variances.includes(-2), 'le premier poste : −2 $');
  assert.strictEqual(paul.shifts, variances.length);
  assert.strictEqual(paul.outside, variances.filter((v) => Math.abs(v) > 1).length);
  assert.strictEqual(paul.shortages, sum(variances.filter((v) => v < 0)));
  assert.strictEqual(paul.surpluses, sum(variances.filter((v) => v > 0)));
  assert.strictEqual(paul.worst, Math.min(...variances));
  assert.ok(rep.stock.some((s) => s.name === 'Cuve Gasoil' && s.delivered >= 1000));
  const theirs = (await gerant('GET', `/api/shifts?attendant=${paul.attendant_id}`)).data;
  assert.ok(theirs.length && theirs.every((s) => s.attendant_name === 'Paul'));

  // The period as a PDF.
  const pdf = await gerant('GET', `/api/reports/period.pdf?from=${today()}&to=${today()}`);
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.raw.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.raw.toString('latin1').includes('(\\311carts par pompiste)'));
  // The cash book of the period: both accounts and every movement.
  assert.ok(pdf.raw.toString('latin1').includes('(Mouvements de caisse)'));
  assert.ok(pdf.raw.toString('latin1').includes('(Mobile money)'));
  assert.strictEqual((await pompiste('GET', `/api/reports/period.pdf?from=${today()}&to=${today()}`)).status, 403);

  const res = await fetch(`${baseUrl}/api/reports/sales?from=${today()}&to=${today()}&format=csv`);
  assert.strictEqual(res.status, 401);
});

test('sauvegarde téléchargeable et journal des changements', async () => {
  const backup = await gerant('GET', '/api/backup');
  assert.strictEqual(backup.status, 200);
  assert.strictEqual(backup.raw.subarray(0, 15).toString(), 'SQLite format 3', 'un vrai fichier SQLite');
  assert.strictEqual((await pompiste('GET', '/api/backup')).status, 403);

  // During the open shift: the index of each gasoil meter first.
  const asked = (await gerant('PUT', `/api/products/${ctx.diesel.id}`, { price: 1.25 })).data;
  assert.strictEqual(asked.code, 'meters_required');
  await gerant('PUT', `/api/products/${ctx.diesel.id}`, { price: 1.25, meters: asked.nozzles.map((n) => ({ nozzleId: n.nozzle_id, meter: n.last })) });
  const journal = (await gerant('GET', '/api/audit')).data;
  const accepted = journal.find((a) => a.action === 'cancel_accepted');
  assert.ok(accepted, 'annulation acceptée gardée au journal');
  assert.strictEqual(accepted.category, 'annulations');
  assert.ok(journal.some((a) => a.category === 'prix' && a.summary.includes('1,200 → 1,250')));
  assert.ok(journal.some((a) => a.category === 'reglages' && a.summary.includes('programme de combos')));
  assert.ok(journal.some((a) => a.category === 'equipe' && a.summary.includes('mot de passe') === false));
  assert.ok(journal.some((a) => a.category === 'donnees'));
  assert.ok((await gerant('GET', '/api/audit?category=prix')).data.every((a) => a.category === 'prix'));
  assert.strictEqual((await pompiste('GET', '/api/audit')).status, 403);
  const history = (await gerant('GET', `/api/products/${ctx.diesel.id}/history`)).data;
  assert.strictEqual(history[0].price, 1.25);
  assert.strictEqual(history[0].subscriber_price, 1.4, 'le prix abonné est gardé dans l’historique');
});

test('créances par ancienneté, relevé PDF, prix programmé', async () => {
  // Garage Mwami's credit is 40 days old: the first to chase.
  const garage = (await gerant('GET', '/api/customers')).data.find((c) => c.name === 'Garage Mwami');
  db.prepare("UPDATE sales SET created_at = datetime('now', '-40 days') WHERE customer_id = ? AND kind = 'credit'").run(garage.id);
  const receivables = (await gerant('GET', '/api/customers/receivables')).data;
  const row = receivables.rows.find((r) => r.id === garage.id);
  assert.strictEqual(row.old, row.balance, 'tout le solde a plus de 30 jours');
  assert.ok(row.oldest_days >= 40);
  assert.strictEqual(receivables.rows[0].id, garage.id, 'les plus anciennes dettes en premier');
  assert.ok(receivables.totals.balance >= row.balance);
  assert.strictEqual((await pompiste('GET', '/api/customers/receivables')).status, 403);

  const month = today().slice(0, 7);
  const statement = await gerant('GET', `/api/customers/${garage.id}/statement.pdf?month=${month}`);
  assert.strictEqual(statement.status, 200);
  assert.strictEqual(statement.raw.subarray(0, 5).toString(), '%PDF-');
  assert.match(statement.raw.toString('latin1'), /\(Solde au d\\351but du mois\)/);
  const chosen = await gerant('GET', `/api/customers/${garage.id}/statement.pdf?from=${month}-01&to=${today()}`);
  assert.strictEqual(chosen.status, 200);
  // From the 1st to today is the whole month on its last day.
  const lastDay = new Date(`${today()}T12:00:00Z`).getUTCMonth() !== new Date(Date.parse(`${today()}T12:00:00Z`) + 864e5).getUTCMonth();
  assert.match(chosen.raw.toString('latin1'), lastDay ? /\(Solde au d\\351but du mois\)/ : /\(Solde au d\\351but de la p\\351riode\)/);
  assert.strictEqual((await gerant('GET', `/api/customers/${garage.id}/statement.pdf?from=${today()}&to=${month}-01`)).status, today() === `${month}-01` ? 200 : 400);
  assert.strictEqual((await gerant('GET', '/api/me/statement.pdf')).status, 403);

  // A price scheduled for later does not change today's price; once due, the next read applies it.
  const essence = ctx.products.find((p) => p.name === 'Essence');
  const local = (ms) => new Date(Date.now() + ms).toLocaleString('sv-SE').replace(' ', 'T').slice(0, 16);
  assert.strictEqual((await gerant('PUT', `/api/products/${essence.id}`, { price: 1.6, effectiveAt: local(-3600e3) })).status, 400, 'date passée');
  const scheduled = await gerant('PUT', `/api/products/${essence.id}`, { price: 1.6, subscriberPrice: 1.7, effectiveAt: local(2 * 86400e3) });
  assert.strictEqual(scheduled.data.price, 1.5);
  assert.strictEqual(scheduled.data.next_price, 1.6);
  db.prepare("UPDATE products SET next_price_at = datetime('now', '-1 minute') WHERE id = ?").run(essence.id);
  const now = (await gerant('GET', '/api/products')).data.find((p) => p.id === essence.id);
  assert.strictEqual(now.price, 1.6);
  assert.strictEqual(now.subscriber_price, 1.7);
  assert.strictEqual(now.next_price, null);
  assert.ok((await gerant('GET', '/api/audit?category=prix')).data.some((a) => a.action === 'price_applied'));
});

test('un seul poste à la fois, livre de caisse (espèces et mobile money), livraisons à crédit', async () => {
  const cash = async () => (await gerant('GET', '/api/cashbook')).data.balances;
  // Timestamps are to the second: the count is taken apart from what came before and after.
  await nextSecond();
  assert.strictEqual((await gerant('POST', '/api/cashbook/movements', { kind: 'opening', account: 'cash', amount: 100 })).status, 201);
  await gerant('POST', '/api/cashbook/movements', { kind: 'opening', account: 'momo', amount: 0 });
  await nextSecond();
  assert.strictEqual((await cash()).cash.balance, 100, 'le livre part du comptage');

  // One shift for the whole station, always open: a second attendant joins it, nobody opens another.
  const open = (await gerant('GET', '/api/shifts/open')).data;
  assert.ok(open, 'toujours un poste ouvert');
  await gerant('POST', '/api/users', { name: 'Béa', login: 'bea', password: 'pompiste9', role: 'attendant' });
  const bea = client();
  await bea('POST', '/api/auth/login', { login: 'bea', password: 'pompiste9' });
  const refused = await bea('POST', '/api/shifts', {});
  assert.strictEqual(refused.status, 409);
  assert.strictEqual(refused.data.code, 'shift_open');
  assert.strictEqual((await bea('POST', `/api/shifts/${open.id}/sales`, {})).data.code, 'not_on_duty');
  await bea('POST', `/api/shifts/${open.id}/join`);
  assert.ok((await gerant('GET', '/api/shifts/open')).data.on_duty.includes('Béa'));
  ctx.bea = bea;

  // Cash handed over goes into the till, mobile money into its own balance.
  const running = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  await bea('POST', `/api/shifts/${open.id}/momo`, { productId: ctx.diesel.id, liters: 24 }); // 24 L at 1,25 (changed during the shift before) = 30 $
  await bea('POST', `/api/shifts/${open.id}/expenses`, { category: 'Fournitures', amount: 5, description: 'Eau' }); // paid from the till
  await closeShift(running, Object.fromEntries(running.readings.map((r) => [r.nozzle_id, r.start_meter + 100])), { cash: 50 });
  let b = await cash();
  assert.strictEqual(b.cash.balance, 150);
  assert.strictEqual(b.momo.balance, 30);
  // Mobile money only reaches the till when withdrawn.
  await gerant('POST', '/api/cashbook/movements', { kind: 'retrait_momo', amount: 15 });
  assert.strictEqual((await gerant('POST', '/api/cashbook/movements', { kind: 'versement_banque', account: 'momo', amount: 1 })).status, 400);
  b = await cash();
  assert.strictEqual(b.cash.balance, 165);
  assert.strictEqual(b.momo.balance, 15);
  // The manager's cash expense; a payment entered on the customer's record goes into the open shift's money.
  await gerant('POST', '/api/expenses', { category: 'Fournitures', amount: 10, description: 'Ampoules', method: 'espèces' });
  await gerant('POST', `/api/customers/${ctx.person.id}/payments`, { amount: 5, method: 'espèces' });
  assert.strictEqual((await cash()).cash.balance, 155);

  // A delivery paid on the spot leaves the till; one on credit is a debt to the supplier.
  const tank = ctx.tanks[0];
  await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 30, litersReceived: 30, unitCost: 1, payment: 'cash', payMethod: 'mobile money' });
  assert.strictEqual((await cash()).cash.balance, 125, 'payée comptant : toujours en espèces, jamais en mobile money');
  // The manager works the pump too: always on duty on « Mon poste ».
  assert.strictEqual((await gerant('GET', '/api/shifts/state')).data.onDuty, true);
  assert.strictEqual((await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 100, litersReceived: 100, unitCost: 1.1, payment: 'credit' })).status, 400, 'fournisseur obligatoire');
  await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 100, litersReceived: 100, unitCost: 1.1, payment: 'credit', supplier: 'Total Goma' });
  assert.strictEqual((await cash()).cash.balance, 125, 'à crédit : rien ne sort de la caisse');
  let sup = (await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.name === 'Total Goma');
  assert.strictEqual(sup.balance, 110);
  assert.ok((await gerant('GET', '/api/dashboard')).data.alerts.some((a) => a.text.includes('fournisseurs')));
  const paid = await gerant('POST', '/api/suppliers/payments', { supplier: 'total goma', amount: 60, method: 'espèces' });
  sup = paid.data.suppliers.find((s) => s.name === 'Total Goma');
  assert.strictEqual(sup.balance, 50, 'même fournisseur, quelle que soit la casse');
  assert.strictEqual((await cash()).cash.balance, 65);

  // Counting the till keeps the gap; the book and its PDF.
  const counted = await gerant('POST', '/api/cashbook/counts', { account: 'cash', counted: 64 });
  assert.strictEqual(counted.data.balances.cash.lastCount.diff, -1);
  const book = (await gerant('GET', '/api/cashbook?account=cash')).data;
  assert.ok(book.movements.some((m) => m.source === 'shift') && book.movements.some((m) => m.source === 'supplier_payment'));
  // The attendant's expenses show in the book, the shift coming in before them.
  const spent = book.movements.find((m) => m.source === 'expense' && m.label.includes('du poste n°'));
  assert.ok(spent, 'dépense du pompiste dans la caisse');
  const its = book.movements.find((m) => m.source === 'shift' && spent.link === m.link);
  assert.ok(its && its.label.includes('dépenses du poste'));
  assert.strictEqual(book.days.at(-1).end, 65);
  const pdf = await gerant('GET', '/api/cashbook.pdf');
  assert.strictEqual(pdf.raw.subarray(0, 5).toString(), '%PDF-');
  assert.strictEqual((await pompiste('GET', '/api/cashbook')).status, 403);
  assert.ok((await gerant('GET', '/api/audit?category=caisse')).data.some((a) => a.action === 'supplier_payment'));

  // Old deliveries entered to set the stock: « déjà payée » leaves nothing in the till, and the
  // payment of one can be corrected afterwards (here 3 300 $ still owed to the supplier).
  const before = (await cash()).cash.balance;
  const old = (await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 50, litersReceived: 50, unitCost: 1, payment: 'prepaid' })).data;
  assert.strictEqual((await cash()).cash.balance, before, 'déjà payée : rien ne sort de la caisse');
  const cashOld = (await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 40, litersReceived: 40, unitCost: 1, payment: 'cash' })).data;
  assert.strictEqual((await cash()).cash.balance, before - 40);
  assert.strictEqual((await gerant('PUT', `/api/deliveries/${cashOld.id}`, { payment: 'credit', amount: 3300 })).status, 400, 'fournisseur obligatoire');
  const fixed = await gerant('PUT', `/api/deliveries/${cashOld.id}`, { payment: 'credit', supplier: 'Ancien Fournisseur', amount: 3300 });
  assert.strictEqual(fixed.status, 200);
  assert.strictEqual((await cash()).cash.balance, before, 'corrigée : la sortie de caisse disparaît');
  sup = (await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.name === 'Ancien Fournisseur');
  assert.strictEqual(sup.balance, 3300);
  assert.strictEqual((await gerant('PUT', `/api/deliveries/${old.id}`, { payment: 'prepaid' })).data.payment, 'prepaid');
  assert.ok((await gerant('GET', '/api/audit?category=donnees')).data.some((a) => a.action === 'delivery_update'));
  assert.strictEqual((await pompiste('PUT', `/api/deliveries/${old.id}`, { payment: 'cash' })).status, 403);
});

test('relève, fermeture du soir et ouverture du matin : le poste continue', async () => {
  const bea = ctx.bea;
  const shift = (await pompiste('GET', '/api/shifts/state')).data.shift;
  await pompiste('POST', `/api/shifts/${shift.id}/join`);
  await bea('POST', `/api/shifts/${shift.id}/join`);
  assert.deepStrictEqual((await gerant('GET', `/api/shifts/${shift.id}`)).data.on_duty.sort(), ['Béa', 'Paul'], 'deux pompistes sur le même poste');
  const diesel = dieselOf(shift);
  const at = (dieselLiters) => shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.start_meter + (r.nozzle_id === diesel.nozzle_id ? dieselLiters : 0) }));
  await nextSecond();

  // Paul enters a credit, then hands over: the mini report says what he should pass on.
  const kambale = (await pompiste('POST', '/api/customers/quick', { name: 'Client Relève' })).data;
  const credit = (await pompiste('POST', `/api/shifts/${shift.id}/sales`, { customerId: kambale.id, nozzleId: diesel.nozzle_id, amount: 6 })).data;
  assert.ok(credit.user_id, 'le crédit garde le nom du pompiste');
  const preview = (await pompiste('POST', `/api/shifts/${shift.id}/checkpoints/preview`, { kind: 'releve', readings: at(20) })).data;
  assert.strictEqual(preview.liters, 20);
  assert.strictEqual(preview.credits, 6);
  // + 5 $ paid on Marie's record, in this shift (test above).
  assert.strictEqual(preview.expected, Math.round((20 * diesel.unit_price - 6 + 5) * 100) / 100);
  const relief = await pompiste('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'releve', readings: at(20), cash: preview.expected });
  assert.strictEqual(relief.status, 201);
  assert.strictEqual(relief.data.report.variance, 0);
  // Béa is on duty too: she gets Paul's mini report on her phone, once; Paul does not.
  const unseen = (await bea('GET', '/api/shifts/reports/unseen')).data;
  assert.deepStrictEqual(unseen.map((r) => [r.id, r.kind, r.by]), [[relief.data.report.id, 'releve', 'Paul']]);
  assert.deepStrictEqual((await pompiste('GET', '/api/shifts/reports/unseen')).data, []);
  assert.strictEqual((await bea('POST', `/api/shifts/reports/${relief.data.report.id}/seen`)).status, 200);
  assert.deepStrictEqual((await bea('GET', '/api/shifts/reports/unseen')).data, []);
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/sales`, { customerId: kambale.id, nozzleId: diesel.nozzle_id, amount: 1 })).data.code, 'not_on_duty', 'parti en pause');
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'releve', readings: at(10) })).status, 403);
  await nextSecond();

  // Béa carries on with the money Paul passed on, then closes the station at 19:00.
  assert.strictEqual((await bea('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'fermeture', readings: at(10) })).status, 400, 'index plus bas que le dernier relevé');
  // 5 L paid by mobile money: they stay on the station's account, the cash counted is the rest.
  const momo = (await bea('POST', `/api/shifts/${shift.id}/momo`, { productId: diesel.product_id, liters: 5 })).data.amount;
  const evening = await bea('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'fermeture', readings: at(30), cash: Math.round((preview.expected + 10 * diesel.unit_price - momo) * 100) / 100 });
  assert.strictEqual(evening.status, 201);
  // Every report counts from the shift's opening: its indexes, the change it received, all its operations.
  assert.strictEqual(evening.data.report.received, 0);
  assert.strictEqual(evening.data.report.liters, 30, 'depuis l’ouverture du poste');
  assert.strictEqual(evening.data.report.credits, 6);
  assert.strictEqual(evening.data.report.nozzles.find((n) => n.nozzle_id === diesel.nozzle_id).from, diesel.start_meter);
  assert.strictEqual(evening.data.report.mobile_money, momo);
  assert.strictEqual(evening.data.report.expected_cash, evening.data.report.cash);
  assert.strictEqual(evening.data.report.variance, 0);
  assert.ok(evening.data.shift.station_closed_at);
  assert.strictEqual(evening.data.shift.status, 'open', 'la fermeture ne clôture pas le poste');
  assert.strictEqual((await bea('POST', `/api/shifts/${shift.id}/join`)).data.code, 'station_closed');
  // The station closed: a dip or a delivery waits for the morning opening.
  assert.strictEqual((await gerant('GET', '/api/stock/status')).data.stationClosed, true);
  const closedTank = (await gerant('GET', '/api/tanks')).data.find((t) => t.product_id === diesel.product_id);
  assert.strictEqual((await gerant('POST', '/api/dips', { tankId: closedTank.id, measured: closedTank.book_stock })).data.code, 'station_closed');
  assert.strictEqual((await gerant('POST', '/api/deliveries', { tankId: closedTank.id, litersOrdered: 100, payment: 'prepaid' })).data.code, 'station_closed');
  await nextSecond();

  // Paul opens in the morning: same indexes, same money; the shift continues.
  const state = (await pompiste('GET', '/api/shifts/state')).data;
  assert.strictEqual(state.lastReport.kind, 'fermeture');
  const morning = await pompiste('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'ouverture', readings: at(30), cash: evening.data.report.cash });
  assert.strictEqual(morning.status, 201);
  assert.strictEqual(morning.data.report.liters, 30, 'depuis l’ouverture du poste');
  assert.strictEqual(morning.data.report.variance, 0);
  assert.strictEqual(morning.data.shift.station_closed_at, null);
  assert.strictEqual((await gerant('GET', '/api/stock/status')).data.stationClosed, false);
  assert.deepStrictEqual(morning.data.shift.on_duty, ['Paul']);
  assert.strictEqual(morning.data.shift.checkpoints.length, 3);

  // 15:30: the manager closes; the next shift opens with Paul on it.
  assert.strictEqual((await gerant('PUT', `/api/nozzles/${diesel.nozzle_id}`, { meter: 99999 })).status, 409, 'index déjà relevé sur ce poste');
  const done = await closeShift(morning.data.shift, Object.fromEntries(at(30).map((r) => [r.nozzleId, r.meter])), { cash: 0 });
  assert.strictEqual(done.status, 200);
  assert.strictEqual(done.data.total_liters, 30);
  const next = (await pompiste('GET', '/api/shifts/state')).data;
  assert.strictEqual(next.shift.id, done.data.next_shift_id);
  assert.strictEqual(next.onDuty, true);
  assert.strictEqual((await pompiste('POST', `/api/shifts/${next.shift.id}/close`, {})).status, 403, 'le pompiste ne clôture jamais');
  // The manager's state of the shift: who entered what, and a reading of the meters without saving it.
  const live = await gerant('POST', `/api/shifts/${next.shift.id}/checkpoints/preview`, { readings: next.shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.start_meter + 5 })) });
  assert.strictEqual(live.status, 200);
  assert.strictEqual(live.data.liters, 5 * next.shift.readings.length);
  assert.strictEqual((await gerant('GET', `/api/shifts/${next.shift.id}`)).data.checkpoints.length, 0, 'le contrôle n’enregistre rien');
  assert.strictEqual((await gerant('GET', `/api/shifts/${shift.id}`)).data.sales.find((s) => s.id === credit.id).user_name, 'Paul');
  assert.strictEqual(dieselOf(next.shift).start_meter, diesel.start_meter + 30);

  // The station's starting index, set while the shift is open and nothing read yet: the shift starts from it.
  const set = await gerant('PUT', `/api/nozzles/${diesel.nozzle_id}`, { meter: 96677.58 });
  assert.strictEqual(set.status, 200);
  assert.strictEqual(dieselOf((await gerant('GET', `/api/shifts/${next.shift.id}`)).data).start_meter, 96677.58);
  assert.ok((await gerant('GET', '/api/audit?category=reglages')).data.some((a) => a.summary.includes('96677.58') && a.summary.includes(`poste n°${next.shift.id}`)));
});

test('tests de pompe : remis en cuve une fois approuvés par le gérant, pas vendus', async () => {
  const shift = (await pompiste('GET', '/api/shifts/state')).data.shift;
  const diesel = dieselOf(shift);
  const stock = async () => (await gerant('GET', '/api/tanks')).data.find((t) => t.id === diesel.tank_id).book_stock;
  const before = await stock();

  // The attendant enters two tests: they wait for the manager. Sending one again changes nothing.
  const t1 = await pompiste('POST', `/api/shifts/${shift.id}/tests`, { nozzleId: diesel.nozzle_id, liters: 20, note: 'étalonnage', clientRef: 'test-pompe-1' });
  assert.strictEqual(t1.status, 201);
  assert.strictEqual(t1.data.status, 'pending');
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/tests`, { nozzleId: diesel.nozzle_id, liters: 20, clientRef: 'test-pompe-1' })).data.id, t1.data.id);
  const t2 = (await pompiste('POST', `/api/shifts/${shift.id}/tests`, { nozzleId: diesel.nozzle_id, liters: 5 })).data;
  const t3 = (await pompiste('POST', `/api/shifts/${shift.id}/tests`, { nozzleId: diesel.nozzle_id, liters: 3 })).data;
  assert.ok((await gerant('GET', '/api/dashboard')).data.alerts.some((a) => a.text.includes('tests de pompe') && a.link === `#/postes/${shift.id}`));
  assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/tests/${t1.data.id}/decide`, { approve: true })).status, 403, 'seul le gérant approuve');

  // Approved before the closing: 50 L on the meter, 20 L back in the tank, 30 L sold.
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/tests/${t1.data.id}/decide`, { approve: true })).status, 200);
  const closed = await closeShift(shift, { [diesel.nozzle_id]: diesel.start_meter + 50 }, { cash: 0 });
  assert.strictEqual(closed.status, 200);
  assert.strictEqual(dieselOf(closed.data).liters, 30);
  assert.strictEqual(dieselOf(closed.data).tested, 20);
  assert.strictEqual(await stock(), Math.round((before - 30) * 100) / 100);

  // The second, approved after the closing: the shift is recomputed (5 L less sold, back in the tank).
  const expected = closed.data.expected_amount;
  const approved = (await gerant('POST', `/api/shifts/${shift.id}/tests/${t2.id}/decide`, { approve: true })).data;
  assert.strictEqual(dieselOf(approved).liters, 25);
  assert.strictEqual(approved.expected_amount, Math.round((expected - 5 * diesel.unit_price) * 100) / 100);
  assert.strictEqual(await stock(), Math.round((before - 25) * 100) / 100);
  // Decided once: a confirmed test can not change any more. A cancelled one stays sold.
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/tests/${t2.id}/decide`, { approve: false })).status, 409);
  const refused = (await gerant('POST', `/api/shifts/${shift.id}/tests/${t3.id}/decide`, { approve: false })).data;
  assert.strictEqual(dieselOf(refused).liters, 25);
  assert.strictEqual(refused.pump_tests.find((t) => t.id === t3.id).status, 'rejected');
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.action === 'pump_test_approved'));
  assert.strictEqual((await gerant('GET', `/api/shifts/${shift.id}/report.pdf`)).raw.subarray(0, 5).toString(), '%PDF-');

  // More litres approved than the meter counted: refused.
  const big = (await pompiste('POST', `/api/shifts/${shift.id}/tests`, { nozzleId: diesel.nozzle_id, liters: 1 })).status;
  assert.strictEqual(big, 409, 'poste clôturé : plus de saisie');
  const next = (await gerant('GET', `/api/shifts/${closed.data.next_shift_id}`)).data;
  const own = await gerant('POST', `/api/shifts/${next.id}/tests`, { nozzleId: diesel.nozzle_id, liters: 10 });
  assert.strictEqual(own.data.status, 'approved', 'saisi par le gérant : approuvé d’office');
  const tooMuch = await closeShift(next, { [diesel.nozzle_id]: dieselOf(next).start_meter + 4 }, { cash: 0 });
  assert.strictEqual(tooMuch.status, 400);
  assert.match(tooMuch.data.error, /tests de pompe/);
});

test('monnaie laissée aux pompistes, dépense du pompiste dans la caisse, cuves du rapport', async () => {
  const shift = (await gerant('GET', `/api/shifts/${(await gerant('GET', '/api/shifts/open')).data.id}`)).data;
  const diesel = dieselOf(shift);
  const ends = { [diesel.nozzle_id]: diesel.start_meter + 20 }; // 10 L of it went back in after a test
  const book = async () => (await gerant('GET', '/api/cashbook')).data;

  // The attendant's expense shows in the cash book as soon as it is entered.
  const spent = (await pompiste('POST', `/api/shifts/${shift.id}/expenses`, { category: 'Fournitures', amount: 3, description: 'Savon' })).data;
  assert.ok((await book()).movements.some((m) => m.source === 'expense' && m.id === spent.id && m.out === 3), 'sortie visible tout de suite');

  // The change left stays with the attendants: the cash handed over is the rest, and the gap counts both.
  const before = (await book()).balances.cash.balance;
  const closed = (await closeShift(shift, ends, { cash: 30, changeLeft: 20 })).data;
  assert.strictEqual(closed.change_left, 20);
  assert.strictEqual(closed.variance, Math.round((30 + 20 + closed.mobile_money - closed.expected_amount) * 100) / 100);
  // The till gets the cash handed over (the expense already went out): 30 + 3.
  const after = await book();
  assert.strictEqual(after.balances.cash.balance, Math.round((before + 30 + 3) * 100) / 100);
  assert.ok(after.movements.find((m) => m.source === 'shift' && m.id === shift.id).label.includes('monnaie laissée'));

  // The next shift starts with the change: its first relief and its closing count it.
  const next = (await gerant('GET', `/api/shifts/${closed.next_shift_id}`)).data;
  assert.strictEqual(next.change_received, 20);
  const preview = await gerant('POST', `/api/shifts/${next.id}/checkpoints/preview`, { readings: next.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.start_meter })) });
  assert.strictEqual(preview.data.received, 20);
  const second = (await closeShift(next, {}, { cash: 20 })).data;
  assert.strictEqual(second.expected_amount, 20);
  assert.strictEqual(second.variance, 0);

  // The tanks as the shift left them, in its detail and its report.
  assert.ok(closed.tanks.length >= 2);
  assert.strictEqual(closed.tanks.find((t) => t.tank_id === diesel.tank_id).sold, 10);
  const pdf = await gerant('GET', `/api/shifts/${shift.id}/report.pdf`);
  assert.strictEqual(pdf.raw.subarray(0, 5).toString(), '%PDF-');
});

test('clôture en deux temps : les index d’abord, l’argent ensuite', async () => {
  const open = (await gerant('GET', '/api/shifts/current')).data;
  const closed = (await gerant('POST', `/api/shifts/${open.id}/close`, { readings: open.readings.map((r) => ({ nozzleId: r.nozzle_id, endMeter: r.start_meter + 10 })) })).data;
  assert.strictEqual(closed.counted_at, null, 'argent pas encore compté');
  assert.strictEqual(closed.variance, null);
  assert.ok(closed.next_shift_id, 'le poste suivant est ouvert aussitôt');
  assert.ok((await gerant('GET', '/api/dashboard')).data.alerts.some((a) => a.text === `Poste n°${open.id} : argent à compter`));
  assert.strictEqual((await gerant('GET', `/api/shifts/${open.id}/report.pdf`)).status, 200);
  const cash = Math.round((closed.expected_amount - 5 - closed.mobile_money) * 100) / 100;
  const counted = (await gerant('POST', `/api/shifts/${open.id}/count`, { cash, changeLeft: 5 })).data;
  assert.ok(counted.counted_at);
  assert.strictEqual(counted.variance, 0);
  assert.strictEqual((await gerant('GET', `/api/shifts/${closed.next_shift_id}`)).data.change_received, 5, 'la monnaie passe au poste en cours');
  assert.strictEqual((await gerant('POST', `/api/shifts/${open.id}/count`, { cash: 1 })).status, 409, 'compté une seule fois');
  assert.strictEqual((await gerant('POST', `/api/shifts/${open.id}/correct`, { reason: 'x', readings: [] })).status, 400, 'une correction redonne l’argent');

  // Forgotten operations, added by the manager after the closing: the shift is recomputed.
  assert.strictEqual((await gerant('POST', `/api/shifts/${open.id}/expenses`, { amount: 5, category: 'Autre', description: 'Oubliée' })).status, 201);
  assert.strictEqual((await gerant('GET', `/api/shifts/${open.id}`)).data.variance, 5, 'la dépense oubliée explique un surplus');
  await gerant('POST', `/api/shifts/${open.id}/momo`, { productId: ctx.diesel.id, liters: 2 });
  const late = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  assert.ok(late.mobile_money > closed.mobile_money, 'le mobile money oublié compte');
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.summary.startsWith(`Oubli ajouté au poste n°${open.id}`)));
  assert.strictEqual((await pompiste('POST', `/api/shifts/${open.id}/expenses`, { amount: 1, category: 'Autre', description: 'x' })).status, 409, 'le pompiste n’ajoute rien à un poste clôturé');

  // An operation entered wrongly: the manager corrects it, the closed shift is recomputed.
  const expense = (await gerant('GET', `/api/shifts/${open.id}`)).data.expenses.find((e) => e.description === 'Oubliée');
  const fixed = await gerant('PUT', `/api/shifts/${open.id}/expenses/${expense.id}`, { amount: 8, description: 'Oubliée (8 $)' });
  assert.strictEqual(fixed.status, 200);
  assert.strictEqual(fixed.data.amount, 8);
  assert.strictEqual((await gerant('GET', `/api/shifts/${open.id}`)).data.expenses_amount, round2(closed.expenses_amount + 8));
  const momoRow = (await gerant('GET', `/api/shifts/${open.id}`)).data.momo.at(-1);
  assert.strictEqual((await gerant('PUT', `/api/shifts/${open.id}/momo/${momoRow.id}`, { liters: 4 })).data.liters, 4);
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.summary.startsWith(`Opération corrigée par le gérant, poste n°${open.id}`)));
  assert.strictEqual((await pompiste('PUT', `/api/shifts/${open.id}/expenses/${expense.id}`, { amount: 1 })).status, 403, 'le gérant seul corrige');
});

test('particulier : pas de nouveau crédit avant paiement du précédent ; livre de caisse par entrées ou sorties', async () => {
  const open = (await gerant('GET', '/api/shifts/current')).data;
  const c = (await gerant('POST', '/api/customers/quick', { name: 'Jean Particulier' })).data;
  assert.strictEqual((await gerant('POST', `/api/shifts/${open.id}/sales`, { customerId: c.id, productId: ctx.diesel.id, amount: 10 })).status, 201);
  const second = await gerant('POST', `/api/shifts/${open.id}/sales`, { customerId: c.id, productId: ctx.diesel.id, amount: 5 });
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.data.code, 'has_credit');
  assert.match(second.data.error, /déjà un crédit non payé de 10,00/);
  // Granted all the same once confirmed: flagged, and the manager is told.
  const granted = await gerant('POST', `/api/shifts/${open.id}/sales`, { customerId: c.id, productId: ctx.diesel.id, amount: 5, grantCredit: true });
  assert.deepStrictEqual([granted.status, granted.data.over_limit], [201, 2], 'accordé malgré un crédit en cours');
  const alert = (await gerant('GET', '/api/dashboard')).data.alerts.find((a) => a.type === 'credit_en_cours' && a.key === `credit_en_cours:${granted.data.id}`);
  assert.ok(alert && alert.text.includes('Jean Particulier'), 'signalé au gérant');
  assert.strictEqual((await gerant('DELETE', `/api/shifts/${open.id}/sales/${granted.data.id}`)).status, 204);
  // A credit entered wrongly: 10 $ instead of 4 $, corrected by the manager.
  const sale = (await gerant('GET', `/api/shifts/${open.id}`)).data.sales.find((s) => s.customer_id === c.id);
  const corrected = (await gerant('PUT', `/api/shifts/${open.id}/sales/${sale.id}`, { amount: 4 })).data;
  assert.strictEqual(corrected.amount, 4);
  assert.strictEqual((await customer(c.id)).customer.balance, 4, 'le solde du client suit');

  for (const part of ['all', 'in', 'out']) {
    const pdf = await gerant('GET', `/api/cashbook.pdf?part=${part}&from=2026-01-01&to=2026-12-31`);
    assert.strictEqual(pdf.status, 200, part);
    assert.ok(pdf.raw.subarray(0, 5).toString() === '%PDF-');
  }
  assert.strictEqual((await gerant('GET', '/api/cashbook.pdf?part=tout')).status, 400);
  assert.strictEqual((await gerant('GET', '/api/cashbook.pdf?from=2026-02-01&to=2026-01-01')).status, 400);
});

test('livraison pendant le poste : le carburant déjà vendu (index) sort du stock ; fournisseurs et coordonnées', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const diesel = dieselOf(shift);
  const tank = (await gerant('GET', '/api/tanks')).data.find((t) => t.id === diesel.tank_id);
  const m = (await gerant('GET', '/api/stock/meters')).data.find((x) => x.nozzleId === diesel.nozzle_id);
  assert.strictEqual(m.tankId, tank.id);

  // 400 L sold since the opening: without the index the tank would overflow; with it, it fits.
  const room = round2(tank.capacity - tank.book_stock);
  const delivery = { tankId: tank.id, litersOrdered: room + 100, litersReceived: room + 100, payment: 'credit', unitCost: 1, supplier: 'Engen Goma' };
  const over = await gerant('POST', '/api/deliveries', delivery);
  assert.strictEqual(over.status, 409);
  assert.strictEqual(over.data.code, 'over_capacity');
  assert.strictEqual((await gerant('POST', '/api/deliveries', { ...delivery, meters: [{ nozzleId: diesel.nozzle_id, meter: m.latest - 1 }] })).status, 400, 'index en arrière');
  const meter = round2(m.latest + 400);
  const ok = await gerant('POST', '/api/deliveries', { ...delivery, meters: [{ nozzleId: diesel.nozzle_id, meter }] });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.data.book_before, round2(tank.book_stock - 400));
  const stock = async () => (await gerant('GET', '/api/tanks')).data.find((t) => t.id === tank.id).book_stock;
  assert.strictEqual(await stock(), round2(tank.capacity - 300), 'stock réel : jamais au-dessus de la capacité');

  // A dip during the shift compares with the stock now, and the closing takes the 400 L off only once.
  const dip = (await gerant('POST', '/api/dips', { tankId: tank.id, measured: round2(tank.capacity - 310) })).data;
  assert.strictEqual(dip.variance, -10);
  assert.strictEqual((await closeShift(shift, { [diesel.nozzle_id]: meter - 1 })).status, 400, 'pas sous l’index de la livraison');
  assert.strictEqual((await closeShift(shift, { [diesel.nozzle_id]: meter })).status, 200);
  assert.strictEqual(await stock(), round2(tank.capacity - 310));

  // Suppliers: the admin keeps their contacts and may rename them; the debt follows the name.
  let sup = (await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.name === 'Engen Goma');
  assert.ok(sup.id);
  assert.strictEqual(sup.balance, room + 100);
  const chef = client();
  await chef('POST', '/api/auth/login', { login: 'chef', password: 'gerant123' });
  assert.strictEqual((await chef('PUT', `/api/suppliers/${sup.id}`, { phone: '0990000000' })).data.code, 'admin_only');
  assert.strictEqual((await gerant('POST', '/api/suppliers', { name: 'engen goma' })).data.code, 'duplicate');
  const renamed = await gerant('PUT', `/api/suppliers/${sup.id}`, { name: 'Engen RDC', phone: '+243 990 000 000', email: 'goma@engen.cd' });
  assert.strictEqual(renamed.status, 200);
  sup = (await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.id === sup.id);
  assert.deepStrictEqual([sup.name, sup.phone, sup.email, sup.balance], ['Engen RDC', '+243 990 000 000', 'goma@engen.cd', room + 100]);
  assert.ok((await gerant('GET', '/api/deliveries')).data.some((d) => d.supplier === 'Engen RDC'));
  assert.strictEqual((await gerant('POST', '/api/suppliers', { name: 'Petro Kivu', phone: '0810000000' })).status, 201);
  assert.ok((await gerant('GET', '/api/suppliers')).data.names.includes('Petro Kivu'));
});

test('livraison payée avec l’argent du poste : une dépense du poste ouvert', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const tank = (await gerant('GET', '/api/tanks')).data.find((t) => t.id === dieselOf(shift).tank_id);
  const body = { tankId: tank.id, litersOrdered: 5, litersReceived: 5, payment: 'shift', supplier: 'Petro Kivu', reference: 'BL-77' };
  assert.strictEqual((await gerant('POST', '/api/deliveries', body)).status, 400, 'prix d’achat obligatoire');
  assert.strictEqual((await gerant('POST', '/api/deliveries', { ...body, unitCost: 1, supplier: '' })).status, 400, 'fournisseur obligatoire');
  const d = (await gerant('POST', '/api/deliveries', { ...body, unitCost: 1 })).data;
  // A supplier's payment is not listed in Dépenses any more (followed in Cuves): read it from the shift.
  const expense = async () => (await gerant('GET', `/api/shifts/${shift.id}`)).data.expenses.find((e) => e.id === d.expense_id);
  assert.ok(d.expense_id);
  let e = await expense();
  assert.deepStrictEqual([e.category, e.amount, e.shift_id, e.beneficiary, e.reference, e.method], ['Paiement fournisseur', 5, shift.id, 'Petro Kivu', 'BL-77', 'espèces']);

  // The amount follows the delivery; another payment takes the expense off the shift, and back.
  await gerant('PUT', `/api/deliveries/${d.id}`, { payment: 'shift', amount: 6 });
  assert.strictEqual((await expense()).amount, 6);
  const cash = (await gerant('PUT', `/api/deliveries/${d.id}`, { payment: 'cash' })).data;
  assert.strictEqual(cash.expense_id, null);
  assert.strictEqual(await expense(), undefined);
  const again = (await gerant('PUT', `/api/deliveries/${d.id}`, { payment: 'shift' })).data;
  e = (await gerant('GET', `/api/shifts/${shift.id}`)).data.expenses.find((x) => x.id === again.expense_id);
  assert.deepStrictEqual([e.amount, e.shift_id], [6, shift.id]);
  // The expense cancelled from the shift: the delivery waits for its payment.
  assert.strictEqual((await gerant('DELETE', `/api/shifts/${shift.id}/expenses/${e.id}`)).status, 204);
  const left = (await gerant('GET', '/api/deliveries')).data.find((x) => x.id === d.id);
  assert.deepStrictEqual([left.payment, left.expense_id], [null, null]);
  // A delivery's own expense paid that delivery: the supplier owes nothing back.
  assert.strictEqual((await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.name === 'Petro Kivu').balance, 0);

  // A supplier paid by an expense of the shift: its debt goes down, its spelling is the record's.
  const balance = async () => (await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.name === 'Engen RDC').balance;
  const owed = await balance();
  const pay = { category: 'Paiement fournisseur', amount: 40, description: 'Acompte livraison' };
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/expenses`, { ...pay, beneficiary: 'Inconnu' })).data.code, 'supplier_unknown');
  const paid = (await gerant('POST', `/api/shifts/${shift.id}/expenses`, { ...pay, beneficiary: ' engen rdc ' })).data;
  assert.strictEqual(paid.beneficiary, 'Engen RDC');
  assert.strictEqual(await balance(), round2(owed - 40));
  const listed = (await gerant('GET', '/api/suppliers')).data.payments.find((p) => p.expense_id === paid.id);
  assert.deepStrictEqual([listed.amount, listed.method], [40, `dépense du poste n°${shift.id}`]);
  // Outside a shift too.
  await gerant('POST', '/api/expenses', { ...pay, amount: 10, beneficiary: 'Engen RDC' });
  assert.strictEqual(await balance(), round2(owed - 50));
  assert.deepStrictEqual((await gerant('GET', '/api/auth/me')).data.settings.supplierNames.includes('Engen RDC'), true);

  // Everything about a supplier's payment happens in Cuves: Dépenses neither offers nor lists it.
  assert.ok(!(await gerant('GET', '/api/auth/me')).data.settings.expenseCategories.includes('Paiement fournisseur'));
  assert.ok(!(await gerant('GET', '/api/expenses')).data.expenses.some((x) => x.category === 'Paiement fournisseur'));
  // Paid from Cuves with the open shift's money: an expense of that shift, the debt goes down.
  const viaShift = await gerant('POST', '/api/suppliers/payments', { supplier: 'engen rdc', amount: 7, method: 'poste' });
  assert.strictEqual(viaShift.status, 201, JSON.stringify(viaShift.data));
  assert.strictEqual(await balance(), round2(owed - 57));
  const shiftExpense = (await gerant('GET', `/api/shifts/${shift.id}`)).data.expenses.find((x) => `depense-${x.id}` === viaShift.data.id);
  assert.deepStrictEqual([shiftExpense.category, shiftExpense.beneficiary, shiftExpense.amount], ['Paiement fournisseur', 'Engen RDC', 7]);
  // Rapports shows it with the other payments to suppliers, apart from the expenses.
  const report = (await gerant('GET', `/api/reports/sales?from=${today()}&to=${today()}`)).data;
  assert.ok(report.supplierPayments.some((x) => x.supplier === 'Engen RDC' && x.amount === 7 && x.paid_with === `Argent du poste n°${shift.id}`));
  assert.ok(!report.expensesByCategory.some((x) => x.category === 'Paiement fournisseur'));
  const reportPdf = (await gerant('GET', `/api/reports/period.pdf?from=${today()}&to=${today()}`)).raw.toString('latin1');
  assert.ok(reportPdf.includes('(Paiements fournisseurs)'));

  // Each credit delivery says what it was paid: the oldest first.
  const deliveries = (await gerant('GET', '/api/deliveries')).data.filter((x) => x.payment === 'credit' && x.supplier === 'Engen RDC').sort((a, b) => a.id - b.id);
  const supplier = (await gerant('GET', '/api/suppliers')).data.suppliers.find((x) => x.name === 'Engen RDC');
  let toSettle = supplier.paid;
  for (const x of deliveries) {
    const take = round2(Math.max(0, Math.min(toSettle, x.amount)));
    assert.strictEqual(x.paid, take, `livraison n°${x.id}`);
    toSettle = round2(toSettle - take);
  }
  assert.ok(deliveries.some((x) => x.paid > 0), 'au moins une livraison payée en tout ou en partie');
});

test('une entrée de la caisse dans l’argent du poste compte dans ce qu’il remet', async () => {
  let shift = (await gerant('GET', '/api/shifts/current')).data;
  const cashBalance = async () => (await gerant('GET', '/api/cashbook')).data.balances.cash.balance;
  const before = await cashBalance();
  const entry = await gerant('POST', '/api/cashbook/movements', { kind: 'autre_entree', account: 'cash', amount: 50, note: 'Monnaie', toShift: true });
  assert.strictEqual(entry.status, 201);
  await gerant('POST', '/api/cashbook/movements', { kind: 'autre_sortie', account: 'cash', amount: 20, note: 'Course', toShift: true });
  await gerant('POST', '/api/cashbook/movements', { kind: 'autre_entree', account: 'cash', amount: 5, note: 'Coffre' });
  shift = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.deepStrictEqual([shift.movements.length, shift.movements_amount], [2, 30]);

  await nextSecond();
  const closing = await closeShift(shift, {});
  assert.strictEqual(closing.status, 200, JSON.stringify(closing.data));
  let closed = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  const base = round2(closed.change_received + closed.total_amount - closed.credit_amount - closed.combo_amount + closed.payments_amount - closed.expenses_amount);
  assert.strictEqual(closed.expected_amount, round2(base + 30), 'entrée + 50, sortie − 20');
  const cash = Math.max(0, round2(closed.expected_amount - closed.mobile_money));
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/count`, { cash, changeLeft: 0 })).status, 200);
  closed = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.strictEqual(closed.variance, round2(cash + closed.mobile_money - closed.expected_amount));
  // The book: the movements at their time, then the shift brings in the rest (no double count).
  assert.strictEqual(await cashBalance(), round2(before + 5 + cash + closed.expenses_amount));
  assert.strictEqual((await gerant('DELETE', `/api/cashbook/movements/${entry.data.id}`)).data.code, 'shift_closed');

  // A movement entered without the switch, put afterwards in the money of the shift open at its time.
  const coffre = (await gerant('GET', '/api/cashbook')).data.movements.find((m) => m.source === 'movement' && m.label.startsWith('Entrée : Coffre'));
  assert.deepStrictEqual([coffre.shiftable, coffre.shift_id], [true, null]);
  const linked = await gerant('POST', `/api/cashbook/movements/${coffre.id}/shift`, { link: true });
  assert.strictEqual(linked.data.shiftId, shift.id);
  closed = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.strictEqual(closed.expected_amount, round2(base + 35), 'reconcilié avec la nouvelle entrée');
  assert.strictEqual(await cashBalance(), round2(before + cash + closed.expenses_amount), 'les 5 $ sont désormais dans l’argent remis, comptés une fois');
  await gerant('POST', `/api/cashbook/movements/${coffre.id}/shift`, { link: false });
  assert.strictEqual((await gerant('GET', `/api/shifts/${shift.id}`)).data.expected_amount, round2(base + 30));

  // Mobile money withdrawn into the open shift's till: more cash to hand over.
  const open = (await gerant('GET', '/api/shifts/current')).data;
  const momoBalance = async () => (await gerant('GET', '/api/cashbook')).data.balances.momo.balance;
  const momoBefore = await momoBalance();
  await gerant('POST', '/api/cashbook/movements', { kind: 'retrait_momo', account: 'momo', amount: 15, note: 'Retrait agent', toShift: true });
  // A mobile money entry or exit goes in the shift's mobile money (and in what it must have).
  await gerant('POST', '/api/cashbook/movements', { kind: 'frais_momo', account: 'momo', amount: 1, toShift: true });
  await gerant('POST', '/api/cashbook/movements', { kind: 'autre_entree', account: 'momo', amount: 12, note: 'Client', toShift: true });
  // Someone sends 20 $ on mobile money and gets 20 $ in cash from the till: no gap.
  await gerant('POST', '/api/cashbook/movements', { kind: 'echange_momo', account: 'momo', amount: 20, note: 'Jean', toShift: true });
  const now = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  assert.deepStrictEqual([now.movements.length, now.movements_amount], [4, 6]);
  assert.strictEqual(now.momo_total, round2(open.momo_total + 11), 'frais − 1, entrée + 12');
  assert.ok(now.movements.find((m) => m.amount === 12).label.includes('mobile money'));

  // Closed and counted: the cash to hand over moves only by the withdrawal; the mobile money book
  // counts each movement once.
  await nextSecond();
  assert.strictEqual((await closeShift(now, {})).status, 200);
  const done = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  assert.strictEqual(round2(done.expected_amount - done.mobile_money), round2(done.change_received + done.total_amount - done.credit_amount - done.combo_amount + done.payments_amount - done.expenses_amount + 15 - 20 - (done.mobile_money - 11)), 'le retrait ajoute 15 $ d’espèces, l’échange en retire 20 $');
  assert.strictEqual(await momoBalance(), round2(momoBefore - 15 - 1 + 12 + 20 + (done.mobile_money - 11)));
});

test('alertes : chacun masque une alerte ou coupe un type, pour lui seul', async () => {
  const dash = (await gerant('GET', '/api/dashboard')).data;
  const first = dash.alerts[0];
  const other = dash.alerts.find((a) => a.type !== first.type);
  assert.ok(first && other, 'au moins deux types d’alertes');
  assert.ok(dash.alertsManage.types.some((t) => t.type === other.type && !t.off));

  await gerant('PUT', '/api/alerts', { off: [other.type, 'inconnu'], hidden: [{ key: first.key, text: first.text }] });
  const after = (await gerant('GET', '/api/dashboard')).data;
  assert.ok(!after.alerts.some((a) => a.key === first.key || a.type === other.type));
  assert.ok(after.alertsManage.all.find((a) => a.key === first.key).hidden);
  assert.ok(after.alertsManage.types.find((t) => t.type === other.type).off);
  assert.ok(!after.alertsManage.types.some((t) => t.type === 'inconnu'));

  const chef = client();
  await chef('POST', '/api/auth/login', { login: 'chef', password: 'gerant123' });
  assert.ok((await chef('GET', '/api/dashboard')).data.alerts.some((a) => a.key === first.key), 'un autre gérant les voit toujours');
  // A hidden alert comes back when its text changes.
  db.prepare('UPDATE alert_hidden SET text = ? WHERE key = ?').run('ancien texte', first.key);
  assert.ok((await gerant('GET', '/api/dashboard')).data.alerts.some((a) => a.key === first.key));
  await gerant('PUT', '/api/alerts', {});
  assert.strictEqual((await gerant('GET', '/api/dashboard')).data.alerts.length, dash.alerts.length);
});

test('accès client avec le mot de passe par défaut, changé par le client ; numéro de la station', async () => {
  // At the pump: a name, then the manager completes the phone and creates the access.
  const pump = (await gerant('POST', '/api/customers/quick', { name: 'Patrick Mumbere' })).data;
  await gerant('PUT', `/api/customers/${pump.id}`, { phone: '+243 970 555 666' });
  assert.strictEqual((await gerant('POST', `/api/customers/${pump.id}/login`, { login: '+243970555666', password: '12345678' })).status, 200);
  const patrick = client();
  assert.strictEqual((await patrick('POST', '/api/auth/login', { login: '+243970555666', password: '12345678' })).status, 200);
  assert.strictEqual((await patrick('GET', '/api/me/account')).data.customer.id, pump.id, 'il voit la fiche de la pompe');
  assert.strictEqual((await patrick('POST', '/api/auth/password', { current: '12345678', password: 'patrick-2026' })).status, 200);
  assert.strictEqual((await client()('POST', '/api/auth/login', { login: '+243970555666', password: 'patrick-2026' })).status, 200);

  // The station's number at the bottom of the client space: set by the admin.
  const chef = client();
  await chef('POST', '/api/auth/login', { login: 'chef', password: 'gerant123' });
  assert.strictEqual((await patrick('GET', '/api/auth/me')).data.settings.stationPhone, '+243974105000');
  assert.strictEqual((await chef('PUT', '/api/settings', { stationPhone: '+243990000000' })).data.code, 'admin_only');
  assert.strictEqual((await gerant('PUT', '/api/settings', { stationPhone: '+243 990 000 000' })).status, 200);
  assert.strictEqual((await patrick('GET', '/api/auth/me')).data.settings.stationPhone, '+243 990 000 000');
  await gerant('PUT', '/api/settings', { stationPhone: '+243974105000' });
});

test('mails : adresse confirmée, mot de passe oublié, reçus, rapports, alertes, relevés', async () => {
  const { mailer, mailJobs } = locals;
  const outbox = mailer.mail.outbox;
  const last = (pred) => [...outbox].reverse().find(pred);
  const linkIn = (m, re) => m?.text.match(re)?.[1];
  const tick = (now) => mailJobs.tick({ settle: 0, ...(now ? { now } : {}) });
  tick(); // first tick: nothing from before is sent
  const before = outbox.length;

  // The admin adds their address: not used until confirmed by the link.
  const mine = await gerant('PUT', '/api/me/mail', { email: 'Gerant@Example.com' });
  assert.strictEqual(mine.data.email, 'gerant@example.com');
  assert.strictEqual(mine.data.verified, false);
  assert.strictEqual(mine.data.confirmationSent, true);
  assert.ok(mine.data.kinds.some((k) => k.kind === 'sauvegarde'), 'la sauvegarde, pour l’administrateur');
  assert.strictEqual((await gerant('PUT', '/api/me/mail', { email: 'pas-une-adresse' })).status, 400);
  const confirm = last((m) => m.kind === 'confirmation' && m.to === 'gerant@example.com');
  const verify = linkIn(confirm, /(\/api\/mail\/verify\?t=[\w-]+)/);
  const opened = await fetch(baseUrl + verify, { redirect: 'manual' });
  assert.strictEqual(opened.status, 303);
  assert.strictEqual(opened.headers.get('location'), '/?mail=confirme');
  assert.strictEqual((await gerant('GET', '/api/me/mail')).data.verified, true);
  assert.strictEqual((await fetch(baseUrl + verify, { redirect: 'manual' })).headers.get('location'), '/?mail=lien-expire', 'le lien ne sert qu’une fois');

  // Forgotten password: same answer for an unknown login, the link only to a confirmed address.
  const sent = outbox.length;
  assert.strictEqual((await client()('POST', '/api/auth/forgot', { login: 'personne' })).status, 200);
  assert.strictEqual(outbox.length, sent, 'aucun mail pour un compte inconnu');
  assert.strictEqual((await client()('POST', '/api/auth/forgot', { login: 'GERANT@example.com' })).status, 200);
  const reset = linkIn(last((m) => m.kind === 'mot_de_passe'), /#\/mot-de-passe\/([\w-]+)/);
  assert.ok(reset, 'lien de réinitialisation');
  assert.strictEqual((await client()('GET', `/api/auth/reset/${reset}`)).data.valid, true);
  assert.strictEqual((await gerant('POST', '/api/auth/reset', { token: reset, password: 'court' })).status, 400);
  assert.strictEqual((await gerant('POST', '/api/auth/reset', { token: reset, password: 'nouveau-mdp-2026' })).status, 200);
  assert.strictEqual((await gerant('GET', '/api/auth/me')).status, 200, 'connecté par le lien');
  assert.strictEqual((await gerant('POST', '/api/auth/reset', { token: reset, password: 'encore-un-autre' })).data.code, 'expired');
  assert.strictEqual((await client()('POST', '/api/auth/login', { login: 'gerant', password: 'motdepasse1' })).status, 401);
  assert.ok(last((m) => m.kind === 'securite' && m.subject === 'Votre mot de passe a été modifié'));
  // A new device for this account: « Nouvelle connexion ».
  assert.strictEqual((await client()('POST', '/api/auth/login', { login: 'gerant', password: 'nouveau-mdp-2026' })).status, 200);
  assert.ok(last((m) => m.kind === 'connexion' && m.to === 'gerant@example.com'));

  // A team member's address entered by the admin gets its own confirmation link.
  const member = await gerant('POST', '/api/users', { name: 'Comptable', login: 'compta', role: 'owner', password: 'compta-2026', email: 'compta@example.com' });
  assert.strictEqual(member.data.email, 'compta@example.com');
  assert.ok(last((m) => m.kind === 'confirmation' && m.to === 'compta@example.com'));

  // A customer's receipt, with a link to stop that kind of mail.
  await gerant('PUT', `/api/customers/${ctx.person.id}`, { email: 'marie@example.com' });
  await gerant('POST', `/api/customers/${ctx.person.id}/payments`, { amount: 1, method: 'mobile money' });
  tick();
  const receipt = last((m) => m.kind === 'recu');
  assert.strictEqual(receipt.to, 'marie@example.com');
  assert.match(receipt.text, /Montant reçu : 1,00/);
  const stop = linkIn(receipt, /Ne plus recevoir ces mails : \S+(\/api\/mail\/stop\S+)/);
  assert.strictEqual((await fetch(baseUrl + stop.replace(/s=[\w-]+/, 's=faux'), { redirect: 'manual' })).headers.get('location'), '/?mail=lien-expire');
  assert.strictEqual((await fetch(baseUrl + stop, { redirect: 'manual' })).headers.get('location'), '/?mail=arret');
  await gerant('POST', `/api/customers/${ctx.person.id}/payments`, { amount: 1, method: 'espèces' });
  const receipts = outbox.filter((m) => m.kind === 'recu').length;
  tick();
  assert.strictEqual(outbox.filter((m) => m.kind === 'recu').length, receipts, 'plus de reçu après « ne plus recevoir »');

  // « Créer un accès » on a customer with an address: the access goes by mail too.
  const kivu = (await gerant('POST', '/api/customers', { type: 'account', name: 'Kivu Logistique', email: 'kivu@example.com', phone: '0970111222' })).data;
  assert.strictEqual((await gerant('POST', `/api/customers/${kivu.id}/login`, { login: '0970111222', password: '12345678' })).data.mailed, true);
  assert.match(last((m) => m.kind === 'acces').text, /Mot de passe : 12345678/);

  // A new alert reaches the team once.
  const tank = ctx.tanks[0];
  db.prepare('UPDATE tanks SET low_level = 1e9 WHERE id = ?').run(tank.id);
  tick();
  assert.ok(last((m) => m.kind === 'alertes' && m.to === 'gerant@example.com' && /stock bas/.test(m.text)));
  const alertMails = outbox.filter((m) => m.kind === 'alertes').length;
  tick();
  assert.strictEqual(outbox.filter((m) => m.kind === 'alertes').length, alertMails, 'une fois seulement');
  db.prepare('UPDATE tanks SET low_level = ? WHERE id = ?').run(tank.low_level, tank.id);

  // The shift report, once the money is counted, with its PDF.
  const open = (await gerant('GET', '/api/dashboard')).data.openShifts[0];
  const shift = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  assert.strictEqual((await closeShift(shift, {}, { cash: 0 })).status, 200);
  tick();
  const report = last((m) => m.kind === 'rapport_poste');
  assert.strictEqual(report.subject.startsWith(`Poste n°${shift.id}`), true);
  assert.deepStrictEqual(report.attachments, [`rapport-poste-${shift.id}.pdf`]);

  // Switched off in « Mes mails »: no more of that kind.
  await gerant('PUT', '/api/me/mail', { kinds: { rapport_poste: false } });
  assert.strictEqual((await gerant('GET', '/api/me/mail')).data.kinds.find((k) => k.kind === 'rapport_poste').on, false);
  await gerant('PUT', '/api/me/mail', { kinds: { rapport_poste: true } });

  // On the 1st (8 a.m. in Goma): last month's report to the team, statements to the customers.
  const [y, m] = today().split('-').map(Number);
  const first = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 6, 0));
  tick(first);
  assert.ok(last((x) => x.kind === 'rapport_mois' && x.attachments[0]?.startsWith('rapport-')), 'rapport du mois');
  const statement = last((x) => x.kind === 'releve' && x.to === 'marie@example.com');
  assert.ok(statement?.attachments[0]?.startsWith('releve-marie-'), 'relevé de Marie en PDF');
  const monthly = outbox.length;
  tick(first);
  assert.strictEqual(outbox.length, monthly, 'une seule fois par mois');
  // Sunday evening: the backup for the admin.
  const sunday = new Date(Date.UTC(2026, 9, 11, 20, 30));
  tick(sunday);
  assert.match(last((x) => x.kind === 'sauvegarde').attachments[0], /^station-2026-10-11\.db\.gz$/);

  // A subscriber who owes last month: a reminder before their payment day.
  await gerant('PUT', `/api/customers/${ctx.fleet.id}`, { email: 'kivu-transports@example.com' });
  const owed = db
    .prepare(
      `INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, created_at)
       SELECT shift_id, ?, nozzle_id, product_id, 'credit', 5000, 1, 5000, datetime('now', 'start of month', '-3 days') FROM sales LIMIT 1`,
    )
    .run(ctx.fleet.id).lastInsertRowid;
  db.prepare('UPDATE customers SET payment_day = ? WHERE id = ?').run(new Date().getDate(), ctx.fleet.id);
  db.exec("DELETE FROM mail_jobs WHERE job LIKE 'rappels:%'"); // the day's run may already have passed
  tick(new Date(`${today()}T07:00:00Z`));
  assert.match(last((x) => x.kind === 'rappel' && x.to === 'kivu-transports@example.com').text, /Montant à payer : /);
  db.prepare('DELETE FROM sales WHERE id = ?').run(owed);
  db.prepare("UPDATE mail_cursors SET last_id = (SELECT MAX(id) FROM sales) WHERE name = 'sales'").run();

  // Réglages → Mails: not configured here, every mail is noted.
  const status = (await gerant('GET', '/api/mail/status')).data;
  assert.strictEqual(status.configured, false);
  assert.ok(status.log.length > 5 && status.log.every((l) => l.status === 'skipped'));
  assert.ok(outbox.length > before);
  assert.strictEqual((await gerant('POST', '/api/mail/test')).status, 404, 'plus de mail d’essai');

  // Near the sending limit: an alert on the dashboard.
  assert.strictEqual(status.usage.day.limit, 100);
  const insert = db.prepare("INSERT INTO mail_log (kind, to_addr, subject, status) VALUES ('rapport', 'x@example.com', 'x', 'sent')");
  for (let i = status.usage.day.count; i < 85; i++) insert.run();
  const alert = (await gerant('GET', '/api/dashboard')).data.alerts.find((a) => a.type === 'mails_limite');
  assert.deepStrictEqual([alert.level, alert.text], ['warning', 'Mails : 85 envoyés aujourd’hui sur 100 permis']);
  db.prepare("DELETE FROM mail_log WHERE subject = 'x'").run();
});

test('crédit payé pendant son propre poste : une vente payée, ni crédit ni règlement', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const nozzle = dieselOf(shift);
  const totals = async () => {
    const s = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
    return { credits: s.credit_amount, payments: round2(s.payments.reduce((t, p) => t + p.amount, 0)), momo: db.prepare("SELECT COALESCE(SUM(amount), 0) AS v FROM momo_sales WHERE shift_id = ?").get(shift.id).v };
  };
  const start = await totals();

  // Paid whole, in cash: the credit is a paid sale, no payment written.
  const a = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Mutombo Paye' })).data;
  const credit = (await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: a.id, nozzleId: nozzle.nozzle_id, amount: 50 })).data;
  const body = { customerId: a.id, amount: 50, method: 'espèces', clientRef: 'regl-meme-poste-1' };
  const paid = await gerant('POST', `/api/shifts/${shift.id}/payments`, body);
  assert.deepStrictEqual([paid.status, paid.data.id, paid.data.settled, paid.data.balance], [201, null, 50, 0]);
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/payments`, body)).data.balance, 0, 'renvoyé : rien de plus');
  assert.strictEqual(db.prepare('SELECT kind FROM sales WHERE id = ?').get(credit.id).kind, 'paid');
  assert.deepStrictEqual(await totals(), start);

  // Paid in part by mobile money, then more than what is left: split litres, a mobile money entry, the surplus is an advance.
  const b = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Bahati Partiel' })).data;
  const big = (await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: b.id, nozzleId: nozzle.nozzle_id, amount: 40 })).data;
  const part = (await gerant('POST', `/api/shifts/${shift.id}/payments`, { customerId: b.id, amount: 10, method: 'mobile money' })).data;
  assert.deepStrictEqual([part.id, part.settled, part.balance], [null, 10, 30]);
  const left = db.prepare('SELECT kind, amount, liters FROM sales WHERE id = ?').get(big.id);
  const split = db.prepare("SELECT liters FROM sales WHERE customer_id = ? AND kind = 'paid'").get(b.id);
  assert.deepStrictEqual([left.kind, left.amount], ['credit', 30]);
  assert.ok(Math.abs(left.liters + split.liters - big.liters) < 0.001, 'litres répartis');
  let now = await totals();
  assert.deepStrictEqual([now.credits, now.payments, now.momo], [round2(start.credits + 30), start.payments, round2(start.momo + 10)]);
  const more = (await gerant('POST', `/api/shifts/${shift.id}/payments`, { customerId: b.id, amount: 35, method: 'espèces' })).data;
  assert.deepStrictEqual([more.settled, more.balance, typeof more.id], [30, -5, 'number']);
  now = await totals();
  assert.deepStrictEqual([now.credits, now.payments], [start.credits, round2(start.payments + 5)]);
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((x) => x.action === 'credit_paid_in_shift'));

  // A relief made before the customer paid keeps its figures (2026-12-22: −14,50 $ appeared on a morning relief
  // once a credit taken before it was paid in the afternoon), the credit paid whole or in part.
  const { periodReport } = require('../src/checkpoints');
  const open = db.prepare('SELECT * FROM shifts WHERE id = ?').get(shift.id);
  const relief = { kind: 'releve', at: db.prepare("SELECT datetime('now', '-1 hour') AS t").get().t, meters: new Map(), cash: 0 };
  const reliefCredits = () => periodReport(db, open, [], relief).credits;
  const c = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Idi Matin' })).data;
  const early = (await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: c.id, nozzleId: nozzle.nozzle_id, amount: 21.75 })).data;
  const d = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Idi Entier' })).data;
  const whole = (await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: d.id, nozzleId: nozzle.nozzle_id, amount: 8 })).data;
  db.prepare("UPDATE sales SET created_at = datetime('now', '-2 hours') WHERE id IN (?, ?)").run(early.id, whole.id);
  const before = reliefCredits();
  await gerant('POST', `/api/shifts/${shift.id}/payments`, { customerId: c.id, amount: 14.5, method: 'espèces' });
  await gerant('POST', `/api/shifts/${shift.id}/payments`, { customerId: d.id, amount: 8, method: 'espèces' });
  assert.strictEqual(db.prepare('SELECT amount FROM sales WHERE id = ?').get(early.id).amount, 7.25);
  assert.strictEqual(reliefCredits(), before, 'le relais ne bouge pas');
  // Seen now, both are paid: no credit any more.
  const now2 = periodReport(db, open, [], { kind: 'releve', at: db.prepare("SELECT datetime('now', '+1 minute') AS t").get().t, meters: new Map(), cash: 0 });
  assert.ok(!now2.operations.some((o) => o.type === 'Crédit' && ['Idi Matin', 'Idi Entier'].includes(o.label) && o.amount !== 7.25));
});

test('photo d’un compteur : l’index lu revient au formulaire, rien n’est enregistré', async () => {
  const reader = require('../src/meterReader');
  const photo = 'A'.repeat(400);
  delete process.env.ANTHROPIC_API_KEY;
  assert.strictEqual((await pompiste('GET', '/api/auth/me')).data.settings.ai, false);
  const off = await gerant('POST', '/api/meters/read', { image: photo });
  assert.strictEqual(off.data?.code, 'no_reader', JSON.stringify([off.status, off.data]));

  const { readMeter } = reader;
  const seen = [];
  process.env.ANTHROPIC_API_KEY = 'cle-de-test';
  reader.readMeter = async (args) => (seen.push(args), args.last === 0 ? null : { index: 123456.7, suspect: false });
  try {
    assert.strictEqual((await gerant('GET', '/api/auth/me')).data.settings.ai, true);
    const read = await gerant('POST', '/api/meters/read', { image: photo, product: 'Gasoil', last: 123400 });
    assert.deepStrictEqual([read.status, read.data.index], [200, 123456.7]);
    assert.deepStrictEqual([seen[0].product, seen[0].last, seen[0].image.source.media_type], ['Gasoil', 123400, 'image/jpeg']);
    assert.strictEqual((await gerant('POST', '/api/meters/read', { image: photo, last: 0 })).data.code, 'unreadable');
    assert.strictEqual((await gerant('POST', '/api/meters/read', { image: 'pas une photo' })).status, 400);
    // A real photo is bigger than a form: up to a few megabytes.
    assert.strictEqual((await gerant('POST', '/api/meters/read', { image: 'A'.repeat(1_500_000), last: 1 })).status, 200);
    assert.strictEqual((await client()('POST', '/api/meters/read', { image: photo })).status, 401);
    // A misplaced decimal point is put back from the last index; a reading that fits nowhere is flagged.
    const { checkAgainst } = reader;
    assert.deepStrictEqual(checkAgainst(1234567, 123400), { index: 123456.7, suspect: false });
    assert.deepStrictEqual(checkAgainst(123456.7, 123400), { index: 123456.7, suspect: false });
    assert.deepStrictEqual(checkAgainst(99999, 123400), { index: 99999, suspect: true });
    assert.deepStrictEqual(checkAgainst(500, null), { index: 500, suspect: false });
  } finally {
    reader.readMeter = readMeter;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('photos lues par Claude : plaque → client, page du cahier → anciennes dettes vérifiées', async () => {
  const claude = require('../src/claude');
  const photo = 'A'.repeat(400);
  const { ask } = claude;
  const asked = [];
  process.env.ANTHROPIC_API_KEY = 'cle-de-test';
  try {
    // Plate: read, then the customer whose main plate it is (spaces and dashes do not count).
    const owner = (await gerant('POST', '/api/customers', { type: 'account', name: 'Transco Kivu', plate: '1234 AB 19' })).data;
    claude.ask = async (args) => (asked.push(args), { readable: true, plate: '1234-ab19' });
    const plate = await pompiste('POST', '/api/customers/plate/read', { image: photo });
    assert.deepStrictEqual([plate.status, plate.data.plate, plate.data.customerId], [200, '1234AB19', owner.id]);
    claude.ask = async () => ({ readable: true, plate: '9999ZZ19' });
    assert.strictEqual((await pompiste('POST', '/api/customers/plate/read', { image: photo })).data.customerId, null);
    claude.ask = async () => ({ readable: false, plate: null });
    assert.strictEqual((await pompiste('POST', '/api/customers/plate/read', { image: photo })).data.code, 'unreadable');
    claude.ask = async () => {
      throw new Error('API 529');
    };
    assert.strictEqual((await pompiste('POST', '/api/customers/plate/read', { image: photo })).data.code, 'reader_failed');

    // Notebook page: rows matched to the customers already known, the manager checks, then imports.
    claude.ask = async (args) => (
      asked.push(args),
      {
        readable: true,
        rows: [
          { name: 'Transco', amount: 120, currency: 'USD', note: '2 pleins', customer: 'Transco Kivu' },
          { name: 'Maman Furaha', amount: 35.5, currency: 'USD', note: null, customer: null },
          { name: 'Kasereka', amount: 50000, currency: 'CDF', note: null, customer: null },
        ],
      }
    );
    assert.strictEqual((await pompiste('POST', '/api/customers/notebook/read', { image: photo })).status, 403);
    const page = (await gerant('POST', '/api/customers/notebook/read', { image: photo })).data;
    assert.ok(asked.at(-1).content[1].text.includes('Transco Kivu'), 'les clients connus sont donnés à Claude');
    assert.deepStrictEqual(
      page.rows.map((r) => [r.name, r.amount, r.currency, r.customerId]),
      [
        ['Transco', 120, 'USD', owner.id],
        ['Maman Furaha', 35.5, 'USD', null],
        ['Kasereka', 50000, 'CDF', null],
      ],
    );
    const done = await gerant('POST', '/api/customers/notebook/import', {
      rows: [
        { name: 'Transco Kivu', amount: 120, note: '2 pleins' },
        { name: 'Maman Furaha', amount: 35.5 },
      ],
    });
    assert.deepStrictEqual([done.status, done.data.count, done.data.created, done.data.total], [201, 2, 1, 155.5]);
    assert.strictEqual((await customer(owner.id)).balance, 120);
    const furaha = (await gerant('GET', '/api/customers')).data.find((c) => c.name === 'Maman Furaha');
    assert.deepStrictEqual([furaha.balance, furaha.needs_review], [35.5, 1]);
    assert.ok((await gerant('GET', '/api/audit?category=clients')).data.some((a) => a.action === 'notebook_import'));

    // The week's report: Claude's observations first, from this week, the one before and the alerts.
    const { mailer, mailJobs } = locals;
    claude.ask = async (args) => (asked.push(args), { points: [{ text: 'Ventes de gasoil en hausse de 12 %.', level: 'good' }, { text: 'Écart répété chez Paul.', level: 'bad' }] });
    // Past Mondays: an earlier tick, at the real time, already sent today's report (once a day).
    mailJobs.tick({ settle: 0, now: new Date(Date.UTC(2026, 9, 5, 6, 0)) });
    await new Promise((r) => setTimeout(r, 50));
    const weekly = [...mailer.mail.outbox].reverse().find((x) => x.kind === 'rapport_semaine');
    assert.ok(weekly.text.includes('Écart répété chez Paul.'), 'constats en tête du rapport');
    const question = asked.at(-1).content[0].text;
    assert.ok(question.includes('2026-09-28') && question.includes('2026-09-21'), 'la semaine et la précédente');
    // Claude failing: the report goes anyway, without observations.
    claude.ask = async () => {
      throw new Error('API 529');
    };
    mailJobs.tick({ settle: 0, now: new Date(Date.UTC(2026, 9, 12, 6, 0)) });
    await new Promise((r) => setTimeout(r, 50));
    const plain = [...mailer.mail.outbox].reverse().find((x) => x.kind === 'rapport_semaine');
    assert.ok(plain.subject.includes('05/10/2026') && !plain.text.includes('Écart répété'));
  } finally {
    claude.ask = ask;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('rapport financier : sur la période choisie, conseils de Claude, PDF, mail du lundi', async () => {
  const claude = require('../src/claude');
  const { ask } = claude;
  const asked = [];
  const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  const ADVICE = {
    summary: 'Période correcte : ventes stables, marge en baisse.',
    advice: [
      { title: 'Saisir les prix d’achat', area: 'finance', priority: 'basse', text: 'La marge ne se calcule pas sans eux.' },
      { title: 'Jauger la cuve de gasoil', area: 'technique', priority: 'haute', text: 'Aucun jaugeage sur la période.' },
      { title: 'Relancer les crédits anciens', area: 'finance', priority: 'moyenne', text: 'Des crédits ont plus de 30 jours.' },
      { title: ' ', area: 'finance', priority: 'haute', text: 'vide' },
    ],
  };
  // Without the key: not offered.
  assert.strictEqual((await gerant('POST', '/api/finance-reports', {})).data.code, 'no_ai');
  process.env.ANTHROPIC_API_KEY = 'cle-de-test';
  try {
    claude.ask = async (args) => (asked.push(args), ADVICE);
    const list = (await gerant('GET', '/api/finance-reports')).data;
    assert.strictEqual(list.ai, true);
    const { lastWeek } = list;
    assert.strictEqual(new Date(`${lastWeek.from}T12:00:00Z`).getUTCDay(), 1, 'un lundi');
    assert.ok(lastWeek.to === addDays(lastWeek.from, 6) && lastWeek.to < today() && addDays(lastWeek.to, 7) >= today(), 'la dernière semaine finie');

    // Without a period: the last week over.
    const week = await gerant('POST', '/api/finance-reports', {});
    assert.strictEqual(week.status, 201);
    assert.deepStrictEqual([week.data.date_from, week.data.date_to], [lastWeek.from, lastWeek.to]);
    assert.deepStrictEqual(week.data.advice.map((a) => a.priority), ['haute', 'moyenne', 'basse'], 'le plus urgent d’abord, sans conseil vide');
    const f = week.data.figures;
    assert.ok(['period', 'previous', 'trend', 'position', 'stock', 'prices', 'alerts'].every((k) => k in f));
    assert.deepStrictEqual([f.period.days, f.previous.from, f.previous.to], [7, addDays(lastWeek.from, -7), addDays(lastWeek.from, -1)]);
    assert.strictEqual(f.trend.length, 6);
    assert.deepStrictEqual([f.trend[0].from, f.trend.at(-1).from], [addDays(lastWeek.from, -42), addDays(lastWeek.from, -7)], 'de la plus ancienne à la plus récente');
    assert.ok(f.stock.length && f.prices.length && Array.isArray(f.period.byDay));
    const call = asked.at(-1);
    assert.ok(call.content[0].text.includes('conseiller technique et financier') && call.content[0].text.includes(`période du ${lastWeek.from} au ${lastWeek.to} (7 jours)`));
    assert.deepStrictEqual(call.schema.required, ['summary', 'advice']);

    // A period chosen: up to today (still under way), compared with the one before, as long.
    // The till counted 5 $ short of the book: a gap of the period.
    const book = (await gerant('POST', '/api/cashbook/counts', { account: 'cash', counted: 0 })).data.balances.cash.balance;
    const counted = (await gerant('POST', '/api/cashbook/counts', { account: 'cash', counted: round2(book - 5) })).data.balances.cash.lastCount;
    assert.strictEqual(counted.diff, -5);
    const mine = await gerant('POST', '/api/finance-reports', { from: addDays(today(), -9), to: today() });
    assert.strictEqual(mine.status, 201);
    assert.deepStrictEqual([mine.data.figures.period.days, mine.data.figures.period.partial, mine.data.figures.previous.from], [10, true, addDays(today(), -19)]);
    assert.ok(mine.data.figures.period.amount > 0, 'les ventes de ces jours-ci');

    // The profit there should be, every gap measured against it, every money movement.
    const fig = mine.data.figures;
    const pc = fig.profit;
    assert.deepStrictEqual(pc.gaps.map((g) => g.key), ['caisse', 'cuves', 'livraisons', 'comptages']);
    assert.strictEqual(pc.gaps[0].amount, fig.period.variance, 'les écarts des clôtures');
    assert.strictEqual(pc.gaps[3].amount, -5, 'la caisse comptée contre le livre');
    assert.ok(pc.gaps.every((g) => !('lines' in g)), 'le détail ne part pas à Claude');
    // A fuel without purchase price: the profit there should be cannot be known, nor the real one.
    assert.deepStrictEqual([pc.costOfSales, pc.expected, pc.real], [null, null, null]);
    assert.strictEqual(pc.gapTotal, round2(pc.gaps.reduce((a, g) => a + g.amount, 0)));
    assert.ok(pc.uncounted.length, 'un poste dont l’argent n’est pas compté');
    // With every purchase price: the profit there should be, and what is left after the gaps.
    const unpriced = db.prepare('SELECT id FROM deliveries WHERE unit_cost IS NULL').all().map((d) => d.id);
    db.prepare(`UPDATE deliveries SET unit_cost = 1.1 WHERE id IN (${unpriced.join(',')})`).run();
    const essence = db.prepare("SELECT t.id FROM tanks t JOIN products p ON p.id = t.product_id WHERE p.name = 'Essence'").get().id;
    const bought = db.prepare("INSERT INTO deliveries (tank_id, liters_ordered, liters_received, unit_cost, book_before, payment) VALUES (?, 1, 1, 1.3, 0, 'prepaid')").run(essence).lastInsertRowid;
    try {
      const priced = (await gerant('POST', '/api/finance-reports', { from: addDays(today(), -9), to: today() })).data.figures;
      const p = priced.profit;
      assert.ok(p.costOfSales > 0);
      assert.strictEqual(p.grossMargin, round2(p.sales - p.costOfSales));
      assert.strictEqual(p.expected, round2(p.grossMargin - p.expenses));
      assert.strictEqual(p.expected, priced.period.net, 'le résultat net du rapport');
      assert.strictEqual(p.real, round2(p.expected + p.gapTotal));
      assert.ok(p.real < p.expected, 'les manques retirés');
    } finally {
      db.prepare(`UPDATE deliveries SET unit_cost = NULL WHERE id IN (${unpriced.join(',')})`).run();
      db.prepare('DELETE FROM deliveries WHERE id = ?').run(bought);
    }
    assert.deepStrictEqual(fig.money.accounts.map((a) => a.account), ['Espèces', 'Mobile money']);
    for (const a of fig.money.accounts) assert.strictEqual(round2(a.opening + a.in - a.out), a.closing);
    assert.deepStrictEqual([fig.money.payments, fig.money.expenses, fig.money.credit], [fig.period.payments, fig.period.expenses, fig.period.credit]);
    assert.ok(!('ledger' in mine.data), 'la liste de chaque ligne reste pour le PDF');
    const ledger = JSON.parse(db.prepare('SELECT ledger FROM finance_reports WHERE id = ?').get(mine.data.id).ledger);
    assert.ok(['salesByDay', 'shifts', 'sales', 'payments', 'expenses', 'deliveries', 'supplierPayments', 'cashbook', 'gaps'].every((k) => k in ledger));
    assert.ok(ledger.sales.length && ledger.payments.length && ledger.cashbook[0].movements.length, 'chaque ligne');
    assert.strictEqual(round2(ledger.expenses.reduce((a, e) => a + e.amount, 0)), fig.period.expenses);
    assert.strictEqual(round2(ledger.payments.reduce((a, e) => a + e.amount, 0)), fig.period.payments);
    assert.deepStrictEqual(ledger.gaps.comptages.map((c) => c.amount), [-5]);
    assert.ok(call.content[0].text.includes('Vérifie le bénéfice'));
    assert.ok(!asked.at(-1).content[0].text.includes('"ledger"') && !asked.at(-1).content[0].text.includes('"lines"'));
    const minePdf = (await gerant('GET', `/api/finance-reports/${mine.data.id}/report.pdf`)).raw.toString('latin1');
    for (const text of ['(V\\351rification du b\\351n\\351fice)', '(B\\351n\\351fice attendu)', '(B\\351n\\351fice r\\351el)', '(Mouvements d\\222argent)', '(D\\351penses : chaque ligne)', '(Livre de caisse : esp\\350ces)', '(Comptages de la caisse)']) {
      assert.ok(minePdf.includes(text), text);
    }
    // Whole months: the month before; beyond a month, the rhythm by month.
    const months = await gerant('POST', '/api/finance-reports', { from: '2026-07-01', to: '2026-09-30' });
    assert.deepStrictEqual([months.data.figures.previous.from, months.data.figures.previous.to], ['2026-04-01', '2026-06-30']);
    assert.ok('byMonth' in months.data.figures.period && !('byDay' in months.data.figures.period));
    const quiet = months.data.figures.profit;
    assert.deepStrictEqual([quiet.expected, quiet.gapTotal, quiet.real], [quiet.grossMargin - quiet.expenses, 0, quiet.grossMargin - quiet.expenses]);
    // Written again: the same report, rewritten.
    const again = await gerant('POST', '/api/finance-reports', { from: '2026-07-01', to: '2026-09-30' });
    assert.strictEqual(again.data.id, months.data.id);

    // The list, a report and its PDF, read by the owner too, who cannot write one.
    const reports = (await gerant('GET', '/api/finance-reports')).data.reports;
    assert.strictEqual(reports.length, 3);
    assert.strictEqual(reports[0].id, mine.data.id, 'la plus récente d’abord');
    const pdf = await gerant('GET', `/api/finance-reports/${week.data.id}/report.pdf`);
    assert.strictEqual(pdf.type, 'application/pdf');
    assert.strictEqual(pdf.raw.subarray(0, 5).toString(), '%PDF-');
    assert.strictEqual((await gerant('GET', '/api/finance-reports/999')).status, 404);
    const awa = client();
    await awa('POST', '/api/auth/login', { login: 'awa', password: 'actionnaire2' });
    assert.strictEqual((await awa('GET', `/api/finance-reports/${week.data.id}`)).data.summary, ADVICE.summary);
    assert.strictEqual((await awa('POST', '/api/finance-reports', {})).status, 403);

    // Refused: a period ending after today, upside down, or longer than a year. Claude giving nothing: nothing kept.
    assert.strictEqual((await gerant('POST', '/api/finance-reports', { from: today(), to: addDays(today(), 1) })).status, 400);
    assert.strictEqual((await gerant('POST', '/api/finance-reports', { from: '2026-09-30', to: '2026-09-01' })).status, 400);
    assert.strictEqual((await gerant('POST', '/api/finance-reports', { from: '2025-01-01', to: '2026-06-30' })).status, 400);
    claude.ask = async () => null;
    assert.strictEqual((await gerant('POST', '/api/finance-reports', { from: '2026-06-01', to: '2026-06-30' })).data.code, 'finance_failed');
    assert.strictEqual((await gerant('GET', '/api/finance-reports')).data.reports.length, 3);

    // Monday from 9:00 in Goma: the week before, written then mailed with its PDF, once.
    claude.ask = async () => ADVICE;
    const { mailer, mailJobs } = locals;
    const monday = addDays(lastWeek.from, 21);
    mailJobs.tick({ settle: 0, now: new Date(`${monday}T07:30:00Z`) });
    await new Promise((r) => setTimeout(r, 100));
    const from = addDays(monday, -7);
    const sent = [...mailer.mail.outbox].reverse().find((x) => x.kind === 'rapport_financier');
    assert.ok(sent, 'mail du rapport financier');
    assert.ok(sent.subject.startsWith(`Rapport financier de la semaine du ${new Date(`${from}T12:00:00Z`).toLocaleDateString('fr-FR')}`));
    assert.ok(sent.text.includes('Jauger la cuve de gasoil : Aucun jaugeage sur la période.'));
    assert.deepStrictEqual(sent.attachments, [`rapport-financier-${from}_${addDays(monday, -1)}.pdf`]);
    const kept = (await gerant('GET', '/api/finance-reports')).data.reports.find((x) => x.date_from === from);
    assert.ok(kept && kept.date_to === addDays(monday, -1));
    assert.ok(sent.text.includes(`#/rapports/financier/${kept.id}`));
    const count = () => mailer.mail.outbox.filter((x) => x.kind === 'rapport_financier').length;
    const before = count();
    mailJobs.tick({ settle: 0, now: new Date(`${monday}T08:30:00Z`) });
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(count(), before);
  } finally {
    claude.ask = ask;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('photo d’un compteur gardée une semaine avec la relève ; transport ajouté à chaque poste', async () => {
  const reader = require('../src/meterReader');
  const { readMeter } = reader;
  process.env.ANTHROPIC_API_KEY = 'cle-de-test';
  let shift = (await gerant('GET', '/api/shifts/current')).data;
  const meters = (await gerant('GET', '/api/stock/meters')).data;
  const latest = (id) => meters.find((m) => m.nozzleId === id).latest;
  try {
    reader.readMeter = async ({ last }) => ({ index: last + 10, suspect: false });
    const nozzle = shift.readings[0].nozzle_id;
    const read = await gerant('POST', '/api/meters/read', { image: 'A'.repeat(400), last: latest(nozzle), nozzleId: nozzle });
    assert.ok(read.data.photoId, 'photo gardée');
    const photo = await gerant('GET', `/api/meter-photos/${read.data.photoId}`);
    assert.deepStrictEqual([photo.status, photo.type], [200, 'image/jpeg']);
    // Sent with the relief: the report shows it beside that meter's index.
    const relief = await gerant('POST', `/api/shifts/${shift.id}/checkpoints`, {
      kind: 'releve',
      cash: 0,
      readings: shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.nozzle_id === nozzle ? read.data.index : latest(r.nozzle_id), photoId: r.nozzle_id === nozzle ? read.data.photoId : undefined })),
    });
    assert.strictEqual(relief.status, 201, JSON.stringify(relief.data));
    const shown = relief.data.report.nozzles.find((n) => n.nozzle_id === nozzle);
    assert.deepStrictEqual([shown.photo_id, shown.photo_read], [read.data.photoId, read.data.index]);
    // Unreadable: the photo is kept all the same, for the index typed beside it.
    reader.readMeter = async () => null;
    const blurred = await gerant('POST', '/api/meters/read', { image: 'A'.repeat(400), last: read.data.index, nozzleId: nozzle });
    assert.strictEqual(blurred.status, 422);
    assert.strictEqual(blurred.data.code, 'unreadable');
    assert.ok(blurred.data.photoId, 'photo gardée');
    assert.strictEqual(db.prepare('SELECT read_index FROM meter_photos WHERE id = ?').get(blurred.data.photoId).read_index, null);
    // An attendant's relief needs a photo of every meter.
    await pompiste('POST', `/api/shifts/${shift.id}/join`, {});
    const typed = shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.nozzle_id === nozzle ? read.data.index : latest(r.nozzle_id) }));
    const noPhoto = await pompiste('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'releve', cash: 0, readings: typed });
    assert.deepStrictEqual([noPhoto.status, noPhoto.data.code], [422, 'photo_required']);
    const onePhoto = typed.map((r) => (r.nozzleId === nozzle ? { ...r, photoId: blurred.data.photoId } : r));
    assert.strictEqual((await pompiste('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'releve', cash: 0, readings: onePhoto })).data.code, shift.readings.length > 1 ? 'photo_required' : undefined);
    // After a week: the file and its row are gone.
    const file = locals.photos.read(read.data.photoId);
    db.prepare("UPDATE meter_photos SET created_at = datetime('now', '-8 days') WHERE id = ?").run(read.data.photoId);
    assert.strictEqual(locals.photos.cleanup(), 1);
    assert.strictEqual(require('node:fs').existsSync(file), false);
    assert.strictEqual((await gerant('GET', `/api/meter-photos/${read.data.photoId}`)).status, 404);
  } finally {
    reader.readMeter = readMeter;
    delete process.env.ANTHROPIC_API_KEY;
  }

  // Transport: set in Réglages, it goes on the shift open now (once), then on every new shift.
  const transport = (id) => db.prepare("SELECT amount FROM expenses WHERE shift_id = ? AND category = 'Transport' AND client_ref = ?").all(id, `transport-${id}`);
  assert.strictEqual((await gerant('PUT', '/api/settings', { shiftTransport: 7 })).data.shiftTransport, 7);
  await gerant('PUT', '/api/settings', { shiftTransport: 7, stationPhone: '+243974105000' });
  assert.deepStrictEqual(transport(shift.id).map((e) => e.amount), [7], 'une seule fois');
  // Changed during the shift: the open shift's transport follows (it stayed at the old amount before).
  await gerant('PUT', '/api/settings', { shiftTransport: 4 });
  assert.deepStrictEqual(transport(shift.id).map((e) => e.amount), [4], 'au nouveau montant');
  await gerant('PUT', '/api/settings', { shiftTransport: 0 });
  assert.deepStrictEqual(transport(shift.id), [], 'à 0 : plus de transport');
  await gerant('PUT', '/api/settings', { shiftTransport: 7 });
  shift = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.ok(shift.expenses.some((e) => e.category === 'Transport' && e.amount === 7), 'dépense du poste');
  await nextSecond();
  const ends = (await gerant('GET', '/api/stock/meters')).data;
  const closed = await closeShift(shift, Object.fromEntries(ends.map((m) => [m.nozzleId, m.latest + 1000])));
  assert.strictEqual(closed.status, 200, JSON.stringify(closed.data));
  assert.deepStrictEqual(transport(closed.data.next_shift_id).map((e) => e.amount), [7], 'le poste suivant aussi');
  await gerant('PUT', '/api/settings', { shiftTransport: 0 });
});

test('clients : jamais deux fois le même nom ; un client en double est supprimé, ses opérations vont au bon', async () => {
  const jean = await gerant('POST', '/api/customers', { type: 'individual', name: 'Jean Bosco' });
  assert.strictEqual(jean.status, 201);
  assert.strictEqual((await gerant('POST', '/api/customers', { type: 'individual', name: ' jean  bósco ' })).data.code, 'duplicate');
  assert.strictEqual((await pompiste('POST', '/api/customers/quick', { name: 'JEAN BOSCO' })).data.code, 'duplicate');

  // Entered again under another name, with a payment and an old debt.
  const dup = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Bosco J.', phone: '+243990001122' })).data;
  await gerant('POST', `/api/customers/${dup.id}/old-debts`, { amount: 30 });
  await gerant('POST', `/api/customers/${dup.id}/payments`, { amount: 10, method: 'espèces' });
  assert.strictEqual((await gerant('PUT', `/api/customers/${dup.id}`, { name: 'Jean Bosco' })).data.code, 'duplicate');
  assert.strictEqual((await customer(dup.id)).customer.operations, 2);
  assert.strictEqual((await gerant('DELETE', `/api/customers/${dup.id}`)).data.code, 'has_operations');
  assert.strictEqual((await pompiste('POST', `/api/customers/${dup.id}/merge`, { into: jean.data.id })).status, 403);

  const merged = await gerant('POST', `/api/customers/${dup.id}/merge`, { into: jean.data.id });
  assert.strictEqual(merged.status, 200);
  assert.deepStrictEqual([merged.data.balance, merged.data.operations, merged.data.phone], [20, 2, '+243990001122']);
  assert.strictEqual((await gerant('GET', `/api/customers/${dup.id}`)).status, 404);
  assert.ok((await gerant('GET', '/api/audit?category=clients')).data.some((a) => a.action === 'customer_merged'));

  // Nothing on it: removed as is.
  const typo = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Erreur de saisie' })).data;
  assert.strictEqual((await gerant('DELETE', `/api/customers/${typo.id}`)).status, 200);
  assert.strictEqual((await gerant('GET', `/api/customers/${typo.id}`)).status, 404);
});

test('migration : une base ancienne est convertie (loyalty → paid, combos)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { openDb, SCHEMA_VERSION } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-'));
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, phone TEXT, email TEXT, address TEXT, plate TEXT,
      credit_limit REAL NOT NULL DEFAULT 0, loyalty_points INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at TEXT);
    INSERT INTO customers (type, name, loyalty_points) VALUES ('individual', 'Ancien', 15);
    CREATE TABLE sales (id INTEGER PRIMARY KEY, shift_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, nozzle_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('credit', 'loyalty')), liters REAL NOT NULL, unit_price REAL NOT NULL,
      amount REAL NOT NULL, points INTEGER NOT NULL DEFAULT 0, plate TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, points)
      VALUES (1, 1, 1, 1, 'loyalty', 10, 1, 10, 10), (1, 1, 1, 1, 'credit', 5, 1, 5, 5);
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, login TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('manager', 'attendant', 'customer')), customer_id INTEGER UNIQUE REFERENCES customers(id),
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO users (name, login, password_hash, role) VALUES ('Ancien gérant', 'g', 'x', 'manager');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO settings VALUES ('combos_enabled', '1'), ('cdf_rate', '2800');`);
  old.close();
  const migrated = openDb(file);
  assert.deepStrictEqual(migrated.prepare('SELECT kind FROM sales ORDER BY id').all().map((r) => r.kind), ['paid', 'credit']);
  assert.strictEqual(migrated.prepare('SELECT loyalty_points FROM customers').get().loyalty_points, 10, 'le crédit non payé ne rapporte plus');
  assert.strictEqual(migrated.prepare('SELECT credit_limit FROM customers').get().credit_limit, 50);
  assert.strictEqual(migrated.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.ok(migrated.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get().sql.includes("'owner'"), 'version 15 : rôle actionnaire');
  assert.strictEqual(migrated.prepare('SELECT login FROM users').get().login, 'g', 'les comptes sont gardés');
  assert.strictEqual(migrated.prepare('SELECT role FROM users').get().role, 'admin', 'version 17 : le premier gérant devient l’administrateur');
  const setting = (key) => migrated.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  assert.strictEqual(setting('combos_enabled'), '0', 'version 6 : combos coupés');
  assert.strictEqual(setting('cdf_rate'), undefined, 'version 6 : tout en dollars');
  // Version 11: a validated shift is simply closed.
  migrated.exec("INSERT INTO users (name, login, password_hash, role) VALUES ('P', 'p', 'x', 'attendant'); INSERT INTO shifts (attendant_id, status) VALUES (1, 'validated'); INSERT INTO supplier_payments (supplier, amount, method) VALUES (' Total Goma ', 10, 'espèces'); INSERT INTO customers (type, name) VALUES ('account', 'Abonné ancien'); UPDATE sales SET over_limit = 1; PRAGMA user_version = 10");
  migrated.close();
  const reopened = openDb(file);
  assert.strictEqual(reopened.prepare('SELECT status FROM shifts').get().status, 'closed', 'version 11 : plus de validation');
  assert.strictEqual(reopened.prepare('SELECT name FROM suppliers').get().name, 'Total Goma', 'version 18 : fiche fournisseur');
  assert.strictEqual(reopened.prepare("SELECT payment_day FROM customers WHERE type = 'account'").get().payment_day, 5, 'version 21 : jour de paiement de l’abonné');
  assert.strictEqual(reopened.prepare('SELECT SUM(over_limit) AS n FROM sales').get().n, 0, 'version 21 : plus de « hors plafond » pour un particulier');
  assert.ok(reopened.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'email'").get(), 'version 22 : e-mail de l’équipe');
  assert.ok(reopened.prepare("SELECT value FROM settings WHERE key = 'mail_secret'").get().value.length >= 32, 'version 22 : clé des liens de désinscription');
  reopened.close();
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('old.db.avant-migration-')), 'copie gardée avant la mise à jour');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('demander à l’appli : Claude lit la base en lecture seule, sans les secrets ; limite par mois', async () => {
  const claude = require('../src/claude');
  const { runSql } = require('../src/assistant');
  const { converse } = claude;
  // The tool: SELECT only, never a write, never a password.
  assert.ok(runSql(db, 'WITH c AS (SELECT id FROM customers) SELECT COUNT(*) AS n FROM c').rows[0].n > 0);
  assert.ok(runSql(db, 'DELETE FROM customers').error);
  assert.ok(runSql(db, 'SELECT password_hash FROM users').error);
  assert.ok(runSql(db, 'SELECT * FROM users').rows.every((u) => !('password_hash' in u)));
  assert.strictEqual(runSql(db, 'SELECT key, value FROM settings').rows.find((r) => r.key === 'mail_secret').value, '[masqué]');
  // Without the key: not offered.
  assert.strictEqual((await gerant('GET', '/api/auth/me')).data.settings.ask, false);
  process.env.ANTHROPIC_API_KEY = 'cle-de-test';
  const calls = [];
  claude.converse = async ({ messages }) => {
    calls.push(messages.length);
    if (messages.length === 1) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'sql', input: { sql: 'SELECT COUNT(*) AS n FROM customers' } }], usage: { input_tokens: 900, output_tokens: 40 } };
    const result = JSON.parse(messages.at(-1).content[0].content);
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: `La station a ${result.rows[0].n} clients.` }], usage: { input_tokens: 950, output_tokens: 20 } };
  };
  try {
    assert.strictEqual((await gerant('GET', '/api/auth/me')).data.settings.ask, true);
    assert.strictEqual((await pompiste('POST', '/api/ask', { question: 'Combien de clients ?' })).status, 403);
    const asked = await gerant('POST', '/api/ask', { question: 'Combien de clients ?' });
    assert.strictEqual(asked.status, 201, JSON.stringify(asked.data));
    const n = db.prepare('SELECT COUNT(*) AS n FROM customers').get().n;
    assert.strictEqual(asked.data.answer, `La station a ${n} clients.`);
    assert.deepStrictEqual(calls, [1, 3]);
    const history = (await gerant('GET', '/api/ask')).data;
    assert.deepStrictEqual([history.rows[0].question, history.used], ['Combien de clients ?', 1]);
    // The month's limit, set in Réglages.
    await gerant('PUT', '/api/settings', { askMonthLimit: 1 });
    const over = await gerant('POST', '/api/ask', { question: 'Et les dépenses ?' });
    assert.deepStrictEqual([over.status, over.data.code], [409, 'ask_limit']);
  } finally {
    claude.converse = converse;
    delete process.env.ANTHROPIC_API_KEY;
    await gerant('PUT', '/api/settings', { askMonthLimit: 50 });
  }
});

test('abonné : un écart de prix par carburant, qui suit le prix abonnés (crédits, liste du pompiste, fiche, fusion)', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  await pompiste('POST', `/api/shifts/${shift.id}/join`, {});
  const reading = shift.readings[0];
  const base = reading.subscriber_price ?? reading.unit_price;
  const sub = (await gerant('POST', '/api/customers', { type: 'account', name: 'Kahindo Transport', phone: '0970333444' })).data;
  const person = (await gerant('POST', '/api/customers', { type: 'individual', name: 'Particulier Prix' })).data;
  assert.strictEqual((await gerant('PUT', `/api/customers/${person.id}/prices`, { deltas: { [reading.product_id]: -0.05 } })).data.code, 'not_subscriber');
  assert.strictEqual((await gerant('PUT', `/api/customers/${sub.id}/prices`, { deltas: { [reading.product_id]: -base } })).status, 400, 'prix nul refusé');
  const set = await gerant('PUT', `/api/customers/${sub.id}/prices`, { deltas: { [reading.product_id]: -0.05 } });
  assert.strictEqual(set.status, 200, JSON.stringify(set.data));
  const mine = set.data.prices.find((p) => p.product_id === reading.product_id);
  const own = Math.round((base - 0.05) * 1000) / 1000;
  assert.deepStrictEqual([mine.delta, mine.own], [-0.05, true]);
  // The credit at the pump: the shift's subscriber price, five cents less.
  const sale = await pompiste('POST', `/api/shifts/${shift.id}/sales`, { customerId: sub.id, productId: reading.product_id, liters: 10, payment: 'credit', clientRef: `prix-${sub.id}` });
  assert.strictEqual(sale.status, 201, JSON.stringify(sale.data));
  assert.deepStrictEqual([sale.data.unit_price, sale.data.amount], [own, round2(own * 10)]);
  // The attendant's list and the journal carry it.
  assert.strictEqual((await pompiste('GET', '/api/customers?form=1')).data.find((c) => c.id === sub.id).deltas[reading.product_id], -0.05);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'customer_prices'").get());
  // The station's price changes: theirs follows, five cents under.
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(reading.product_id);
  db.prepare('UPDATE products SET subscriber_price = ? WHERE id = ?').run(2, product.id);
  assert.strictEqual((await gerant('GET', `/api/customers/${sub.id}`)).data.prices.find((p) => p.product_id === product.id).price, 1.95);
  db.prepare('UPDATE products SET subscriber_price = ? WHERE id = ?').run(product.subscriber_price, product.id);
  // Back to the subscribers' price.
  const back = await gerant('PUT', `/api/customers/${sub.id}/prices`, { deltas: { [reading.product_id]: '' } });
  assert.strictEqual(back.data.prices.find((p) => p.product_id === reading.product_id).own, false);
  // Merged into another record: the difference goes with it.
  await gerant('PUT', `/api/customers/${sub.id}/prices`, { deltas: { [reading.product_id]: 0.02 } });
  const twin = (await gerant('POST', '/api/customers', { type: 'account', name: 'Kahindo Transport Sarl' })).data;
  assert.strictEqual((await gerant('POST', `/api/customers/${sub.id}/merge`, { into: twin.id })).status, 200);
  assert.strictEqual((await gerant('GET', `/api/customers/${twin.id}`)).data.prices.find((p) => p.product_id === reading.product_id).delta, 0.02);
});

test('migration 26 : les prix fixes des abonnés deviennent des écarts', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-prix-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.prepare("INSERT INTO products (id, name, price, subscriber_price) VALUES (1, 'Gasoil', 1.3, 1.35)").run();
  old.prepare("INSERT INTO customers (id, type, name) VALUES (1, 'account', 'Abonné')").run();
  old.exec('CREATE TABLE customer_prices (customer_id INTEGER, product_id INTEGER, price REAL, user_id INTEGER, updated_at TEXT); PRAGMA user_version = 25');
  old.prepare("INSERT INTO customer_prices VALUES (1, 1, 1.3, NULL, datetime('now'))").run();
  old.close();
  old = openDb(file);
  assert.strictEqual(old.prepare('SELECT delta FROM customer_price_deltas WHERE customer_id = 1 AND product_id = 1').get().delta, -0.05);
  assert.strictEqual(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'customer_prices'").get(), undefined);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migrations 29 et 30 : un rapport financier de la semaine devient celui d’une période, avec le détail de chaque ligne', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-finance-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec(`DROP TABLE finance_reports;
    CREATE TABLE finance_reports (id INTEGER PRIMARY KEY, week_from TEXT NOT NULL UNIQUE, week_to TEXT NOT NULL, figures TEXT NOT NULL,
      summary TEXT NOT NULL, advice TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    PRAGMA user_version = 28`);
  old.prepare('INSERT INTO finance_reports (week_from, week_to, figures, summary, advice) VALUES (?, ?, ?, ?, ?)').run(
    '2026-10-05',
    '2026-10-11',
    JSON.stringify({ from: '2026-10-05', to: '2026-10-11', week: { amount: 100 }, previous: { amount: 90 } }),
    'Bonne semaine.',
    '[]',
  );
  old.close();
  old = openDb(file);
  const r = old.prepare('SELECT date_from, date_to, figures, summary FROM finance_reports').get();
  assert.deepStrictEqual([r.date_from, r.date_to, r.summary], ['2026-10-05', '2026-10-11', 'Bonne semaine.']);
  assert.deepStrictEqual(JSON.parse(r.figures), { from: '2026-10-05', to: '2026-10-11', period: { amount: 100 }, previous: { amount: 90 } });
  assert.strictEqual(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'finance_reports_v28'").get(), undefined);
  // Version 30: the ledger of every line is added to the reports already written.
  old.exec('ALTER TABLE finance_reports DROP COLUMN ledger; PRAGMA user_version = 29');
  old.close();
  old = openDb(file);
  assert.ok(old.prepare('PRAGMA table_info(finance_reports)').all().some((c) => c.name === 'ledger'));
  assert.strictEqual(old.prepare('SELECT summary FROM finance_reports').get().summary, 'Bonne semaine.');
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('transport du poste : retiré à la clôture seulement, pas aux relèves', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const meters = (await gerant('GET', '/api/stock/meters')).data;
  const readings = shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: meters.find((m) => m.nozzleId === r.nozzle_id).latest }));
  const before = (await gerant('POST', `/api/shifts/${shift.id}/checkpoints/preview`, { kind: 'releve', readings })).data;
  await gerant('PUT', '/api/settings', { shiftTransport: 6 });
  try {
    const all = db.prepare('SELECT COALESCE(SUM(amount), 0) AS v FROM expenses WHERE shift_id = ?').get(shift.id).v;
    const transport = db.prepare('SELECT amount FROM expenses WHERE shift_id = ? AND client_ref = ?').get(shift.id, `transport-${shift.id}`)?.amount;
    assert.ok(transport > 0, 'dépense du poste (une seule par poste)');
    const after = (await gerant('POST', `/api/shifts/${shift.id}/checkpoints/preview`, { kind: 'releve', readings })).data;
    assert.deepStrictEqual([after.expenses, after.expected], [before.expenses, before.expected], 'la relève ne la retire pas');
    assert.ok(!after.operations.some((o) => o.label === 'Transport du poste'));
    assert.strictEqual(round2(all - after.expenses), transport, 'la clôture la compte avec les autres dépenses');
  } finally {
    await gerant('PUT', '/api/settings', { shiftTransport: 0 });
  }
});

test('francs gardés à changer : comptés à la clôture, rendus à la clôture suivante, jamais aux relèves', async () => {
  let shift = (await gerant('GET', '/api/shifts/current')).data;
  await nextSecond();
  const ends = Object.fromEntries((await gerant('GET', '/api/stock/meters')).data.map((m) => [m.nozzleId, m.latest + 1000]));
  const res = await closeShift(shift, ends, { cash: 10, changeLeft: 4, francs: 15 });
  assert.strictEqual(res.status, 200, JSON.stringify(res.data));
  const closed = res.data;
  assert.strictEqual(closed.francs, 15);
  assert.strictEqual(closed.variance, round2(10 + 4 + 15 + closed.mobile_money - closed.expected_amount), 'l’écart compte les francs');
  // The next shift: its reliefs see the change only; the francs, changed, come back at its closing.
  shift = (await gerant('GET', `/api/shifts/${closed.next_shift_id}`)).data;
  assert.deepStrictEqual([shift.change_received, shift.francs_received], [4, 15]);
  const preview = (await gerant('POST', `/api/shifts/${shift.id}/checkpoints/preview`, { readings: shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: r.start_meter })) })).data;
  assert.strictEqual(preview.received, 4, 'la relève ne voit que la monnaie');
  // The cash book: no line of their own, they come back in the next shift's cash.
  let book = (await gerant('GET', '/api/cashbook')).data;
  assert.ok(book.movements.find((m) => m.source === 'shift' && m.id === closed.id && m.account === 'cash').label.includes('francs gardés à changer'));
  assert.ok(!book.movements.some((m) => /^Francs à changer/.test(m.label)));
  await nextSecond();
  const after = (await closeShift(shift, {}, { cash: 100, changeLeft: 0 })).data;
  const base = round2(after.change_received + after.total_amount - after.credit_amount - after.combo_amount + after.payments_amount - after.expenses_amount + (after.movements_amount || 0));
  assert.strictEqual(after.expected_amount, round2(base + 15), 'à remettre avec les francs du poste précédent');
  assert.strictEqual(after.variance, round2(100 + after.mobile_money - after.expected_amount));
  book = (await gerant('GET', '/api/cashbook')).data;
  assert.ok(book.movements.some((m) => m.source === 'shift' && m.id === after.id && m.account === 'cash' && m.in >= 100));
  assert.strictEqual((await gerant('GET', `/api/shifts/${closed.id}/report.pdf`)).status, 200);
  assert.strictEqual((await gerant('GET', `/api/shifts/${after.id}/report.pdf`)).status, 200);
});

test('migration 31 : fiches des agents et dépenses reliées', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-staff-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec(`DROP TABLE IF EXISTS staff_salaries; DROP TABLE IF EXISTS staff;
    ALTER TABLE expenses DROP COLUMN pay_kind; ALTER TABLE expenses DROP COLUMN pay_month; ALTER TABLE expenses DROP COLUMN staff_id;
    PRAGMA user_version = 30`);
  old.close();
  old = openDb(file);
  for (const table of ['staff', 'staff_salaries']) assert.ok(old.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table), table);
  const columns = old.prepare('PRAGMA table_info(expenses)').all().map((c) => c.name);
  for (const c of ['staff_id', 'pay_month', 'pay_kind']) assert.ok(columns.includes(c), c);
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, require('../src/db').SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// The month (YYYY-MM) n months from this one, and its number of days.
const monthOf = (n = 0) => {
  const [y, m] = today().slice(0, 7).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const daysOf = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();

test('agents : fiches par l’administrateur, lues par le gérant et l’actionnaire, prorata d’un mois partiel', async () => {
  const M = monthOf();
  const J = daysOf(M);
  const paulUser = (await gerant('GET', '/api/users')).data.find((u) => u.login === 'paul');
  const paul = await gerant('POST', '/api/staff', { name: 'Paul', phone: '0990000001', function: 'Pompiste', hiredOn: `${M}-16`, salary: 155, userId: paulUser.id });
  assert.strictEqual(paul.status, 201, JSON.stringify(paul.data));
  assert.deepStrictEqual([paul.data.pay_from, paul.data.user_name, paul.data.salary], [M, 'Paul', 155]);
  // His record shows, month by month, the credits he granted (not the expenses he entered).
  const activity = (await gerant('GET', `/api/staff/${paul.data.id}`)).data.months.find((m) => m.month === M).activity;
  const inMonth = `strftime('%Y-%m', created_at, 'localtime') = '${M}'`;
  const credits = db.prepare(`SELECT id, amount FROM sales WHERE staff_id = ? AND (kind = 'credit' OR settled_ref IS NOT NULL) AND ${inMonth} ORDER BY created_at, id`).all(paul.data.id);
  assert.ok(credits.length > 0);
  assert.deepStrictEqual(activity.credits.map((c) => c.id), credits.map((c) => c.id));
  assert.strictEqual(activity.creditTotal, round2(credits.reduce((t, c) => t + c.amount, 0)));
  assert.strictEqual(activity.expenses, undefined);
  const jean = await gerant('POST', '/api/staff', { name: 'Jean', function: 'Gardien', hiredOn: '2025-01-01', salary: 100 });
  assert.strictEqual(jean.status, 201);
  ctx.jean = jean.data;
  const twice = await gerant('POST', '/api/staff', { name: 'Paul bis', function: 'Pompiste', hiredOn: `${M}-01`, salary: 10, userId: paulUser.id });
  assert.deepStrictEqual([twice.status, twice.data.code], [409, 'duplicate'], 'un compte, une fiche');
  assert.strictEqual((await gerant('POST', '/api/staff', { name: 'X', function: 'Chauffeur', hiredOn: `${M}-01`, salary: 10 })).status, 400, 'fonction hors liste');
  assert.strictEqual((await gerant('PUT', `/api/staff/${jean.data.id}`, { leftOn: '2024-12-31' })).status, 400, 'départ avant l’entrée');

  // Rights: the admin writes, the manager and the owner read, the attendant sees nothing.
  const chef = client();
  await chef('POST', '/api/auth/login', { login: 'chef', password: 'gerant123' });
  assert.strictEqual((await chef('GET', '/api/staff')).status, 200);
  assert.strictEqual((await chef('POST', '/api/staff', { name: 'Y', function: 'Autre', hiredOn: `${M}-01`, salary: 1 })).data.code, 'admin_only');
  const awa = client();
  await awa('POST', '/api/auth/login', { login: 'awa', password: 'actionnaire2' });
  assert.strictEqual((await awa('GET', '/api/staff')).status, 200);
  assert.strictEqual((await awa('POST', '/api/staff', { name: 'Z', function: 'Autre', hiredOn: `${M}-01`, salary: 1 })).data.code, 'read_only');
  assert.strictEqual((await pompiste('GET', '/api/staff')).status, 403);

  // This month: Paul from the 16th, Jean the whole month.
  let pay = (await gerant('GET', '/api/staff')).data;
  assert.deepStrictEqual([pay.month, pay.firstMonth], [M, M]);
  const sheet = (name) => pay.agents.find((a) => a.name === name).sheet;
  assert.deepStrictEqual(sheet('Paul').salary, { base: 155, days: J - 15, daysInMonth: J, amount: round2((155 * (J - 15)) / J) });
  assert.deepStrictEqual([sheet('Jean').salary.amount, sheet('Jean').carried, sheet('Jean').net], [100, 0, 100]);
  assert.strictEqual(pay.totals.salaries, round2(100 + (155 * (J - 15)) / J));
  assert.strictEqual((await gerant('GET', `/api/staff?month=${monthOf(1)}`)).status, 400, 'pas de mois à venir');

  // A new salary from next month: this month keeps the old one.
  assert.strictEqual((await gerant('PUT', `/api/staff/${jean.data.id}`, { salary: 120, salaryFrom: monthOf(1) })).status, 200);
  pay = (await gerant('GET', '/api/staff')).data;
  assert.strictEqual(sheet('Jean').salary.amount, 100);
  const detail = (await gerant('GET', `/api/staff/${jean.data.id}`)).data;
  assert.deepStrictEqual(detail.salaries.map((s) => [s.from_month, s.amount]), [[monthOf(1), 120], [M, 100]]);
  assert.deepStrictEqual(detail.months.map((m) => m.month), [M]);
  assert.ok((await gerant('GET', '/api/audit?category=agents')).data.some((a) => a.summary.includes('Jean')), 'au journal');
});

test('paie : avances depuis la caisse ou le poste, paiement en deux fois, reste reporté', async () => {
  const M = monthOf();
  const jean = ctx.jean;
  const advance = (id, body, as = gerant) => as('POST', `/api/staff/${id}/advances`, body);
  const pay = (id, body) => gerant('POST', `/api/staff/${id}/payments`, body);
  const sheet = async (name, month = M) => (await gerant('GET', `/api/staff?month=${month}`)).data.agents.find((a) => a.name === name).sheet;

  // From the cash book: cash, mobile money.
  const cash = await advance(jean.id, { amount: 30, source: 'espèces' });
  assert.strictEqual(cash.status, 201, JSON.stringify(cash.data));
  assert.deepStrictEqual([cash.data.category, cash.data.pay_kind, cash.data.pay_month, cash.data.staff_id, cash.data.shift_id], ['Salaires', 'avance', M, jean.id, null]);
  const momo = await advance(jean.id, { amount: 10, source: 'mobile money' });
  const line = async (account, id) => (await gerant('GET', `/api/cashbook?account=${account}`)).data.movements.find((m) => m.source === 'expense' && m.id === id);
  assert.strictEqual((await line('cash', cash.data.id)).out, 30);
  assert.strictEqual((await line('momo', momo.data.id)).out, 10);
  // From the open shift's money: an expense of that shift.
  let shift = (await gerant('GET', '/api/shifts/current')).data;
  const till = await advance(jean.id, { amount: 20, source: 'poste' });
  assert.deepStrictEqual([till.status, till.data.shift_id, till.data.method], [201, shift.id, 'espèces']);

  let s = await sheet('Jean');
  assert.deepStrictEqual([s.advanced, s.net, s.advances.map((a) => a.source)], [60, 40, ['espèces', 'mobile money', 'poste']]);
  // Paid in two goes.
  assert.strictEqual((await pay(jean.id, { month: M, amount: 25, source: 'espèces' })).status, 201);
  const second = await pay(jean.id, { month: M, amount: 15, source: 'mobile money' });
  assert.deepStrictEqual([second.data.description, second.data.pay_kind], [`Salaire ${require('../src/payroll').ofMonth(M)} : Jean`, 'salaire']);
  s = await sheet('Jean');
  assert.deepStrictEqual([s.paid, s.net], [40, 0]);

  // Advanced more than the salary: the rest is carried; last month's salary paid today counts for last month.
  const L = monthOf(-1);
  const marie = (await gerant('POST', '/api/staff', { name: 'Marie', function: 'Caissier', hiredOn: '2025-06-01', salary: 80, payFrom: L })).data;
  assert.strictEqual((await advance(marie.id, { amount: 100, date: `${L}-10`, source: 'espèces' })).status, 201);
  s = await sheet('Marie');
  assert.deepStrictEqual([s.carried, s.net], [-20, 60]);
  assert.strictEqual((await pay(marie.id, { month: L, amount: 10, source: 'espèces' })).status, 201);
  s = await sheet('Marie');
  assert.deepStrictEqual([s.carried, s.paid, s.net], [-30, 0, 50]);
  const last = await sheet('Marie', L);
  assert.deepStrictEqual([last.salary.amount, last.advanced, last.paid, last.net], [80, 100, 10, -30]);

  // Refused: a month to come, a date to come, before « Paie depuis », the owner.
  assert.strictEqual((await pay(jean.id, { month: monthOf(1), amount: 5, source: 'espèces' })).status, 400);
  const tomorrow = new Date(Date.now() + 864e5).toLocaleDateString('sv-SE');
  assert.strictEqual((await advance(jean.id, { amount: 5, date: tomorrow, source: 'espèces' })).status, 400);
  assert.strictEqual((await advance(jean.id, { amount: 5, date: `${L}-10`, source: 'espèces' })).status, 400, 'Jean est payé depuis ce mois');
  const awa = client();
  await awa('POST', '/api/auth/login', { login: 'awa', password: 'actionnaire2' });
  assert.strictEqual((await advance(jean.id, { amount: 5, source: 'espèces' }, awa)).data.code, 'read_only');

  // The shift's closing counts the advance; cancelled afterwards, the shift is reconciled again.
  await nextSecond();
  const ends = Object.fromEntries((await gerant('GET', '/api/stock/meters')).data.map((m) => [m.nozzleId, m.latest + 100]));
  const closed = await closeShift(shift, ends, { cash: 50, changeLeft: 0 });
  assert.strictEqual(closed.status, 200, JSON.stringify(closed.data));
  assert.ok(closed.data.expenses_amount >= 20);
  assert.strictEqual((await gerant('DELETE', `/api/staff/${jean.id}/operations/${till.data.id}`)).status, 204);
  const after = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.strictEqual(round2(closed.data.expenses_amount - after.expenses_amount), 20);
  assert.strictEqual(round2(after.expected_amount - closed.data.expected_amount), 20);
  assert.strictEqual((await sheet('Jean')).advanced, 40);
  assert.ok((await gerant('GET', '/api/audit?category=agents')).data.some((a) => a.action === 'staff_operation_deleted'));

  // « Salaires » only from Agents; an agent's expense is not changed elsewhere; an old one still is.
  const refused = await gerant('POST', '/api/expenses', { category: 'Salaires', amount: 5, description: 'x' });
  assert.deepStrictEqual([refused.status, refused.data.code], [400, 'salary_staff']);
  shift = (await gerant('GET', '/api/shifts/current')).data;
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/expenses`, { category: 'Salaires', amount: 5, description: 'x' })).data.code, 'salary_staff');
  assert.strictEqual((await gerant('PUT', `/api/expenses/${cash.data.id}`, { amount: 31 })).data.code, 'staff_expense');
  const other = (await gerant('POST', '/api/expenses', { category: 'Fournitures', amount: 5, description: 'Papier' })).data;
  assert.strictEqual((await gerant('PUT', `/api/expenses/${other.id}`, { category: 'Salaires' })).data.code, 'salary_staff');
  const old = db.prepare("INSERT INTO expenses (expense_date, category, amount, description, method) VALUES (date('now', 'localtime'), 'Salaires', 50, 'Salaire de septembre', 'espèces')").run().lastInsertRowid;
  const edited = await gerant('PUT', `/api/expenses/${old}`, { amount: 55 });
  assert.deepStrictEqual([edited.status, edited.data.category, edited.data.amount], [200, 'Salaires', 55]);
  assert.ok(!(await gerant('GET', '/api/auth/me')).data.settings.expenseCategories.includes('Salaires'));
});

test('bulletin de paie : le mois d’un agent en PDF', async () => {
  const url = `/api/staff/${ctx.jean.id}/payslip.pdf?month=${monthOf()}`;
  const res = await gerant('GET', url);
  assert.deepStrictEqual([res.status, res.type], [200, 'application/pdf']);
  const text = res.raw.toString('latin1');
  assert.ok(text.startsWith('%PDF'));
  assert.ok(text.includes('(Bulletin de paie)') && text.includes('(Avances)') && text.includes('(Paiements)'));
  // With the credits the agent granted and the expenses entered that month.
  assert.ok(text.includes('(Cr\\351dits accord\\351s)') && !text.includes('(D\\351penses saisies)'));
  const paulStaff = db.prepare("SELECT id FROM staff WHERE name = 'Paul'").get();
  const paulPdf = (await gerant('GET', `/api/staff/${paulStaff.id}/payslip.pdf?month=${monthOf()}`)).raw.toString('latin1');
  assert.ok(!paulPdf.includes('Aucun cr\\351dit accord\\351'), 'les crédits de Paul y sont');
  const awa = client();
  await awa('POST', '/api/auth/login', { login: 'awa', password: 'actionnaire2' });
  assert.strictEqual((await awa('GET', url)).status, 200, 'l’actionnaire le lit');
  assert.strictEqual((await pompiste('GET', url)).status, 403);
  assert.strictEqual((await gerant('GET', `/api/staff/${ctx.jean.id}/payslip.pdf?month=2026-13`)).status, 400);
});

test('paie : un mois passé payé le mois suivant n’est plus dû ; correction d’une avance ; libellés', async () => {
  const L = monthOf(-1);
  const M = monthOf();
  const { ofMonth } = require('../src/payroll');
  const get = async (name, month) => (await gerant('GET', `/api/staff?month=${month}`)).data.agents.find((a) => a.name === name);
  const bosco = (await gerant('POST', '/api/staff', { name: 'Bosco', function: 'Autre', hiredOn: '2025-01-01', salary: 100, payFrom: L })).data;
  // Last month unpaid: due then, and with this month.
  assert.deepStrictEqual([(await get('Bosco', L)).sheet.due, (await get('Bosco', M)).sheet.due], [100, 200]);
  // Paid from this month's line: last month is not owed any more.
  assert.strictEqual((await gerant('POST', `/api/staff/${bosco.id}/payments`, { month: M, amount: 200, source: 'espèces' })).status, 201);
  const last = (await get('Bosco', L)).sheet;
  assert.deepStrictEqual([last.net, last.due, (await get('Bosco', M)).sheet.due], [100, 0, 0], 'reporté au mois suivant, payé avec lui');
  const slip = (await gerant('GET', `/api/staff/${bosco.id}/payslip.pdf?month=${L}`)).raw.toString('latin1');
  assert.ok(slip.includes('(Report\\351 au mois suivant)') && !slip.includes('(Reste \\340 payer)'));
  assert.ok(slip.includes('(Pay\\351 pour ce mois)') && !slip.includes('avances et salaire'), 'pas de texte d’explication');

  // « de » or « d’ » before the month.
  const anna = (await gerant('POST', '/api/staff', { name: 'Anna', function: 'Autre', hiredOn: '2025-01-01', salary: 50, payFrom: '2026-08' })).data;
  const aug = (await gerant('POST', `/api/staff/${anna.id}/payments`, { month: '2026-08', amount: 50, source: 'espèces' })).data;
  const sep = (await gerant('POST', `/api/staff/${anna.id}/payments`, { month: '2026-09', amount: 50, source: 'espèces' })).data;
  assert.deepStrictEqual([aug.description, sep.description], ['Salaire d’août 2026 : Anna', 'Salaire de septembre 2026 : Anna']);
  assert.strictEqual(ofMonth('2026-10'), 'd’octobre 2026');

  // An agent who starts next month is listed already, nothing to pay.
  const next = monthOf(1);
  await gerant('POST', '/api/staff', { name: 'Zoé', function: 'Pompiste', hiredOn: `${next}-01`, salary: 90 });
  const zoe = await get('Zoé', M);
  assert.ok(zoe, 'trouvée dans la liste');
  assert.deepStrictEqual([zoe.sheet.salary.amount, zoe.sheet.due], [0, 0]);

  // An advance from a shift's money, corrected after its closing: the shift is reconciled again.
  let shift = (await gerant('GET', '/api/shifts/current')).data;
  const till = (await gerant('POST', `/api/staff/${bosco.id}/advances`, { amount: 20, source: 'poste' })).data;
  await nextSecond();
  const ends = Object.fromEntries((await gerant('GET', '/api/stock/meters')).data.map((m) => [m.nozzleId, m.latest + 100]));
  const closed = (await closeShift(shift, ends, { cash: 40, changeLeft: 0 })).data;
  const fixed = await gerant('PUT', `/api/staff/${bosco.id}/operations/${till.id}`, { amount: 15 });
  assert.deepStrictEqual([fixed.status, fixed.data.amount, fixed.data.staff_id, fixed.data.category], [200, 15, bosco.id, 'Salaires']);
  shift = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.strictEqual(round2(closed.expenses_amount - shift.expenses_amount), 5);
  assert.strictEqual((await get('Bosco', M)).sheet.advanced, 15);
  const awa = client();
  await awa('POST', '/api/auth/login', { login: 'awa', password: 'actionnaire2' });
  assert.strictEqual((await awa('PUT', `/api/staff/${bosco.id}/operations/${till.id}`, { amount: 10 })).data.code, 'read_only');
});

test('migration 32 : retenues des agents, agent d’un crédit', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-deductions-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec('DROP TABLE IF EXISTS staff_deductions; ALTER TABLE sales DROP COLUMN staff_id; PRAGMA user_version = 31');
  old.close();
  old = openDb(file);
  assert.ok(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'staff_deductions'").get());
  assert.ok(old.prepare('PRAGMA table_info(sales)').all().some((c) => c.name === 'staff_id'));
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, require('../src/db').SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('les PDF portent le logo MTG, sans les carrés vert et rouge', () => {
  const { Report } = require('../src/pdfReport');
  const text = new Report({ title: 'Essai', stationName: 'Station', heading: 'Essai' }).finish().toString('latin1');
  assert.ok(text.includes('0.043 0.518 0.839 rg'), 'bleu MTG');
  assert.ok(text.includes('0.078 0.078 0.086 rg'), 'lettres MTG');
  assert.ok(!text.includes('0.137 0.769 0.420 rg'), 'vert gasoil');
  assert.ok(!text.includes('0.941 0.192 0.227 rg'), 'rouge essence');
});

test('les mails : le logo MTG sans la bande verte et rouge', () => {
  const { renderMail } = require('../src/mailTemplates');
  const { html } = renderMail({ title: 'Essai', blocks: [] }, { name: 'Station', appUrl: 'https://station.example' });
  assert.ok(html.includes('/media/mail-logo.png'), 'logo MTG');
  assert.ok(!/#23c46b|#f0313a/i.test(html), 'ni vert gasoil ni rouge essence');
});

test('tableau de bord : valeur de la station (argent, carburant au prix d’achat, moins ce qu’elle doit, sans les crédits clients)', async () => {
  const total = (o) => round2(Object.values(o).reduce((t, x) => t + (x || 0), 0));
  const salaries = (await gerant('GET', '/api/staff')).data.totals.net;
  const dash = (await gerant('GET', '/api/dashboard')).data;
  assert.strictEqual(dash.todayTotal, undefined, 'plus de ventes du jour');
  let v = dash.value;
  assert.strictEqual(v.assets.cash, dash.cash.cash.balance);
  assert.strictEqual(v.assets.momo, dash.cash.momo.balance);
  assert.strictEqual(v.assets.receivables, undefined, 'les crédits clients ne comptent pas');
  assert.strictEqual(v.receivables, dash.receivables);
  assert.strictEqual(v.debts.suppliers, dash.supplierDebt);
  assert.strictEqual(v.debts.salaries, salaries);
  assert.ok(v.tanks.length);
  for (const t of v.tanks) assert.ok(t.cost == null ? t.value === null : Math.abs(t.value - t.liters * t.cost) < 0.011, `${t.name} : litres × prix d’achat`);
  assert.strictEqual(v.assets.fuel, round2(v.tanks.reduce((s, t) => s + (t.value || 0), 0)));
  // A tank's fuel at the current purchase price: its latest delivery's, not the average since the start.
  for (const t of v.tanks) {
    const last = db.prepare('SELECT unit_cost FROM deliveries WHERE tank_id = ? AND unit_cost IS NOT NULL ORDER BY id DESC LIMIT 1').get(t.id);
    if (last) assert.strictEqual(t.cost, last.unit_cost, `${t.name} : prix de la dernière livraison`);
  }
  assert.strictEqual(v.net, round2(total(v.assets) - total(v.debts)));
  const value = async () => (await gerant('GET', '/api/dashboard')).data.value;

  // A credit: the shift's money goes down; the customers' credits are not ours yet, the value goes down.
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const c = (await gerant('POST', '/api/customers/quick', { name: 'Client Valeur' })).data;
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: c.id, productId: ctx.diesel.id, payment: 'credit', amount: 10 })).status, 201);
  let after = await value();
  assert.strictEqual(after.assets.shift, round2(v.assets.shift - 10));
  assert.strictEqual(after.assets.receivables, undefined);
  assert.strictEqual(after.receivables, round2(v.receivables + 10));
  assert.strictEqual(after.net, round2(v.net - 10));
  // The francs the manager kept, back with this shift: on their own line, not in the shift's money; the value is the same.
  db.prepare('UPDATE shifts SET francs_received = 25 WHERE id = ?').run(shift.id);
  const withFrancs = await value();
  assert.deepStrictEqual([withFrancs.assets.francs, withFrancs.assets.shift, withFrancs.net], [25, after.assets.shift, round2(after.net + 25)]);
  db.prepare('UPDATE shifts SET francs_received = 0 WHERE id = ?').run(shift.id);
  // An expense: the value goes down by it.
  [v, after] = [after, null];
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/expenses`, { category: 'Fournitures', amount: 3, description: 'Chiffons' })).status, 201);
  after = await value();
  assert.strictEqual(after.net, round2(v.net - 3));
  // A customer who paid more than they owe: money in, owed back to them; the value stays.
  [v, after] = [after, null];
  const ahead = (await gerant('POST', '/api/customers/quick', { name: 'Client Avance' })).data;
  assert.strictEqual((await gerant('POST', `/api/customers/${ahead.id}/payments`, { amount: 5, method: 'espèces' })).status, 201);
  after = await value();
  assert.strictEqual(after.debts.advances, round2(v.debts.advances + 5));
  assert.strictEqual(after.net, v.net);

  // The closing with 200 more litres of gasoil: sold at the pump price, out of the tank at the purchase
  // price; its money, not counted yet, still counts.
  [v, after] = [after, null];
  const { openMeters } = require('../src/liveStock');
  const meters = openMeters(db);
  const diesel = dieselOf(shift);
  const ends = Object.fromEntries(meters.map((m) => [m.nozzleId, m.latest + (m.nozzleId === diesel.nozzle_id ? 200 : 0)]));
  const closing = await closeShift(shift, ends);
  assert.strictEqual(closing.status, 200, JSON.stringify(closing.data));
  const closed = closing.data;
  assert.strictEqual(closed.counted_at, null);
  after = await value();
  assert.strictEqual(after.assets.uncounted, round2(v.assets.uncounted + closed.expected_amount - closed.mobile_money));
  assert.strictEqual(after.assets.shift, 0, 'le nouveau poste commence à zéro');
  // The 200 L leave the tank's oldest litres: the fuel's value goes down by what they were worth.
  const tankId = meters.find((m) => m.nozzleId === diesel.nozzle_id).tankId;
  const [was, now] = [v.tanks.find((t) => t.id === tankId), after.tanks.find((t) => t.id === tankId)];
  assert.strictEqual(round2(was.liters - now.liters), 200);
  const fuelDrop = round2(v.assets.fuel - after.assets.fuel);
  assert.ok(fuelDrop >= 0 && fuelDrop <= 200 * 2, `${fuelDrop} : 200 L au plus à leur prix d’achat`);
  assert.ok(Math.abs(after.net - round2(v.net + 200 * diesel.unit_price - fuelDrop)) < 0.02, `${after.net} ≠ ${v.net} + 200 L`);
});

test('migration 33 : changement de prix pendant le poste', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb, SCHEMA_VERSION } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-prices-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec('DROP TABLE IF EXISTS shift_price_meters; PRAGMA user_version = 32');
  old.close();
  old = openDb(file);
  assert.ok(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'shift_price_meters'").get());
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('prix changé pendant le poste : les litres d’avant l’index au prix d’avant, la suite au nouveau', async () => {
  const { openMeters } = require('../src/liveStock');
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  assert.ok(!db.prepare("SELECT 1 FROM pump_tests WHERE shift_id = ? AND status = 'approved'").get(shift.id), 'pas de test de pompe dans ce poste');
  const diesel = dieselOf(shift);
  const old = { price: diesel.unit_price, subscriber: diesel.subscriber_price ?? diesel.unit_price };
  const latest = new Map(openMeters(db).map((m) => [m.nozzleId, m.latest]));
  const dieselNozzles = shift.readings.filter((r) => r.product_id === ctx.diesel.id);

  // A subscriber's credit before the change: their surcharge stays on the pump price of its time.
  const sub = (await gerant('POST', '/api/customers', { type: 'account', name: 'Abonné Prix' })).data;
  const before = (await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: sub.id, productId: ctx.diesel.id, payment: 'credit', liters: 10 })).data;
  assert.strictEqual(before.unit_price, old.subscriber);
  await nextSecond();

  // Changed now: the index of each gasoil meter is asked, then the open shift takes the new price.
  const next = { price: round2(old.price + 0.1), subscriberPrice: round2(old.subscriber + 0.1) };
  const asked = await gerant('PUT', `/api/products/${ctx.diesel.id}`, next);
  assert.strictEqual(asked.status, 409);
  assert.strictEqual(asked.data.code, 'meters_required');
  assert.deepStrictEqual(asked.data.nozzles.map((n) => n.nozzle_id), dieselNozzles.map((r) => r.nozzle_id));
  const low = await gerant('PUT', `/api/products/${ctx.diesel.id}`, { ...next, meters: dieselNozzles.map((r) => ({ nozzleId: r.nozzle_id, meter: latest.get(r.nozzle_id) - 1 })) });
  assert.strictEqual(low.status, 400, 'pas en dessous du dernier index');
  const at = new Map(dieselNozzles.map((r) => [r.nozzle_id, latest.get(r.nozzle_id) + 100]));
  const changed = await gerant('PUT', `/api/products/${ctx.diesel.id}`, { ...next, meters: [...at].map(([nozzleId, meter]) => ({ nozzleId, meter })) });
  assert.strictEqual(changed.status, 200);
  const now = (await gerant('GET', '/api/shifts/current')).data;
  assert.strictEqual(dieselOf(now).unit_price, next.price);
  const after = (await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: sub.id, productId: ctx.diesel.id, payment: 'credit', liters: 10 })).data;
  assert.strictEqual(after.unit_price, next.subscriberPrice, 'le nouveau prix pour la suite');

  // The closing 50 L past the change: each part at its price.
  const ends = Object.fromEntries(shift.readings.map((r) => [r.nozzle_id, at.has(r.nozzle_id) ? at.get(r.nozzle_id) + 50 : latest.get(r.nozzle_id)]));
  const below = await closeShift(shift, { ...ends, [diesel.nozzle_id]: at.get(diesel.nozzle_id) - 1 });
  assert.strictEqual(below.status, 400, 'pas en dessous de l’index du changement');
  const closed = await closeShift(shift, ends);
  assert.strictEqual(closed.status, 200, JSON.stringify(closed.data));
  const reading = closed.data.readings.find((r) => r.nozzle_id === diesel.nozzle_id);
  assert.strictEqual(reading.amount, round2((at.get(diesel.nozzle_id) - diesel.start_meter) * old.price + 50 * next.price));
  const surcharge = round2(10 * (old.subscriber - old.price) + 10 * (next.subscriberPrice - next.price));
  assert.strictEqual(closed.data.total_amount, round2(closed.data.readings.reduce((t, r) => t + r.amount, 0) + surcharge));
  assert.ok((await gerant('GET', '/api/audit?category=prix')).data.some((a) => a.summary.includes('pendant le poste')));

  // The index typed at the change was 20 L too high: corrected, the closed shift is valued and reconciled again.
  const change = (await gerant('GET', `/api/shifts/${shift.id}`)).data.readings.find((r) => r.nozzle_id === diesel.nozzle_id).changes[0];
  assert.strictEqual((await gerant('PUT', `/api/shifts/${shift.id}/price-meters/${change.id}`, { meter: diesel.start_meter - 1 })).status, 400, 'pas avant le début');
  assert.strictEqual((await gerant('PUT', `/api/shifts/${shift.id}/price-meters/${change.id}`, { meter: at.get(diesel.nozzle_id) + 51 })).status, 400, 'pas après la fin');
  assert.strictEqual((await pompiste('PUT', `/api/shifts/${shift.id}/price-meters/${change.id}`, { meter: change.meter - 20 })).status, 403);
  const fixed = await gerant('PUT', `/api/shifts/${shift.id}/price-meters/${change.id}`, { meter: change.meter - 20 });
  assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.data));
  assert.strictEqual(fixed.data.expected_amount, round2(closed.data.expected_amount + 20 * (next.price - old.price)), '20 L de plus au nouveau prix');
  const again = (await gerant('GET', `/api/shifts/${shift.id}`)).data.readings.find((r) => r.nozzle_id === diesel.nozzle_id);
  assert.deepStrictEqual([again.changes[0].meter, again.liters], [change.meter - 20, reading.liters], 'les litres ne bougent pas');
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.action === 'price_meter_corrected'));
});

test('jaugeage mal fait : le dernier d’une cuve s’annule, le stock revient, le journal le garde', async () => {
  const tanks = (await gerant('GET', '/api/tanks')).data;
  const tank = tanks.find((t) => t.active);
  const other = tanks.find((t) => t.active && t.id !== tank.id);
  const stock = async (id = tank.id) => (await gerant('GET', '/api/tanks')).data.find((t) => t.id === id).book_stock;
  const before = await stock();
  const first = (await gerant('POST', '/api/dips', { tankId: tank.id, measured: round2(before - 40) })).data;
  await gerant('POST', '/api/dips', { tankId: other.id, measured: await stock(other.id) });
  const wrong = (await gerant('POST', '/api/dips', { tankId: tank.id, measured: round2(before - 400), note: 'mal lu' })).data;
  assert.strictEqual(await stock(), round2(before - 400));

  // Only the last dip of a tank: an earlier one is the reference of the later.
  assert.strictEqual((await gerant('DELETE', `/api/dips/${first.id}`)).status, 409);
  assert.strictEqual((await pompiste('DELETE', `/api/dips/${wrong.id}`)).status, 403);
  assert.strictEqual((await gerant('DELETE', `/api/dips/${wrong.id}`)).status, 204);
  assert.strictEqual(await stock(), round2(before - 40), 'le stock du jaugeage d’avant');
  assert.ok(!(await gerant('GET', '/api/dips')).data.some((d) => d.id === wrong.id));
  assert.strictEqual((await gerant('DELETE', `/api/dips/${wrong.id}`)).status, 404);
  const entry = (await gerant('GET', '/api/audit?category=donnees')).data.find((a) => a.action === 'dip_cancelled');
  assert.ok(entry?.summary.includes(tank.name));
  // Then the earlier one, now the last of its tank.
  assert.strictEqual((await gerant('DELETE', `/api/dips/${first.id}`)).status, 204);
  assert.strictEqual(await stock(), before);
});

test('livraison corrigée en entier : cuve, litres, prix, fournisseur ; le stock suit, ou l’écart du jaugeage d’après', async () => {
  const tanks = (await gerant('GET', '/api/tanks')).data.filter((t) => t.active);
  const [a, b] = [tanks[0], tanks.find((t) => t.id !== tanks[0].id && t.product_id === tanks[0].product_id) || tanks[1]];
  const stock = async (id) => (await gerant('GET', '/api/tanks')).data.find((t) => t.id === id).book_stock;
  const [a0, b0] = [await stock(a.id), await stock(b.id)];
  const d = (await gerant('POST', '/api/deliveries', { tankId: a.id, litersOrdered: 1000, litersReceived: 1000, unitCost: 1, supplier: 'Fournisseur Correction', payment: 'credit', force: true })).data;
  assert.strictEqual(await stock(a.id), round2(a0 + 1000));

  // Litres received and price corrected: the stock follows, the amount with the price.
  const fixed = await gerant('PUT', `/api/deliveries/${d.id}`, { litersOrdered: 1000, litersReceived: 900, unitCost: 1.1, amount: '', reference: 'BL-7' });
  assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.data));
  assert.deepStrictEqual([fixed.data.liters_received, fixed.data.unit_cost, fixed.data.amount, fixed.data.reference], [900, 1.1, 990, 'BL-7']);
  assert.strictEqual(await stock(a.id), round2(a0 + 900));

  // Into another tank: out of the first, into the second.
  assert.strictEqual((await gerant('PUT', `/api/deliveries/${d.id}`, { tankId: b.id })).status, 200);
  assert.deepStrictEqual([await stock(a.id), await stock(b.id)], [a0, round2(b0 + 900)]);

  // A dip after it measured the real fuel: the stock stays, that dip's variance takes the difference.
  await nextSecond();
  const dipped = await gerant('POST', '/api/dips', { tankId: b.id, measured: 500 });
  assert.strictEqual(dipped.status, 201, JSON.stringify(dipped.data));
  const dip = dipped.data;
  const afterDip = await stock(b.id);
  assert.strictEqual((await gerant('PUT', `/api/deliveries/${d.id}`, { litersReceived: 920 })).status, 200);
  assert.strictEqual(await stock(b.id), afterDip, 'le jaugeage a mesuré le vrai stock');
  assert.strictEqual(db.prepare('SELECT variance FROM dips WHERE id = ?').get(dip.id).variance, round2(dip.variance - 20), '20 L de plus livrés : 20 L de moins d’écart');

  assert.strictEqual((await pompiste('PUT', `/api/deliveries/${d.id}`, { litersReceived: 800 })).status, 403);
  const entry = (await gerant('GET', '/api/audit?category=donnees')).data.find((x) => x.action === 'delivery_update');
  assert.ok(entry?.summary.includes('920'));
});

test('règlement saisi sur la fiche client : dans le poste en cours', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const c = (await gerant('POST', '/api/customers/quick', { name: 'Client Règlement Fiche' })).data;
  assert.strictEqual((await gerant('POST', `/api/customers/${c.id}/payments`, { amount: 7, method: 'espèces', reference: 'fiche' })).status, 201);
  const detail = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.ok(detail.payments.some((p) => p.customer_id === c.id && p.amount === 7), 'dans le poste');
  const book = (await gerant('GET', '/api/cashbook')).data;
  assert.ok(!JSON.stringify(book).includes('Règlement de Client Règlement Fiche'), 'pas directement dans la caisse : avec le poste à sa clôture');
});

test('clôture plus ancienne : l’argent se corrige si les index ne changent pas', async () => {
  const { openMeters } = require('../src/liveStock');
  const closeAtLatest = async () => {
    const shift = (await gerant('GET', '/api/shifts/current')).data;
    const ends = Object.fromEntries(openMeters(db).map((m) => [m.nozzleId, m.latest]));
    const closed = (await closeShift(shift, ends)).data;
    const cash = round2(closed.expected_amount - closed.mobile_money);
    return { shift, ends, closed: (await gerant('POST', `/api/shifts/${shift.id}/count`, { cash })).data };
  };
  const first = await closeAtLatest();
  const second = await closeAtLatest();
  assert.strictEqual(first.closed.variance, 0);
  const readings = (ends) => first.shift.readings.map((r) => ({ nozzleId: r.nozzle_id, endMeter: ends[r.nozzle_id] }));

  // An index changed: still refused, a later shift started from it.
  const moved = { ...first.ends, [first.shift.readings[0].nozzle_id]: first.ends[first.shift.readings[0].nozzle_id] + 1 };
  assert.strictEqual((await gerant('POST', `/api/shifts/${first.shift.id}/correct`, { reason: 'index', readings: readings(moved), cash: first.closed.cash })).status, 409);

  // The same indexes, the money corrected: 10 $ more counted, 4 $ of change left with the next shift.
  const fixed = await gerant('POST', `/api/shifts/${first.shift.id}/correct`, { reason: 'Argent mal compté', readings: readings(first.ends), cash: round2(first.closed.cash + 6), changeLeft: 4 });
  assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.data));
  assert.strictEqual(fixed.data.variance, 10);
  assert.strictEqual(fixed.data.total_liters, first.closed.total_liters, 'les litres ne bougent pas');
  const next = (await gerant('GET', `/api/shifts/${second.shift.id}`)).data;
  assert.strictEqual(next.change_received, 4);
  assert.strictEqual(next.expected_amount, round2(second.closed.expected_amount + 4), 'le poste suivant reçoit la monnaie');
  assert.ok((await gerant('GET', '/api/audit?category=postes')).data.some((a) => a.action === 'shift_corrected' && a.reason === 'Argent mal compté'));
});

test('lecture des photos coupée dans Réglages : index tapé, plus de photo demandée', async () => {
  const reader = require('../src/meterReader');
  const { readMeter } = reader;
  process.env.ANTHROPIC_API_KEY = 'cle-de-test';
  reader.readMeter = async () => ({ index: 1, suspect: false });
  try {
    assert.strictEqual((await gerant('GET', '/api/settings')).data.photoReading, true);
    assert.strictEqual((await pompiste('GET', '/api/auth/me')).data.settings.photos, true);
    const off = await gerant('PUT', '/api/settings', { photoReading: false });
    assert.strictEqual(off.data.photoReading, false);
    assert.ok((await gerant('GET', '/api/audit?category=reglages')).data.some((x) => /lecture des photos 1 → 0/.test(x.summary)));
    const me = (await pompiste('GET', '/api/auth/me')).data.settings;
    assert.deepStrictEqual([me.photos, me.ai], [false, true]);
    assert.strictEqual((await gerant('POST', '/api/meters/read', { image: 'A'.repeat(400) })).data.code, 'no_reader');
    assert.strictEqual((await gerant('POST', '/api/customers/plate/read', { image: 'A'.repeat(400) })).data.code, 'no_reader');
    // The attendant's relief goes without photos.
    const shift = (await gerant('GET', '/api/shifts/current')).data;
    const meters = (await gerant('GET', '/api/stock/meters')).data;
    await pompiste('POST', `/api/shifts/${shift.id}/join`, {});
    const readings = shift.readings.map((r) => ({ nozzleId: r.nozzle_id, meter: meters.find((m) => m.nozzleId === r.nozzle_id).latest }));
    const relief = await pompiste('POST', `/api/shifts/${shift.id}/checkpoints`, { kind: 'releve', cash: 0, readings });
    assert.strictEqual(relief.status, 201, JSON.stringify(relief.data));
    assert.strictEqual((await gerant('PUT', '/api/settings', { photoReading: true })).data.photoReading, true);
  } finally {
    reader.readMeter = readMeter;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('compte d’un fournisseur : ses livraisons et ses paiements', async () => {
  const tank = (await gerant('GET', '/api/tanks')).data[0];
  await gerant('POST', '/api/suppliers', { name: 'Dette Test' });
  const delivery = await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 100, litersReceived: 100, unitCost: 1, payment: 'credit', supplier: 'Dette Test', force: true });
  assert.strictEqual(delivery.status, 201, JSON.stringify(delivery.data));
  await gerant('POST', '/api/suppliers/payments', { supplier: 'Dette Test', amount: 60 });
  const detail = (name) => gerant('GET', `/api/suppliers/detail?name=${encodeURIComponent(name)}`);
  const d = (await detail('dette test')).data;
  assert.deepStrictEqual([d.supplier.owed, d.supplier.paid, d.supplier.balance], [100, 60, 40]);
  assert.deepStrictEqual([d.deliveries.length, d.deliveries[0].payment, d.payments.length], [1, 'credit', 1]);
  assert.strictEqual((await detail('Inconnu')).status, 404);
  // No correction by hand: the debt follows the deliveries and payments only.
  assert.strictEqual((await gerant('POST', '/api/suppliers/adjustments', { supplier: 'Dette Test', balance: 100, reason: 'x' })).status, 404);
});

test('migration 34 : corrections de dette fournisseur', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb, SCHEMA_VERSION } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-adjust-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec('DROP TABLE IF EXISTS supplier_adjustments; PRAGMA user_version = 33');
  old.close();
  old = openDb(file);
  assert.ok(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'supplier_adjustments'").get());
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('paiement fournisseur au-delà de la dette, ou noté deux fois : demandé avant d’être enregistré', async () => {
  await gerant('POST', '/api/suppliers', { name: 'Double Test' });
  const tank = (await gerant('GET', '/api/tanks')).data[0];
  await gerant('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 100, litersReceived: 100, unitCost: 2, payment: 'credit', supplier: 'Double Test', force: true });
  const balance = async () => (await gerant('GET', '/api/suppliers')).data.suppliers.find((s) => s.name === 'Double Test').balance;
  assert.strictEqual(await balance(), 200);
  // « Payer »: more than owed is asked; the same amount again is asked.
  const over = await gerant('POST', '/api/suppliers/payments', { supplier: 'Double Test', amount: 250 });
  assert.deepStrictEqual([over.status, over.data.code], [409, 'over_debt']);
  assert.strictEqual((await gerant('POST', '/api/suppliers/payments', { supplier: 'Double Test', amount: 80 })).status, 201);
  const twice = await gerant('POST', '/api/suppliers/payments', { supplier: 'Double Test', amount: 80 });
  assert.deepStrictEqual([twice.status, twice.data.code], [409, 'duplicate_payment']);
  // The same payment noted again as an expense, outside a shift or in the shift: asked too.
  const expense = { amount: 80, category: 'Paiement fournisseur', beneficiary: 'Double Test', description: 'Gasoil' };
  assert.strictEqual((await gerant('POST', '/api/expenses', expense)).data.code, 'duplicate_payment');
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/expenses`, expense)).data.code, 'duplicate_payment');
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/expenses`, { ...expense, amount: 150 })).data.code, 'over_debt');
  assert.strictEqual(await balance(), 120, 'rien enregistré');
  // Confirmed (`force`), it goes; editing its description asks nothing.
  const kept = await gerant('POST', '/api/expenses', { ...expense, force: true });
  assert.strictEqual(kept.status, 201);
  assert.strictEqual(await balance(), 40);
  assert.strictEqual((await gerant('PUT', `/api/expenses/${kept.data.id}`, { description: 'Gasoil, facture 12' })).status, 200);
  // Raising it past the debt is asked; its own amount is not counted twice.
  assert.strictEqual((await gerant('PUT', `/api/expenses/${kept.data.id}`, { amount: 120 })).status, 200, '40 + 80 dus');
  assert.strictEqual((await gerant('PUT', `/api/expenses/${kept.data.id}`, { amount: 130 })).data.code, 'over_debt');
  assert.strictEqual(await balance(), 0);
  // Nothing owed: a payment would become an advance.
  assert.match((await gerant('POST', '/api/suppliers/payments', { supplier: 'Double Test', amount: 10 })).data.error, /Rien n’est dû/);
});

test('reçu en PDF : un crédit, un règlement, un crédit du poste payé à la pompe', async () => {
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const reading = shift.readings[0];
  const customer = (await gerant('POST', '/api/customers/quick', { name: 'Reçu Test' })).data;
  assert.strictEqual((await gerant('PUT', `/api/customers/${customer.id}`, { phone: '0990001122' })).status, 200);
  const credit = await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: customer.id, productId: reading.product_id, amount: 20, payment: 'credit', plate: '1234AB19', grantCredit: true });
  assert.strictEqual(credit.status, 201, JSON.stringify(credit.data));
  const pdf = (url) => gerant('GET', `/api/customers/${customer.id}/receipt.pdf?${url}`);
  const text = (r) => r.raw.toString('latin1');
  const r1 = await pdf(`sale=${credit.data.id}`);
  assert.deepStrictEqual([r1.status, r1.raw.subarray(0, 5).toString()], [200, '%PDF-']);
  assert.ok(text(r1).includes('(Re\\347u de cr\\351dit)') && text(r1).includes('(1234AB19)') && text(r1).includes('(Reste d\\373)'));
  // Paid at the pump in the same shift: the credit becomes paid, the receipt finds it by the form's ref.
  const paid = await gerant('POST', `/api/shifts/${shift.id}/payments`, { customerId: customer.id, amount: 25, method: 'espèces', clientRef: 'recu-test-1' });
  assert.strictEqual(paid.status, 201, JSON.stringify(paid.data));
  const r2 = await pdf(`payment=${paid.data.id ?? ''}&ref=recu-test-1&method=esp%C3%A8ces`);
  assert.strictEqual(r2.status, 200);
  assert.ok(text(r2).includes('(Re\\347u de r\\350glement)') && text(r2).includes('(Avance)'));
  // A payment on the record has its receipt too.
  const onRecord = await gerant('POST', `/api/customers/${customer.id}/payments`, { amount: 5, method: 'mobile money' });
  assert.ok(onRecord.data.id);
  assert.strictEqual((await pdf(`payment=${onRecord.data.id}`)).status, 200);
  // Someone else's operation, or nothing: no receipt.
  const other = (await gerant('POST', '/api/customers/quick', { name: 'Reçu Autre' })).data;
  assert.strictEqual((await gerant('GET', `/api/customers/${other.id}/receipt.pdf?sale=${credit.data.id}`)).status, 404);
  assert.strictEqual((await pdf('')).status, 404);
  assert.strictEqual((await client()('GET', `/api/customers/${customer.id}/receipt.pdf?sale=${credit.data.id}`)).status, 401);
  // The link sent on WhatsApp: no login, signed, the balance of its time, the customer's phone.
  assert.strictEqual(credit.data.receipt.phone, '0990001122');
  const anyone = client();
  const sent = await anyone('GET', credit.data.receipt.path);
  assert.deepStrictEqual([sent.status, sent.raw.subarray(0, 5).toString()], [200, '%PDF-']);
  assert.ok(text(sent).includes('(Reste d\\373)') && text(sent).includes('(20,00 $)'), 'le solde du moment du crédit');
  assert.strictEqual((await anyone('GET', credit.data.receipt.path.replace(/b=[^&]+/, 'b=0'))).status, 404, 'solde changé');
  assert.strictEqual((await anyone('GET', credit.data.receipt.path.replace(/s=[^&]+/, 's=xxxxxxxxxxxxxxxxxxxxxxxx'))).status, 404, 'signature fausse');
  assert.strictEqual((await anyone('GET', paid.data.receipt.path)).status, 200);
  assert.strictEqual((await anyone('GET', onRecord.data.receipt.path)).status, 200);
});

test('client « Interne » : ce qu’il prend est compté, jamais dû', async () => {
  const created = await gerant('POST', '/api/customers', { type: 'internal', name: 'Véhicule de la station' });
  assert.strictEqual(created.status, 201);
  assert.deepStrictEqual([created.data.type, created.data.internal], ['individual', 1]);
  const customer = created.data;
  const shift = (await gerant('GET', '/api/shifts/current')).data;
  const reading = shift.readings[0];
  const before = shift.credit_amount;
  const receivablesBefore = (await gerant('GET', '/api/customers/receivables')).data.totals;
  // Two in a row, without « accorder quand même », at the pump price.
  const first = await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: customer.id, productId: reading.product_id, amount: 30, payment: 'credit' });
  assert.strictEqual(first.status, 201, JSON.stringify(first.data));
  const second = await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: customer.id, productId: reading.product_id, amount: 20, payment: 'credit' });
  assert.strictEqual(second.status, 201, JSON.stringify(second.data));
  assert.strictEqual(second.data.unit_price ?? reading.unit_price, reading.unit_price);
  // Out of the shift's money, like a credit; never a debt.
  const now = (await gerant('GET', `/api/shifts/${shift.id}`)).data;
  assert.strictEqual(now.credit_amount, round2(before + 50));
  const acc = (await gerant('GET', `/api/customers/${customer.id}`)).data;
  assert.deepStrictEqual([acc.balance, acc.consumed], [0, 50]);
  assert.ok(acc.movements.every((m) => m.balance === 0));
  // The statement opens on the app's first day by default: the first shift's.
  const firstShift = db.prepare("SELECT date(MIN(opened_at), 'localtime') AS d FROM shifts").get().d;
  assert.strictEqual(acc.since, firstShift);
  assert.ok(!(await gerant('GET', '/api/customers/receivables')).data.rows.some((r) => r.id === customer.id));
  assert.deepStrictEqual((await gerant('GET', '/api/customers/receivables')).data.totals, receivablesBefore);
  assert.deepStrictEqual((await gerant('GET', `/api/customers/${customer.id}/unpaid`)).data.credits, []);
  // Back to particulier: what he took becomes owed.
  await gerant('PUT', `/api/customers/${customer.id}`, { type: 'individual' });
  assert.strictEqual((await gerant('GET', `/api/customers/${customer.id}`)).data.balance, 50);
  await gerant('PUT', `/api/customers/${customer.id}`, { type: 'internal' });
  assert.strictEqual((await gerant('GET', `/api/customers/${customer.id}`)).data.balance, 0);
});

test('migration 35 : client interne', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb, SCHEMA_VERSION } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-internal-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec("INSERT INTO customers (type, name) VALUES ('individual', 'Ancien'); ALTER TABLE customers DROP COLUMN internal; PRAGMA user_version = 34");
  old.close();
  old = openDb(file);
  assert.strictEqual(old.prepare("SELECT internal FROM customers WHERE name = 'Ancien'").get().internal, 0);
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('argent compté en retard : la monnaie et les francs vont au poste ouvert, pas au suivant déjà clôturé', async () => {
  const { openMeters } = require('../src/liveStock');
  const close = async (more = 0) => {
    const shift = (await gerant('GET', '/api/shifts/current')).data;
    const ends = Object.fromEntries(openMeters(db).map((m) => [m.nozzleId, m.latest + more]));
    const res = await closeShift(shift, ends);
    assert.strictEqual(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  const late = await close(200); // n°42: closed, money not counted yet
  await nextSecond();
  const next = await close(); // n°43: closed and counted, with change left for n°44
  const countRes = await gerant('POST', `/api/shifts/${next.id}/count`, { cash: 10, changeLeft: 4 });
  assert.strictEqual(countRes.status, 200, JSON.stringify(countRes.data));
  const counted = countRes.data;
  const open = (await gerant('GET', '/api/shifts/current')).data; // n°44
  assert.deepStrictEqual([open.change_received, open.francs_received], [4, 0]);
  // n°42 counted now: its change and francs stay with the attendants on duty, n°44's.
  const lateCash = Math.max(0, round2(late.expected_amount - late.mobile_money - 30 - 20));
  assert.strictEqual((await gerant('POST', `/api/shifts/${late.id}/count`, { cash: lateCash, changeLeft: 30, francs: 20 })).status, 200);
  const after = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  assert.deepStrictEqual([after.change_received, after.francs_received], [34, 20]);
  const nextAfter = (await gerant('GET', `/api/shifts/${next.id}`)).data;
  assert.deepStrictEqual([nextAfter.expected_amount, nextAfter.variance], [counted.expected_amount, counted.variance], 'n°43 ne bouge pas');
  // A correction of n°42's money keeps them where they went.
  const fixed = await gerant('POST', `/api/shifts/${late.id}/correct`, { reason: 'Recompté', readings: late.readings.map((r) => ({ nozzleId: r.nozzle_id, endMeter: r.end_meter })), cash: round2(lateCash + 10), changeLeft: 20, francs: 20 });
  assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.data));
  const again = (await gerant('GET', `/api/shifts/${open.id}`)).data;
  assert.deepStrictEqual([again.change_received, again.francs_received], [24, 20]);
});

test('migration 36 : la monnaie d’un poste clôturé va au suivant', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb, SCHEMA_VERSION } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-change-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  old.exec(`INSERT INTO users (id, name, login, password_hash, role) VALUES (1, 'A', 'a', 'x', 'admin');
    INSERT INTO shifts (id, attendant_id, status) VALUES (1, 1, 'closed'), (2, 1, 'closed'), (3, 1, 'open');
    ALTER TABLE shifts DROP COLUMN change_to; PRAGMA user_version = 35`);
  old.close();
  old = openDb(file);
  assert.deepStrictEqual(old.prepare('SELECT id, change_to FROM shifts ORDER BY id').all().map((r) => [r.id, r.change_to]), [[1, 2], [2, 3], [3, null]]);
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('connexion Google, Mon compte et appareils connectés', async () => {
  const google = require('../src/google');
  const saved = { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET, profile: google.profile };
  process.env.GOOGLE_CLIENT_ID = 'client-test';
  process.env.GOOGLE_CLIENT_SECRET = 'secret-test';
  const profiles = { 'code-a': { subject: 'g-111', email: 'awa@gmail.com', name: 'Awa Google' }, 'code-b': { subject: 'g-222', email: 'gerant@gmail.com', name: 'Gérant' } };
  google.profile = async (code) => profiles[code];
  // A browser that keeps every cookie and does not follow redirects.
  const browser = () => {
    const jar = {};
    return async (method, url, body, extra = {}) => {
      const res = await fetch(baseUrl + url, {
        method,
        redirect: 'manual',
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: Object.entries({ ...jar, ...extra }).map(([k, v]) => `${k}=${v}`).join('; ') },
        body: body ? JSON.stringify(body) : undefined,
      });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const [k, ...v] = pair.split('=');
        if (v.join('=') === '' || /Expires=Thu, 01 Jan 1970/.test(c)) delete jar[k];
        else jar[k] = v.join('=');
      }
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {}
      return { status: res.status, data, location: res.headers.get('location'), jar };
    };
  };
  const signIn = async (b, code, mode = '') => {
    const start = await b('GET', `/api/auth/google${mode}`);
    assert.strictEqual(start.status, 303);
    assert.match(start.location, /^https:\/\/accounts\.google\.com\//);
    const state = new URL(start.location).searchParams.get('state');
    assert.match(new URL(start.location).searchParams.get('redirect_uri'), /\/api\/auth\/google\/callback$/);
    return b('GET', `/api/auth/google/callback?state=${state}&code=${code}`);
  };
  try {
    assert.strictEqual((await gerant('GET', '/api/setup')).data.google, true);

    // A wrong state is refused.
    const intrus = browser();
    await intrus('GET', '/api/auth/google');
    assert.strictEqual((await intrus('GET', '/api/auth/google/callback?state=faux&code=code-a')).location, '/?google=erreur');

    // Nobody with this Google account: the customer gives their phone, the account opens without password.
    const awa = browser();
    const back = await signIn(awa, 'code-a');
    assert.strictEqual(back.location, '/?google=inscription');
    assert.deepStrictEqual((await awa('GET', '/api/auth/google/pending')).data, { name: 'Awa Google', email: 'awa@gmail.com' });
    assert.strictEqual((await awa('POST', '/api/register/google', { name: 'Awa Google', phone: '0991 234 567' })).status, 201);
    let me = (await awa('GET', '/api/me/profile')).data;
    assert.strictEqual(me.login, '0991234567');
    assert.strictEqual(me.customer, true);
    assert.strictEqual(me.email, 'awa@gmail.com');
    assert.strictEqual(me.verified, true);
    assert.strictEqual(me.hasPassword, false);
    assert.deepStrictEqual(me.google, { enabled: true, linked: true, email: 'awa@gmail.com' });
    assert.strictEqual(me.devices.length, 1);
    assert.strictEqual(me.devices[0].current, true);
    const record = db.prepare('SELECT c.needs_review, c.phone FROM customers c JOIN users u ON u.customer_id = c.id WHERE u.login = ?').get('0991234567');
    assert.deepStrictEqual({ ...record }, { needs_review: 1, phone: '0991234567' });
    // No password: the login form refuses any, and Google cannot be unlinked yet.
    assert.strictEqual((await client()('POST', '/api/auth/login', { login: '0991234567', password: '' })).status, 401);
    assert.strictEqual((await awa('DELETE', '/api/me/identities/google')).data.code, 'no_password');
    // The first password needs no current one.
    assert.strictEqual((await awa('POST', '/api/auth/password', { password: 'awa-secret-1' })).status, 200);
    assert.strictEqual((await client()('POST', '/api/auth/login', { login: '0991234567', password: 'awa-secret-1' })).status, 200);
    assert.strictEqual((await awa('POST', '/api/auth/password', { password: 'autre-secret' })).status, 400);

    // Back with the same Google account: signed in at once, on a second device.
    const awa2 = browser();
    assert.strictEqual((await signIn(awa2, 'code-a')).location, '/');
    me = (await awa2('GET', '/api/me/profile')).data;
    assert.strictEqual(me.devices.length, 3);
    assert.strictEqual(me.devices.filter((d) => d.current).length, 1);

    // Name and phone: the customer's phone is their login and their record's phone.
    me = (await awa2('PUT', '/api/me/profile', { name: 'Awa Mukendi', phone: '+243 990 000 111' })).data;
    assert.strictEqual(me.login, '+243990000111');
    assert.strictEqual(db.prepare('SELECT c.name, c.phone FROM customers c JOIN users u ON u.customer_id = c.id WHERE u.login = ?').get('+243990000111').name, 'Awa Mukendi');
    assert.strictEqual((await awa2('PUT', '/api/me/profile', { name: 'Awa Mukendi', phone: 'abc' })).status, 400);

    // Every other device signed out; this one stays.
    const current = me.devices.find((d) => d.current);
    assert.strictEqual((await awa2('DELETE', `/api/me/sessions/${current.id}`)).status, 400);
    me = (await awa2('DELETE', '/api/me/sessions/others')).data;
    assert.strictEqual(me.devices.length, 1);
    assert.strictEqual((await awa('GET', '/api/me/profile')).status, 401);

    // Unlinked once a password exists.
    assert.strictEqual((await awa2('DELETE', '/api/me/identities/google')).data.google.linked, false);

    // The team links Google from Mon compte; an account Google already used elsewhere is refused.
    const chef = browser();
    // The admin's session, opened directly (their password changed in an earlier test).
    const token = require('node:crypto').randomBytes(32).toString('base64url');
    const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(require('node:crypto').createHash('sha256').update(token).digest('hex'), adminId);
    const start = await chef('GET', '/api/auth/google?mode=link', null, { sid: token });
    const state = new URL(start.location).searchParams.get('state');
    assert.strictEqual((await chef('GET', `/api/auth/google/callback?state=${state}&code=code-b`, null, { sid: token })).location, '/?google=associe#/compte');
    assert.strictEqual((await chef('GET', '/api/me/profile', null, { sid: token })).data.google.email, 'gerant@gmail.com');
    profiles['code-c'] = { subject: 'g-222', email: 'gerant@gmail.com', name: 'X' };
    const autre = browser();
    await autre('POST', '/api/auth/login', { login: '+243990000111', password: 'awa-secret-1' });
    assert.strictEqual((await signIn(autre, 'code-c', '?mode=link')).location, '/?google=deja-lie#/compte');
    // The team member then signs in with Google; the session carries their role.
    const chef2 = browser();
    assert.strictEqual((await signIn(chef2, 'code-b')).location, '/');
    assert.strictEqual((await chef2('GET', '/api/auth/me')).data.user.admin, true);
    assert.strictEqual((await chef2('GET', '/api/auth/me')).data.user.session_id, undefined);
  } finally {
    google.profile = saved.profile;
    if (saved.id === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = saved.id;
    if (saved.secret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = saved.secret;
  }
});

test('loyer : le carburant pris par le propriétaire compte comme paiement, fiche PDF du mois', async () => {
  const crypto = require('node:crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(crypto.createHash('sha256').update(token).digest('hex'), adminId);
  const admin = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { Cookie: `sid=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
  const prev = (() => {
    const [y, m] = month.split('-').map(Number);
    return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  })();

  // Its own section: no landlord yet, then the landlord added there (a customer « Interne » behind it).
  assert.strictEqual((await admin('GET', '/api/rent')).data.landlord, null);
  assert.strictEqual((await admin('PUT', '/api/rent', { amount: 500, from: prev })).data.code, 'no_landlord');
  let st = (await admin('PUT', '/api/rent/landlord', { name: 'Bailleur Kasongo', phone: '0990001122', email: 'bailleur@example.com', address: 'Av. du Lac 12' })).data;
  assert.strictEqual(st.landlord.name, 'Bailleur Kasongo');
  assert.strictEqual(st.landlord.address, 'Av. du Lac 12');
  const bailleur = st.landlord;
  assert.strictEqual(db.prepare('SELECT internal FROM customers WHERE id = ?').get(bailleur.id).internal, 1);
  let r = (await admin('PUT', '/api/rent', { amount: 500, from: prev, month })).data;
  assert.deepStrictEqual(r.rents.map((x) => ({ ...x })), [{ from_month: prev, amount: 500 }]);
  // The landlord's details changed; the same record.
  st = (await admin('PUT', '/api/rent/landlord', { name: 'Bailleur Kasongo', phone: '0990001133' })).data;
  assert.strictEqual(st.landlord.id, bailleur.id);
  assert.strictEqual(st.landlord.phone, '0990001133');

  // Last month: 300 $ of fuel taken, no cash: 200 $ left, carried to this month.
  const shift = db.prepare('SELECT id FROM shifts ORDER BY id LIMIT 1').get();
  const nozzle = db.prepare('SELECT n.id, t.product_id FROM nozzles n JOIN tanks t ON t.id = n.tank_id LIMIT 1').get();
  const sale = db.prepare("INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, created_at) VALUES (?, ?, ?, ?, 'credit', ?, 1.5, ?, ?)");
  sale.run(shift.id, bailleur.id, nozzle.id, nozzle.product_id, 200, 300, `${prev}-15 10:00:00`);
  // This month: 150 $ of fuel and 400 $ in cash (an expense « Loyer »).
  sale.run(shift.id, bailleur.id, nozzle.id, nozzle.product_id, 100, 150, `${month}-01 10:00:00`);
  assert.strictEqual((await admin('POST', '/api/expenses', { expenseDate: `${month}-01`, category: 'Loyer', amount: 400, description: 'Loyer', method: 'espèces' })).status, 201);

  r = (await admin('GET', `/api/rent?month=${prev}`)).data.sheet;
  assert.strictEqual(r.fuelTotal, 300);
  assert.strictEqual(r.net, 200);
  r = (await admin('GET', `/api/rent?month=${month}`)).data.sheet;
  assert.deepStrictEqual({ amount: r.amount, carried: r.carried, fuelTotal: r.fuelTotal, cashTotal: r.cashTotal, paid: r.paid, net: r.net }, { amount: 500, carried: 200, fuelTotal: 150, cashTotal: 400, paid: 550, net: 150 });
  // Every fuel taken is listed, newest first, with its month.
  assert.deepStrictEqual((await admin('GET', `/api/rent?month=${month}`)).data.fuel.map((f) => [f.month, f.amount]), [[month, 150], [prev, 300]]);
  // The landlord owes nothing: their fuel is never a debt.
  assert.strictEqual((await customer(bailleur.id)).customer?.balance ?? 0, 0);

  // Before the first month: no sheet.
  const [y] = prev.split('-');
  assert.strictEqual((await admin('GET', `/api/rent?month=${Number(y) - 1}-01`)).data.sheet, null);

  const pdf = await admin('GET', `/api/rent.pdf?month=${month}`);
  assert.strictEqual(pdf.type, 'application/pdf');
  const text = pdf.data.toString('latin1');
  assert.match(text, /Fiche de paiement du loyer/);
  assert.match(text, /Reste \\340 payer par la station/);
  assert.match(text, /150,00 \$/);

  // Paying the rent needs the voucher; it is kept with the expense and annexed to the month's sheet.
  const jpeg = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
  assert.strictEqual((await admin('POST', `/api/rent/payments`, { amount: 150, source: 'caisse' })).data.code, 'voucher_required');
  assert.strictEqual((await admin('POST', `/api/rent/payments`, { amount: 150, source: 'caisse', voucher: Buffer.from('pas une image').toString('base64') })).status, 400);
  const paid = await admin('POST', `/api/rent/payments`, { amount: 150, source: 'caisse', voucher: jpeg });
  assert.strictEqual(paid.status, 201, JSON.stringify(paid.data));
  assert.strictEqual(paid.data.sheet.net, 0);
  assert.strictEqual(paid.data.sheet.cash.find((e) => e.id === paid.data.id).voucher, 1);
  const image = await admin('GET', `/api/expenses/${paid.data.id}/voucher`);
  assert.strictEqual(image.type, 'image/jpeg');
  assert.strictEqual(image.data.toString('base64'), jpeg);
  // A voucher attached afterwards to an earlier rent expense; never to another kind of expense.
  const earlier = paid.data.sheet.cash.find((e) => !e.voucher);
  assert.strictEqual((await admin('PUT', `/api/expenses/${earlier.id}/voucher`, { voucher: jpeg })).status, 200);
  const other = (await admin('POST', '/api/expenses', { category: 'Électricité', amount: 10, description: 'SNEL', method: 'espèces' })).data;
  assert.strictEqual((await admin('PUT', `/api/expenses/${other.id}/voucher`, { voucher: jpeg })).status, 400);
  const annexed = (await admin('GET', `/api/rent.pdf?month=${month}`)).data.toString('latin1');
  assert.strictEqual((annexed.match(/\/Subtype \/Image/g) || []).length, 2);
  assert.match(annexed, /Bon de sortie/);
  // The expense removed, its voucher goes with it.
  assert.strictEqual((await admin('DELETE', `/api/expenses/${paid.data.id}`)).status, 204);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM expense_files WHERE expense_id = ?').get(paid.data.id).n, 0);

  // The fuel the landlord took before the app: an old debt, counted as rent paid ahead, never owed.
  st = (await admin('POST', '/api/rent/before', { amount: 2000, note: 'Carburant de janvier à octobre' })).data;
  assert.strictEqual(st.before.length, 1);
  const record = (await admin('GET', `/api/customers/${bailleur.id}`)).data;
  assert.strictEqual(record.balance, 0);
  assert.ok(record.movements.some((m) => m.type === 'old_debt' && m.debit === 0 && /Carburant pris avant/.test(m.label)));
  assert.ok(!(await admin('GET', '/api/customers')).data.some((x) => x.id === bailleur.id && x.balance !== 0));
  r = (await admin('GET', `/api/rent?month=${prev}`)).data.sheet;
  assert.deepStrictEqual({ first: r.first, before: r.before, carried: r.carried, net: r.net }, { first: true, before: 2000, carried: -2000, net: -1800 });
  // Month by month, newest first: an advance says how far it covers the rent.
  const add = (mo, k) => { const [yy, mm] = mo.split('-').map(Number); const d = new Date(yy, mm - 1 + k, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const hist = (await admin('GET', `/api/rent?month=${month}`)).data.history;
  assert.deepStrictEqual(hist.map((x) => x.month), [month, prev]);
  assert.deepStrictEqual(hist[1].ahead, { coveredUntil: add(prev, 3), rest: 300, restMonth: add(prev, 4) });
  assert.strictEqual(hist[1].due, -1500);

  // The landlord was already a customer: linked to that record once confirmed; rent, fuel and old debt go with them.
  const existing = Number(db.prepare("INSERT INTO customers (type, name, phone) VALUES ('individual', 'Papa Kasongo', '0811112222')").run().lastInsertRowid);
  const asked = await admin('PUT', '/api/rent/landlord', { name: 'papa kasongo', month });
  assert.deepStrictEqual([asked.status, asked.data.code, asked.data.customer], [409, 'landlord_link', 'Papa Kasongo']);
  st = (await admin('PUT', '/api/rent/landlord', { name: 'Papa Kasongo', month, link: true })).data;
  assert.strictEqual(st.landlord.id, existing);
  assert.strictEqual(st.landlord.phone, '0811112222', 'la fiche client garde ce que le formulaire laisse vide');
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM customers WHERE id = ?').get(bailleur.id).n, 0);
  assert.strictEqual(db.prepare('SELECT internal FROM customers WHERE id = ?').get(existing).internal, 1);
  assert.deepStrictEqual(st.rents.map((x) => ({ ...x })), [{ from_month: prev, amount: 500 }]);
  assert.deepStrictEqual({ fuelTotal: st.sheet.fuelTotal, before: st.before.length }, { fuelTotal: 150, before: 1 });

  // Everything corrected or removed: a rent line, the fuel before the app.
  st = (await admin('PUT', `/api/rent/before/${st.before[0].id}`, { amount: 1500, note: 'corrigé', month })).data;
  assert.deepStrictEqual([st.before[0].amount, st.before[0].note], [1500, 'corrigé']);
  st = (await admin('PUT', `/api/rent/lines/${prev}`, { amount: 450, from: month, month })).data;
  assert.deepStrictEqual(st.rents.map((x) => ({ ...x })), [{ from_month: month, amount: 450 }]);
  assert.strictEqual((await admin('PUT', `/api/rent/lines/${prev}`, { amount: 450, from: month })).status, 404);
  st = (await admin('DELETE', `/api/rent/lines/${month}?month=${month}`)).data;
  assert.deepStrictEqual(st.rents, []);

  // The landlord's record picked from the customers, whatever the name typed.
  const picked = Number(db.prepare("INSERT INTO customers (type, name, phone) VALUES ('individual', 'Mzee Bahati', '0822223333')").run().lastInsertRowid);
  st = (await admin('PUT', '/api/rent/landlord', { customerId: picked, name: 'Mzee Bahati', link: true, month })).data;
  assert.strictEqual(st.landlord.id, picked);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM customers WHERE id = ?').get(existing).n, 0, 'l’ancienne fiche du propriétaire est fusionnée');
  const existingNow = picked;

  // The whole landlord removed: with fuel taken, their record stays (« Interne »); without anything, it goes.
  st = (await admin('DELETE', `/api/rent/landlord?month=${month}`)).data;
  assert.deepStrictEqual([st.landlord, st.kept], [null, true]);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM old_debts WHERE customer_id = ?').get(existingNow).n, 0);
  const alone = (await admin('PUT', '/api/rent/landlord', { name: 'Bailleur Seul', month })).data.landlord;
  st = (await admin('DELETE', `/api/rent/landlord?month=${month}`)).data;
  assert.deepStrictEqual([st.landlord, st.kept], [null, false]);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM customers WHERE id = ?').get(alone.id).n, 0);
});

test('retenues saisies à la main : un crédit accordé ou une dépense saisie, retirée ensuite', async () => {
  const crypto = require('node:crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(crypto.createHash('sha256').update(token).digest('hex'), adminId);
  const admin = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { Cookie: `sid=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
  // An agent with a login, a credit they granted and an expense they entered.
  const user = Number(db.prepare("INSERT INTO users (name, login, password_hash, role) VALUES ('Agent Retenue', 'agent-retenue', '', 'attendant')").run().lastInsertRowid);
  const agent = (await admin('POST', '/api/staff', { name: 'Agent Retenue', function: 'Pompiste', hiredOn: `${month}-01`, payFrom: month, salary: 300, userId: user })).data;
  assert.ok(agent.id, JSON.stringify(agent));
  const client = Number(db.prepare("INSERT INTO customers (type, name) VALUES ('individual', 'Client de l’agent')").run().lastInsertRowid);
  const shift = db.prepare('SELECT id FROM shifts ORDER BY id LIMIT 1').get();
  const nozzle = db.prepare('SELECT n.id, t.product_id FROM nozzles n JOIN tanks t ON t.id = n.tank_id LIMIT 1').get();
  const sale = Number(db.prepare("INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, user_id, staff_id) VALUES (?, ?, ?, ?, 'credit', 40, 1.5, 60, ?, ?)").run(shift.id, client, nozzle.id, nozzle.product_id, user, agent.id).lastInsertRowid);
  const expense = Number(db.prepare("INSERT INTO expenses (expense_date, category, amount, description, method, user_id) VALUES (date('now', 'localtime'), 'Divers', 25, 'Carton perdu', 'espèces', ?)").run(user).lastInsertRowid);

  // Nothing is kept by itself.
  let sheet = (await admin('GET', `/api/staff/${agent.id}`)).data.months[0];
  assert.deepStrictEqual([sheet.deducted, sheet.net], [0, 300]);
  const sources = (await admin('GET', `/api/staff/${agent.id}/deductions/sources`)).data;
  assert.deepStrictEqual(sources.credits.map((c) => [c.id, c.left]), [[sale, 60]]);
  // Every expense of the last three months can be kept, the ones not given to an agent.
  assert.ok(sources.expenses.some((e) => e.id === expense && e.left === 25));

  // Kept by hand: part of the credit, the whole expense; never more than what is left.
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: sale, amount: 70, month })).status, 400);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: sale, amount: 40, month, note: 'moitié' })).status, 201);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { expenseId: expense, amount: 26, month })).status, 400);
  const kept = await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: sale, amount: 5, month });
  assert.strictEqual(kept.status, 201);
  sheet = (await admin('GET', `/api/staff/${agent.id}`)).data.months[0];
  assert.deepStrictEqual([sheet.deducted, sheet.net], [45, 255]);
  assert.deepStrictEqual(sheet.deductions.map((d) => [d.amount, d.customer_name, d.note]), [[40, 'Client de l’agent', 'moitié'], [5, 'Client de l’agent', null]]);
  assert.strictEqual((await admin('GET', `/api/staff/${agent.id}/deductions/sources`)).data.credits[0].left, 15);
  assert.strictEqual((await admin('GET', `/api/staff?month=${month}`)).data.agents.find((a) => a.id === agent.id).sheet.deducted, 45);
  const slip = (await admin('GET', `/api/staff/${agent.id}/payslip.pdf?month=${month}`)).data.toString('latin1');
  assert.match(slip, /\(Retenues\)/);

  // Removed: the pay comes back.
  assert.strictEqual((await admin('DELETE', `/api/staff/${agent.id}/deductions/${kept.data.id}`)).status, 204);
  sheet = (await admin('GET', `/api/staff/${agent.id}`)).data.months[0];
  assert.deepStrictEqual([sheet.deducted, sheet.net], [40, 260]);
  // The automatic rows of before never count.
  db.prepare("INSERT INTO staff_deductions (staff_id, sale_id, amount, reason, pay_month) VALUES (?, ?, 99, 'retenue', ?)").run(agent.id, sale, month);
  assert.strictEqual((await admin('GET', `/api/staff/${agent.id}`)).data.months[0].deducted, 40);

  // Every credit still owed is listed at once; those over a month old are kept by themselves.
  assert.deepStrictEqual((await admin('GET', `/api/staff/${agent.id}`)).data.toKeep.map((c) => [c.id, c.left]), [[sale, 20]]);
  assert.ok((await admin('GET', `/api/staff/${agent.id}`)).data.toKeep[0].shift_id, 'le crédit mène à son poste');
  const old = (days, amount, by = agent.id) =>
    Number(db.prepare(`INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, user_id, staff_id, created_at) VALUES (?, ?, ?, ?, 'credit', 10, 1.5, ?, ?, ?, datetime('now', '-${days} days'))`).run(shift.id, client, nozzle.id, nozzle.product_id, amount, user, by).lastInsertRowid);
  const a = old(40, 15);
  const b = old(45, 12);
  const orphan = old(40, 9, null); // granted by nobody known: never on this agent's record
  let rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  const autos = rec.months[0].deductions.filter((d) => d.auto);
  assert.deepStrictEqual(autos.map((d) => [d.sale_id, d.amount]).sort((x, y) => x[0] - y[0]), [[a, 15], [b, 12]].sort((x, y) => x[0] - y[0]));
  assert.strictEqual(rec.months[0].deducted, 67);
  assert.deepStrictEqual(rec.toKeep.map((c) => c.id), [sale]);
  // Read again: nothing kept twice.
  assert.strictEqual((await admin('GET', `/api/staff/${agent.id}`)).data.months[0].deductions.filter((d) => d.auto).length, 2);
  assert.match((await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: orphan, amount: 1, month })).data.error, /pas d’agent/);
  // Forgiven: moved to the next month, not kept by itself again this month; it can still be kept by hand.
  const autoA = autos.find((d) => d.sale_id === a);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions/${autoA.id}/forgive`)).status, 200);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.months[0].deducted, 52);
  assert.deepStrictEqual(rec.toKeep.map((c) => c.id).sort(), [sale, a].sort());
  const manualOne = rec.months[0].deductions.find((d) => !d.auto);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions/${manualOne.id}/forgive`)).status, 404, 'seule une retenue automatique se pardonne');

  // The salary paid: the credits kept are covered for the station; the customer still owes them.
  const cashBefore = (await admin('GET', '/api/cashbook')).data;
  const owedBefore = (await customer(client)).balance;
  const receivableBefore = (await admin('GET', '/api/dashboard')).data.receivables;
  const { coveredOutstanding } = require('../src/deductions');
  const pay = await admin('POST', `/api/staff/${agent.id}/payments`, { month, amount: 10, source: 'espèces' });
  assert.strictEqual(pay.status, 201, JSON.stringify(pay.data));
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM payments WHERE customer_id = ? AND method = 'retenue sur salaire'").get(client).n, 0);
  assert.strictEqual(round2((await customer(client)).balance), round2(owedBefore), 'le client doit toujours');
  const dashAfter = (await admin('GET', '/api/dashboard')).data.receivables;
  assert.strictEqual(round2(dashAfter), round2(receivableBefore - 52), 'plus à récupérer par la station');
  assert.strictEqual(coveredOutstanding(db), 52);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.ok(rec.months[0].deductions.every((d) => d.covered_at));
  assert.match((await admin('GET', `/api/staff/${agent.id}/payslip.pdf?month=${month}`)).data.toString('latin1'), /\(R\\351gl\\351\)/);
  assert.ok((await customer(client)).movements.some((m) => /couvert par retenue · Agent Retenue/.test(m.label)));
  const cashAfter = (await admin('GET', '/api/cashbook')).data;
  assert.strictEqual(round2(cashAfter.balances.cash.balance), round2(cashBefore.balances.cash.balance - 10), 'seul le salaire sort de la caisse');
  // A covered deduction removed before the customer paid: the credit is the station's again.
  const twelve = rec.months[0].deductions.find((d) => d.amount === 12);
  assert.strictEqual((await admin('DELETE', `/api/staff/${agent.id}/deductions/${twelve.id}`)).status, 204);
  assert.strictEqual(coveredOutstanding(db), 40);

  // A subscriber's credit is never kept from an agent.
  const sub = Number(db.prepare("INSERT INTO customers (type, name) VALUES ('account', 'Abonné de l’agent')").run().lastInsertRowid);
  const subSale = Number(db.prepare(`INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, user_id, staff_id, created_at) VALUES (?, ?, ?, ?, 'credit', 10, 1.5, 15, ?, ?, datetime('now', '-50 days'))`).run(shift.id, sub, nozzle.id, nozzle.product_id, user, agent.id).lastInsertRowid);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.ok(!rec.toKeep.some((c) => c.id === subSale));
  assert.ok(!(await admin('GET', `/api/staff/${agent.id}/deductions/sources`)).data.credits.some((c) => c.id === subSale));
  const refused = await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: subSale, amount: 5, month });
  assert.strictEqual(refused.status, 400);
  assert.match(refused.data.error, /abonné/);

  // Money given to the agent for something: an advance with its reason.
  const adv = await admin('POST', `/api/staff/${agent.id}/advances`, { amount: 30, source: 'espèces', reason: 'Achat de carburant pour le groupe' });
  assert.strictEqual(adv.status, 201, JSON.stringify(adv.data));
  assert.strictEqual(adv.data.description, 'Avance à Agent Retenue : Achat de carburant pour le groupe');
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.months[0].advanced, 30);
  assert.strictEqual(rec.months[0].deducted, 52, "la retenue automatique revient tant que le crédit est dû");

  // From « Mon poste »: the expense form's « Avance à un agent », paid with the shift's money.
  const open = db.prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  const ref = `avance-${Date.now()}`;
  const fromShift = await admin('POST', `/api/shifts/${open.id}/expenses`, { category: 'Avance à un agent', staffId: agent.id, amount: 8, description: 'Crédit téléphone', clientRef: ref });
  assert.strictEqual(fromShift.status, 201, JSON.stringify(fromShift.data));
  assert.deepStrictEqual([fromShift.data.category, fromShift.data.staff_id, fromShift.data.pay_kind, fromShift.data.shift_id, fromShift.data.description], ['Salaires', agent.id, 'avance', open.id, 'Avance à Agent Retenue : Crédit téléphone']);
  assert.strictEqual((await admin('POST', `/api/shifts/${open.id}/expenses`, { category: 'Avance à un agent', staffId: agent.id, amount: 8, description: 'Crédit téléphone', clientRef: ref })).data.id, fromShift.data.id);
  assert.strictEqual((await admin('POST', `/api/shifts/${open.id}/expenses`, { category: 'Avance à un agent', amount: 8, description: 'Sans agent' })).status, 400);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.months[0].advanced, 38);
  // The customer pays: what the agent covered goes back to them, on this month's pay.
  const deductedBefore = rec.months[0].deducted;
  assert.strictEqual((await admin('POST', `/api/customers/${client}/payments`, { amount: 100, method: 'espèces' })).status, 201);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  const refund = rec.months[0].deductions.find((d) => d.refund_of);
  assert.ok(refund, 'remboursement à l’agent');
  assert.strictEqual(refund.amount, -40);
  // The automatic one not yet covered shrinks to nothing: the customer paid it before the salary.
  assert.strictEqual(rec.months[0].deducted, round2(deductedBefore - 52));
  assert.strictEqual(coveredOutstanding(db), 0);
  // Read again: nothing written twice; the deduction paid back no longer removable.
  assert.strictEqual((await admin('GET', `/api/staff/${agent.id}`)).data.months[0].deductions.filter((d) => d.refund_of).length, 1);
  const forty = rec.months[0].deductions.find((d) => d.amount === 40);
  assert.strictEqual((await admin('DELETE', `/api/staff/${agent.id}/deductions/${forty.id}`)).status, 409);
  assert.match((await admin('GET', `/api/staff/${agent.id}/payslip.pdf?month=${month}`)).data.toString('latin1'), /\(Pay\\351 par le client\)/);

  // The payslip shows each advance with its reason.
  const slipAdv = (await admin('GET', `/api/staff/${agent.id}/payslip.pdf?month=${month}`)).data.toString('latin1');
  assert.match(slipAdv, /\(Motif\)/);
  assert.match(slipAdv, /\(Cr\\351dit t\\351l\\351phone\)/);
  assert.match(slipAdv, /\(Achat de carburant pour le groupe\)/);
});

test('crédit : « Accordé par » l’agent choisi, sinon celui du compte qui le saisit', async () => {
  const me = (await gerant('GET', '/api/auth/me')).data;
  assert.ok(Array.isArray(me.settings.agents) && me.settings.agents.length);
  const shift = db.prepare("SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  const reading = db.prepare('SELECT product_id FROM shift_readings WHERE shift_id = ? LIMIT 1').get(shift.id);
  const customer = (await gerant('POST', '/api/customers/quick', { name: 'Client Accordé' })).data;
  const agent = me.settings.agents[0];
  const r = await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: customer.id, productId: reading.product_id, payment: 'credit', liters: 2, staffId: agent.id, grantCredit: true });
  assert.strictEqual(r.status, 201, JSON.stringify(r.data));
  assert.strictEqual(db.prepare('SELECT staff_id FROM sales WHERE id = ?').get(r.data.id).staff_id, agent.id);
  assert.strictEqual((await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: customer.id, productId: reading.product_id, payment: 'credit', liters: 2, staffId: 99999, grantCredit: true })).status, 400);
  // Required: without « Accordé par », refused.
  const missing = await gerant('POST', `/api/shifts/${shift.id}/sales`, { customerId: customer.id, productId: reading.product_id, payment: 'credit', liters: 2, grantCredit: true, noAgent: true });
  assert.strictEqual(missing.data.code, 'granted_by');
});

test('migration 42 : une retenue réglée ne laisse plus de règlement au client, le crédit est couvert', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb, SCHEMA_VERSION } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-v42-'));
  const file = path.join(dir, 'old.db');
  let old = openDb(file);
  const st = Number(old.prepare("INSERT INTO staff (name, function, hired_on, pay_from) VALUES ('A', 'Pompiste', '2026-01-01', '2026-01')").run().lastInsertRowid);
  const c = Number(old.prepare("INSERT INTO customers (type, name) VALUES ('individual', 'C')").run().lastInsertRowid);
  const p = Number(old.prepare("INSERT INTO payments (customer_id, amount, method) VALUES (?, 7, 'retenue sur salaire')").run(c).lastInsertRowid);
  old.prepare("INSERT INTO staff_deductions (staff_id, sale_id, source_at, amount, reason, pay_month, manual, payment_id) VALUES (?, 1, '2026-01-01 00:00:00', 7, 'retenue', '2026-01', 1, ?)").run(st, p);
  old.exec('PRAGMA user_version = 41');
  old.close();
  old = openDb(file);
  assert.strictEqual(old.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 0);
  const d = old.prepare('SELECT covered_at, payment_id FROM staff_deductions').get();
  assert.ok(d.covered_at);
  assert.strictEqual(d.payment_id, null);
  assert.strictEqual(old.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  old.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retenues : une dépense retenue sur un agent, référencée précisément', async () => {
  const crypto = require('node:crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(crypto.createHash('sha256').update(token).digest('hex'), adminId);
  const admin = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { Cookie: `sid=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
  const agent = (await admin('POST', '/api/staff', { name: 'Agent Dépense', function: 'Gardien', hiredOn: `${month}-01`, payFrom: month, salary: 100 })).data;
  const exp = (await admin('POST', '/api/expenses', { category: 'Électricité', amount: 30, description: 'Pneu crevé', method: 'espèces' })).data;
  // Kept from the agent's pay, the expense named: what is left on it at most.
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { expenseId: exp.id, amount: 40 })).status, 400);
  const r20 = await admin('POST', `/api/staff/${agent.id}/deductions`, { expenseId: exp.id, amount: 20 });
  assert.strictEqual(r20.status, 201, JSON.stringify(r20.data));
  const sources = (await admin('GET', `/api/staff/${agent.id}/deductions/sources`)).data;
  assert.strictEqual(sources.expenses.find((e) => e.id === exp.id).left, 10);
  const listed = (await admin('GET', '/api/expenses')).data.expenses.find((e) => e.id === exp.id);
  assert.deepStrictEqual(listed.kept.map((k) => [k.agent, k.amount, k.pay_month]), [['Agent Dépense', 20, month]]);
  const rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  const d = rec.months[0].deductions.find((x) => x.expense_id === exp.id);
  assert.strictEqual(rec.months[0].deducted, 20);
  assert.strictEqual(d.expense_description, 'Pneu crevé');
  // Not removed while kept; the deduction removed, it can go.
  assert.strictEqual((await admin('DELETE', `/api/expenses/${exp.id}`)).data.code, 'kept');
  assert.strictEqual((await admin('DELETE', `/api/staff/${agent.id}/deductions/${d.id}`)).status, 204);
  assert.strictEqual((await admin('DELETE', `/api/expenses/${exp.id}`)).status, 204);
  // An expense of a shift: kept the same way, shown on the shift, not cancelled while kept.
  const open = db.prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  const sExp = Number(db.prepare("INSERT INTO expenses (expense_date, category, amount, description, method, shift_id, user_id) VALUES (date('now', 'localtime'), 'Électricité', 12, 'Fusible', 'espèces', ?, ?)").run(open.id, adminId).lastInsertRowid);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { expenseId: sExp, amount: 12 })).status, 201);
  const onShift = (await admin('GET', `/api/shifts/${open.id}`)).data.expenses.find((e) => e.id === sExp);
  assert.deepStrictEqual(onShift.kept.map((k) => [k.agent, k.amount]), [['Agent Dépense', 12]]);
  assert.strictEqual((await admin('DELETE', `/api/shifts/${open.id}/expenses/${sExp}`)).data.code, 'kept');
  // The shift's transport is the station's: never listed, never kept.
  const transport =
    db.prepare('SELECT id FROM expenses WHERE client_ref = ?').get(`transport-${open.id}`)?.id ??
    Number(db.prepare("INSERT INTO expenses (expense_date, category, amount, description, method, shift_id, user_id, client_ref) VALUES (date('now', 'localtime'), 'Transport', 5, 'Transport du poste', 'espèces', ?, ?, ?)").run(open.id, adminId, `transport-${open.id}`).lastInsertRowid);
  assert.ok(!(await admin('GET', `/api/staff/${agent.id}/deductions/sources`)).data.expenses.some((e) => e.id === transport));
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { expenseId: transport, amount: 5 })).data.code, 'not_deductible');
  // An agent's own pay is never kept as an expense.
  const adv = (await admin('POST', `/api/staff/${agent.id}/advances`, { amount: 5, source: 'espèces' })).data;
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { expenseId: adv.id, amount: 5 })).data.code, 'not_deductible');
});

test('livraison : la course du ravitailleur payée avec, une dépense « Transport »', async () => {
  const crypto = require('node:crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(crypto.createHash('sha256').update(token).digest('hex'), adminId);
  const admin = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { Cookie: `sid=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'trip_expense_id'").get(), 'version 44');
  assert.strictEqual((await admin('GET', '/api/auth/me')).data.settings.deliveryTrip, 15);
  db.prepare('UPDATE shifts SET station_closed_at = NULL WHERE status = ?').run('open');
  const tank = db.prepare('SELECT id FROM tanks ORDER BY id LIMIT 1').get();
  const d = await admin('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 1, litersReceived: 1, unitCost: 1, payment: 'prepaid', tripFee: 15, tripSource: 'espèces', force: true });
  assert.strictEqual(d.status, 201, JSON.stringify(d.data));
  const trip = db.prepare('SELECT * FROM expenses WHERE id = ?').get(d.data.trip_expense_id);
  assert.deepStrictEqual([trip.category, trip.amount, trip.method, trip.shift_id], ['Transport', 15, 'espèces', null]);
  assert.match(trip.description, new RegExp(`Course du ravitailleur · livraison n°${d.data.id}`));
  assert.strictEqual((await admin('GET', '/api/deliveries')).data.find((x) => x.id === d.data.id).trip_amount, 15);
  // Paid later: owed, in the station's debts, then paid.
  const later = await admin('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 1, litersReceived: 1, payment: 'prepaid', tripFee: 15, tripSource: 'credit', force: true });
  assert.deepStrictEqual([later.data.trip_due, later.data.trip_expense_id], [15, null]);
  assert.strictEqual((await admin('GET', '/api/deliveries')).data.find((x) => x.id === later.data.id).trip_owed, 15);
  assert.strictEqual((await admin('GET', '/api/dashboard')).data.value.debts.trips, 15);
  const paidTrip = await admin('POST', `/api/deliveries/${later.data.id}/trip`, { source: 'espèces' });
  assert.strictEqual(paidTrip.status, 200, JSON.stringify(paidTrip.data));
  assert.strictEqual((await admin('GET', '/api/deliveries')).data.find((x) => x.id === later.data.id).trip_owed, null);
  assert.strictEqual((await admin('GET', '/api/dashboard')).data.value.debts.trips, 0);
  assert.strictEqual((await admin('POST', `/api/deliveries/${later.data.id}/trip`, { source: 'espèces' })).data.code, 'no_trip');
  // The trip changed afterwards, like at the entry: from the till to credit, then to 20 $ from the mobile money, then none.
  const till = async () => (await admin('GET', '/api/cashbook')).data.balances;
  const t0 = await till();
  let ed = await admin('PUT', `/api/deliveries/${d.data.id}`, { tripFee: 15, tripSource: 'credit' });
  assert.strictEqual(round2((await till()).cash.balance - t0.cash.balance), 15, 'la course ne sort plus de la caisse');
  assert.strictEqual(ed.status, 200, JSON.stringify(ed.data));
  assert.deepStrictEqual([ed.data.trip_due, ed.data.trip_expense_id], [15, null]);
  assert.strictEqual(db.prepare('SELECT 1 FROM expenses WHERE id = ?').get(trip.id), undefined, 'l’ancienne course part');
  ed = await admin('PUT', `/api/deliveries/${d.data.id}`, { tripFee: 20, tripSource: 'mobile money' });
  const trip2 = db.prepare('SELECT amount, method FROM expenses WHERE id = ?').get(ed.data.trip_expense_id);
  assert.deepStrictEqual([trip2.amount, trip2.method, ed.data.trip_due], [20, 'mobile money', null]);
  assert.strictEqual((await admin('GET', '/api/deliveries')).data.find((x) => x.id === d.data.id).trip_source, 'mobile money');
  const t1 = await till();
  assert.deepStrictEqual([round2(t1.cash.balance - t0.cash.balance), round2(t0.momo.balance - t1.momo.balance)], [15, 20], 'elle sort du mobile money');
  // Unchanged when not sent.
  assert.strictEqual((await admin('PUT', `/api/deliveries/${d.data.id}`, { reference: 'BL-9' })).data.trip_expense_id, ed.data.trip_expense_id);
  ed = await admin('PUT', `/api/deliveries/${d.data.id}`, { tripFee: 0 });
  assert.deepStrictEqual([ed.data.trip_due, ed.data.trip_expense_id], [null, null]);
  assert.strictEqual(round2((await till()).momo.balance - t0.momo.balance), 0);
  // A delivery paid with the money of a closed shift: its payment changes, the shift is counted again.
  const closed = db.prepare("SELECT id, expected_amount FROM shifts WHERE status = 'closed' ORDER BY id DESC LIMIT 1").get();
  const paidShift = await admin('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 1, litersReceived: 1, unitCost: 4, supplier: 'Petro Kivu', payment: 'shift', force: true });
  db.prepare('UPDATE expenses SET shift_id = ? WHERE id = ?').run(closed.id, paidShift.data.expense_id);
  await locals.mailer.services.reconcile(closed.id);
  const lowered = db.prepare('SELECT expected_amount FROM shifts WHERE id = ?').get(closed.id).expected_amount;
  assert.strictEqual(round2(closed.expected_amount - lowered), 4);
  const back = await admin('PUT', `/api/deliveries/${paidShift.data.id}`, { payment: 'cash' });
  assert.strictEqual(back.status, 200, JSON.stringify(back.data));
  assert.strictEqual(db.prepare('SELECT expected_amount FROM shifts WHERE id = ?').get(closed.id).expected_amount, closed.expected_amount, 'le poste clôturé retrouve son argent');
  // 0 or nothing: no trip.
  const none = await admin('POST', '/api/deliveries', { tankId: tank.id, litersOrdered: 1, litersReceived: 1, payment: 'prepaid', tripFee: 0, force: true });
  assert.strictEqual(none.data.trip_expense_id, null);
  // The station's amount, changed in Réglages.
  assert.strictEqual((await admin('PUT', '/api/settings', { deliveryTrip: 20 })).status, 200);
  assert.strictEqual((await admin('GET', '/api/auth/me')).data.settings.deliveryTrip, 20);
});

test('retenues : un mois déjà payé n’en prend plus, « Retenir » va au mois suivant', async () => {
  const crypto = require('node:crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(crypto.createHash('sha256').update(token).digest('hex'), adminId);
  const admin = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { Cookie: `sid=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
  const agent = (await admin('POST', '/api/staff', { name: 'Agent Payé', function: 'Gardien', hiredOn: `${month}-01`, payFrom: month, salary: 50 })).data;
  const client = Number(db.prepare("INSERT INTO customers (type, name) VALUES ('individual', 'Client du mois payé')").run().lastInsertRowid);
  const shift = db.prepare('SELECT id FROM shifts ORDER BY id LIMIT 1').get();
  const nozzle = db.prepare('SELECT n.id, t.product_id FROM nozzles n JOIN tanks t ON t.id = n.tank_id LIMIT 1').get();
  const sale = Number(db.prepare(`INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, staff_id, created_at) VALUES (?, ?, ?, ?, 'credit', 4, 1.5, 6, ?, datetime('now', '-5 days'))`).run(shift.id, client, nozzle.id, nozzle.product_id, agent.id).lastInsertRowid);
  let rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.deductionMonth, month);
  // A salary paid with its voucher (« bon de sortie »), optional; one attached afterwards; both annexed to the payslip.
  const jpeg = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/payments`, { month, amount: 1, source: 'espèces', voucher: 'pas une image' })).status, 400);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/payments`, { month, amount: 30, source: 'espèces', voucher: jpeg })).status, 201);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/payments`, { month, amount: 20, source: 'espèces' })).status, 201);
  // A real photo (about 1 MB once in base64) goes through, as with the rent.
  const big = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(800000, 1)]).toString('base64');
  const bigAdv = await admin('POST', `/api/staff/${agent.id}/advances`, { amount: 1, source: 'espèces', voucher: big });
  assert.strictEqual(bigAdv.status, 201, JSON.stringify(bigAdv.data));
  assert.strictEqual((await admin('DELETE', `/api/staff/${agent.id}/operations/${bigAdv.data.id}`)).status < 300, true);
  // Paid earlier and forgotten: on the pay, never in the cash book.
  const cashBefore = (await admin('GET', '/api/cashbook')).data;
  const before = (await admin('POST', `/api/staff/${agent.id}/payments`, { month, amount: 2, source: 'hors caisse', date: `${month}-01` }));
  assert.strictEqual(before.status, 201, JSON.stringify(before.data));
  assert.strictEqual(before.data.expense_date, `${month}-01`, 'le jour choisi');
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/payments`, { month, amount: 2, source: 'hors caisse', date: '2999-01-01' })).status, 400);
  assert.deepStrictEqual((await admin('GET', '/api/cashbook')).data.balances, cashBefore.balances);
  assert.strictEqual((await admin('DELETE', `/api/staff/${agent.id}/operations/${before.data.id}`)).status < 300, true);
  // An advance too, with its voucher.
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/advances`, { amount: 5, source: 'espèces', reason: 'Transport', voucher: jpeg })).status, 201);
  let pays = (await admin('GET', `/api/staff/${agent.id}`)).data.months.find((x) => x.month === month).payments;
  assert.deepStrictEqual(pays.map((e) => [e.amount, e.voucher]), [[30, 1], [20, 0]]);
  assert.strictEqual((await admin('PUT', `/api/staff/${agent.id}/operations/${pays[1].id}/voucher`, { voucher: jpeg })).status, 200);
  assert.strictEqual((await admin('GET', `/api/expenses/${pays[1].id}/voucher`)).status, 200);
  const slip = await fetch(`${baseUrl}/api/staff/${agent.id}/payslip.pdf?month=${month}`, { headers: { Cookie: `sid=${token}` } });
  const slipText = Buffer.from(await slip.arrayBuffer()).toString('latin1');
  assert.strictEqual((slipText.match(/\/Subtype \/Image/g) || []).length, 3);
  assert.match(slipText, /Bon de sortie/);
  const paid = await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: sale, amount: 6, month });
  assert.strictEqual(paid.data.code, 'month_paid');
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  const [y, m] = month.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  assert.strictEqual(rec.deductionMonth, next);
  assert.strictEqual((await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: sale, amount: 6, month: next })).status, 201);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.months[0].month, next, 'le mois suivant se voit déjà');
  assert.strictEqual(rec.months[0].deducted, 6);
  // Put on the paid month before it was refused: never kept there, it goes to the month still open.
  const sale2 = Number(db.prepare(`INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, staff_id, created_at) VALUES (?, ?, ?, ?, 'credit', 2, 1.5, 3, ?, datetime('now', '-4 days'))`).run(shift.id, client, nozzle.id, nozzle.product_id, agent.id).lastInsertRowid);
  const at2 = db.prepare('SELECT created_at FROM sales WHERE id = ?').get(sale2).created_at;
  db.prepare("INSERT INTO staff_deductions (staff_id, sale_id, source_at, amount, reason, pay_month, manual) VALUES (?, ?, ?, 3, 'retenue', ?, 1)").run(agent.id, sale2, at2, month);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.months[0].deducted, 9);
  assert.strictEqual(rec.months.find((x) => x.month === month).deducted, 0);
  // Marked covered by version 42 after the salary was paid: never kept either, it goes too.
  const sale3 = Number(db.prepare(`INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, staff_id, created_at) VALUES (?, ?, ?, ?, 'credit', 2, 1.5, 3, ?, datetime('now', '-3 days'))`).run(shift.id, client, nozzle.id, nozzle.product_id, agent.id).lastInsertRowid);
  const at3 = db.prepare('SELECT created_at FROM sales WHERE id = ?').get(sale3).created_at;
  db.prepare("INSERT INTO staff_deductions (staff_id, sale_id, source_at, amount, reason, pay_month, manual, covered_at, created_at) VALUES (?, ?, ?, 3, 'retenue', ?, 1, datetime('now', '+1 minute'), datetime('now', '+1 minute'))").run(agent.id, sale3, at3, month);
  rec = (await admin('GET', `/api/staff/${agent.id}`)).data;
  assert.strictEqual(rec.months[0].deducted, 12);
  assert.ok(rec.months[0].deductions.every((d) => !d.covered_at));
  assert.strictEqual(rec.months.find((x) => x.month === month).deducted, 0);
});

test('retenues : un crédit annulé après avoir été retenu ne coûte plus rien à l’agent', async () => {
  const crypto = require('node:crypto');
  const token = crypto.randomBytes(32).toString('base64url');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(crypto.createHash('sha256').update(token).digest('hex'), adminId);
  const admin = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { Cookie: `sid=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Lubumbashi' }).slice(0, 7);
  const agent = (await admin('POST', '/api/staff', { name: 'Agent Annulé', function: 'Gardien', hiredOn: `${month}-01`, payFrom: month, salary: 50 })).data;
  const client = Number(db.prepare("INSERT INTO customers (type, name) VALUES ('individual', 'Client crédit annulé')").run().lastInsertRowid);
  const shift = db.prepare("SELECT id FROM shifts WHERE status = 'open'").get();
  const nozzle = db.prepare('SELECT n.id, t.product_id FROM nozzles n JOIN tanks t ON t.id = n.tank_id LIMIT 1').get();
  const sale = Number(db.prepare(`INSERT INTO sales (shift_id, customer_id, nozzle_id, product_id, kind, liters, unit_price, amount, staff_id) VALUES (?, ?, ?, ?, 'credit', 4, 1.5, 6, ?)`).run(shift.id, client, nozzle.id, nozzle.product_id, agent.id).lastInsertRowid);
  const kept = await admin('POST', `/api/staff/${agent.id}/deductions`, { saleId: sale, amount: 6 });
  assert.strictEqual(kept.status, 201, JSON.stringify(kept.data));
  const deducted = async () => (await admin('GET', `/api/staff/${agent.id}`)).data.months.find((m) => m.month === month).deducted;
  assert.strictEqual(await deducted(), 6);
  assert.strictEqual((await admin('DELETE', `/api/shifts/${shift.id}/sales/${sale}`)).status, 204);
  assert.strictEqual(await deducted(), 0, 'la retenue part avec le crédit');
});

test('caisse : une entrée rembourse des dépenses choisies, la dépense reste et se voit remboursée', async () => {
  const a = (await gerant('POST', '/api/expenses', { category: 'Autre', amount: 250, description: 'Nama Mtg (Roland)', method: 'espèces' })).data;
  const b = (await gerant('POST', '/api/expenses', { category: 'Autre', amount: 50, description: 'Nama Mtg (Mama Awezaye)', method: 'espèces' })).data;
  const list = (await gerant('GET', '/api/cashbook/repayable')).data;
  assert.ok([a.id, b.id].every((id) => list.some((e) => e.id === id)));
  const cashBefore = (await gerant('GET', '/api/cashbook')).data.balances?.cash?.balance;
  const entry = await gerant('POST', '/api/cashbook/movements', { kind: 'autre_entree', account: 'cash', amount: 300, note: 'Paiement Nama', expenseIds: [a.id, b.id] });
  assert.strictEqual(entry.status, 201, JSON.stringify(entry.data));
  assert.strictEqual(entry.data.balances.cash.balance, round2(cashBefore + 300), 'les 300 $ entrent');
  const shown = (await gerant('GET', '/api/expenses')).data.expenses.filter((e) => [a.id, b.id].includes(e.id));
  assert.deepStrictEqual(shown.map((e) => e.repaid?.movement_id), [entry.data.id, entry.data.id], 'les deux dépenses restent, remboursées');
  // Not twice, not by an exit, not kept from an agent once paid back.
  assert.strictEqual((await gerant('POST', '/api/cashbook/movements', { kind: 'autre_entree', account: 'cash', amount: 50, note: 'x', expenseIds: [b.id] })).data.code, 'not_repayable');
  assert.strictEqual((await gerant('POST', '/api/cashbook/movements', { kind: 'autre_sortie', account: 'cash', amount: 50, note: 'x', expenseIds: [a.id] })).status, 400);
  const agent = db.prepare('SELECT id FROM staff LIMIT 1').get();
  if (agent) assert.strictEqual((await gerant('POST', `/api/staff/${agent.id}/deductions`, { expenseId: a.id, amount: 10 })).data.code, 'not_deductible');
  // Changed afterwards: only the first; the entry shows what it pays back.
  assert.deepStrictEqual((await gerant('PUT', `/api/cashbook/movements/${entry.data.id}/expenses`, { expenseIds: [a.id] })).data.expenses, [a.id]);
  const book = (await gerant('GET', '/api/cashbook?account=cash')).data;
  const row = book.movements.find((r) => r.source === 'movement' && r.id === entry.data.id);
  assert.ok(row.label.includes(`rembourse n°${a.id}`), row.label);
  assert.ok((await gerant('GET', '/api/audit?category=caisse')).data.some((x) => x.action === 'cash_repaid_expenses'));
  // The entry removed: the expense is not paid back any more.
  assert.strictEqual((await gerant('DELETE', `/api/cashbook/movements/${entry.data.id}`)).status, 200);
  assert.strictEqual(db.prepare('SELECT repaid_by FROM expenses WHERE id = ?').get(a.id).repaid_by, null);
});
