// The station's rent, paid to the landlord with fuel and cash. The landlord is a customer « Interne »:
// the fuel they take is a credit at the pump price that they never pay, counted here as rent paid;
// the cash paid is every expense « Loyer » of the month. What a month leaves (to pay, or taken
// ahead) is carried to the next.
const { Report, fmt, COLORS } = require('./pdfReport');
const { monthLabel } = require('./payroll');

const RENT = 'Loyer';
const round = (n) => Math.round(n * 100) / 100;
const nextMonth = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

const rentsOf = (db, customerId) => db.prepare('SELECT from_month, amount FROM rents WHERE customer_id = ? ORDER BY from_month').all(customerId);
// The amount in force for a month: the latest from that month or before.
const amountFor = (rents, month) => rents.filter((r) => r.from_month <= month).at(-1)?.amount || 0;

function monthLines(db, customerId, month) {
  const fuel = db
    .prepare(
      `SELECT s.id, s.created_at, s.shift_id, s.liters, s.unit_price, s.amount, p.name AS product_name
       FROM sales s JOIN products p ON p.id = s.product_id
       WHERE s.customer_id = ? AND s.kind = 'credit' AND strftime('%Y-%m', s.created_at, 'localtime') = ?
       ORDER BY s.created_at, s.id`,
    )
    .all(customerId, month);
  const cash = db
    .prepare(
      `SELECT e.id, e.expense_date, e.description, e.beneficiary, e.method, e.shift_id, e.amount,
         EXISTS (SELECT 1 FROM expense_files f WHERE f.expense_id = e.id) AS voucher
       FROM expenses e WHERE e.category = ? AND substr(e.expense_date, 1, 7) = ? ORDER BY e.expense_date, e.id`,
    )
    .all(RENT, month);
  return { fuel, cash };
}

// The month's sheet: rent, what the month before left, the fuel and cash paid, what remains.
function rentSheet(db, customerId, month) {
  const last = rentSheets(db, customerId, month).at(-1);
  return last?.month === month ? last : null;
}
// Every month's sheet from the first rent to `until`, oldest first.
function rentSheets(db, customerId, until) {
  const rents = rentsOf(db, customerId);
  if (!rents.length || until < rents[0].from_month) return [];
  // The fuel taken before the app (their « ancienne dette »): rent paid ahead, from the first month.
  const before = round(db.prepare('SELECT COALESCE(SUM(amount), 0) AS v FROM old_debts WHERE customer_id = ?').get(customerId).v);
  let carried = -before;
  const sheets = [];
  for (let m = rents[0].from_month; m <= until && sheets.length < 600; m = nextMonth(m)) {
    const { fuel, cash } = monthLines(db, customerId, m);
    const fuelTotal = round(fuel.reduce((t, x) => t + x.amount, 0));
    const cashTotal = round(cash.reduce((t, x) => t + x.amount, 0));
    const amount = amountFor(rents, m);
    const net = round(carried + amount - fuelTotal - cashTotal);
    sheets.push({ month: m, first: m === rents[0].from_month, before, amount, carried, fuel, fuelTotal, cash, cashTotal, paid: round(fuelTotal + cashTotal), net });
    carried = net;
  }
  return sheets;
}

// Every month from the first rent to `until`, oldest first: each sheet with what was due (`due` = the
// month's rent + what the month before left), and when the landlord is ahead, how far it goes (`ahead`:
// the months it covers whole, then what is left on the next one).
function rentHistory(db, customerId, until) {
  const rents = rentsOf(db, customerId);
  if (!rents.length) return [];
  return rentSheets(db, customerId, until).map((sheet) => {
    const m = sheet.month;
    let ahead = null;
    if (sheet.net < -0.005) {
      let left = -sheet.net;
      let next = nextMonth(m);
      let coveredUntil = null;
      for (let i = 0; i < 600; i++) {
        const amount = amountFor(rents, next);
        if (amount <= 0 || left < amount - 0.005) break;
        left = round(left - amount);
        coveredUntil = next;
        next = nextMonth(next);
      }
      ahead = { coveredUntil, rest: round(left), restMonth: next };
    }
    return { ...sheet, due: round(sheet.amount + sheet.carried), ahead };
  });
}

const METHOD = { espèces: 'Espèces', 'mobile money': 'Mobile money' };
const cashSource = (e) => (e.shift_id ? `Argent du poste n°${e.shift_id}` : METHOD[e.method] || e.method || 'Espèces');

// The month's « Fiche de paiement du loyer »: the rent, the fuel taken, the cash paid, what remains,
// then each payment's voucher (« bon de sortie ») on a page of its own.
function rentPdf({ landlord, sheet, vouchers = {}, stationName, now }) {
  const month = monthLabel(sheet.month);
  const report = new Report({
    title: `Loyer ${month}`,
    stationName,
    heading: 'Fiche de paiement du loyer',
    subtitle: `${landlord.name}  ·  ${month.charAt(0).toUpperCase()}${month.slice(1)}`,
    now,
  });

  report.section('Loyer');
  report.line('Loyer du mois', fmt.money(sheet.amount), { bold: true });
  if (sheet.carried > 0.005) report.line('Reste du mois d’avant', fmt.money(sheet.carried));
  else if (sheet.carried < -0.005) report.line(sheet.first ? 'Carburant pris avant l’application' : 'Carburant pris en avance le mois d’avant', fmt.money(-sheet.carried));

  report.section('Carburant pris (prix à la pompe)');
  report.table(
    [{ label: 'Date', width: 1.3 }, { label: 'Carburant', width: 1.2 }, { label: 'Litres', align: 'right', width: 1 }, { label: 'Prix', align: 'right', width: 1 }, { label: 'Montant', align: 'right', width: 1 }],
    sheet.fuel.map((f) => [fmt.dateTime(f.created_at), f.product_name, fmt.liters(f.liters), `${fmt.price(f.unit_price)} $`, fmt.money(f.amount)]),
    { totals: sheet.fuel.length > 1 ? [['Total', '', '', '', fmt.money(sheet.fuelTotal)]] : [], empty: 'Aucun carburant pris ce mois.' },
  );

  report.section('Espèces versées');
  report.table(
    [{ label: 'Date', width: 1.2 }, { label: 'D’où', width: 2 }, { label: 'Bon de sortie', width: 1.2 }, { label: 'Montant', align: 'right', width: 1 }],
    sheet.cash.map((e) => [fmt.date(e.expense_date), cashSource(e), e.voucher ? 'En annexe' : '—', fmt.money(e.amount)]),
    { totals: sheet.cash.length > 1 ? [['Total', '', '', fmt.money(sheet.cashTotal)]] : [], empty: 'Aucun versement ce mois.' },
  );

  report.section('Solde');
  report.line('Total payé (carburant + espèces)', fmt.money(sheet.paid));
  if (sheet.net < -0.005) report.line('Carburant pris en plus du loyer, reporté', fmt.money(-sheet.net), { bold: true });
  else report.line('Reste à payer par la station', fmt.money(Math.max(0, sheet.net)), { bold: true, color: sheet.net > 0.005 ? COLORS.BAD : COLORS.INK });

  for (const e of sheet.cash) {
    if (vouchers[e.id]) report.annex(`Bon de sortie · ${fmt.date(e.expense_date)} · ${fmt.money(e.amount)}`, vouchers[e.id]);
  }
  return report.finish();
}

module.exports = { RENT, rentsOf, rentSheet, rentHistory, rentPdf };
