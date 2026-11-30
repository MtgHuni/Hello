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
      `SELECT id, expense_date, description, beneficiary, method, shift_id, amount FROM expenses
       WHERE category = ? AND substr(expense_date, 1, 7) = ? ORDER BY expense_date, id`,
    )
    .all(RENT, month);
  return { fuel, cash };
}

// The month's sheet: rent, what the month before left, the fuel and cash paid, what remains.
function rentSheet(db, customerId, month) {
  const rents = rentsOf(db, customerId);
  if (!rents.length || month < rents[0].from_month) return null;
  let carried = 0;
  for (let m = rents[0].from_month; ; m = nextMonth(m)) {
    const { fuel, cash } = monthLines(db, customerId, m);
    const fuelTotal = round(fuel.reduce((t, x) => t + x.amount, 0));
    const cashTotal = round(cash.reduce((t, x) => t + x.amount, 0));
    const amount = amountFor(rents, m);
    const net = round(carried + amount - fuelTotal - cashTotal);
    if (m === month) return { month, amount, carried, fuel, fuelTotal, cash, cashTotal, paid: round(fuelTotal + cashTotal), net };
    carried = net;
  }
}

const METHOD = { espèces: 'Espèces', 'mobile money': 'Mobile money' };
const cashSource = (e) => (e.shift_id ? `Argent du poste n°${e.shift_id}` : METHOD[e.method] || e.method || 'Espèces');
const BLANK = Array(6).fill(['', '', '', '', '']);

// The month's « Fiche de paiement du loyer », or without a sheet the blank one to fill in by hand.
function rentPdf({ landlord, sheet, stationName, now }) {
  const month = sheet ? monthLabel(sheet.month) : null;
  const report = new Report({
    title: sheet ? `Loyer ${month}` : 'Fiche de paiement du loyer',
    stationName,
    heading: 'Fiche de paiement du loyer',
    subtitle: sheet ? `${landlord.name}  ·  ${month.charAt(0).toUpperCase()}${month.slice(1)}` : 'Propriétaire : ........................................   Mois : ....................',
    now,
  });
  const blank = '..............';

  report.section('Loyer');
  report.line('Loyer du mois', sheet ? fmt.money(sheet.amount) : blank, { bold: true });
  if (!sheet) report.line('Reste du mois d’avant (ou pris en avance)', blank);
  else if (sheet.carried > 0.005) report.line('Reste du mois d’avant', fmt.money(sheet.carried));
  else if (sheet.carried < -0.005) report.line('Carburant pris en avance le mois d’avant', fmt.money(-sheet.carried));

  report.section('Carburant pris (prix à la pompe)');
  report.table(
    [{ label: 'Date', width: 1.3 }, { label: 'Carburant', width: 1.2 }, { label: 'Litres', align: 'right', width: 1 }, { label: 'Prix', align: 'right', width: 1 }, { label: 'Montant', align: 'right', width: 1 }],
    sheet ? sheet.fuel.map((f) => [fmt.dateTime(f.created_at), f.product_name, fmt.liters(f.liters), `${fmt.price(f.unit_price)} $`, fmt.money(f.amount)]) : BLANK,
    { totals: sheet ? (sheet.fuel.length > 1 ? [['Total', '', '', '', fmt.money(sheet.fuelTotal)]] : []) : [['Total', '', '', '', '']], empty: 'Aucun carburant pris ce mois.' },
  );

  report.section('Espèces versées');
  report.table(
    [{ label: 'Date', width: 1.3 }, { label: 'D’où', width: 2.2 }, { label: 'Montant', align: 'right', width: 1 }],
    sheet ? sheet.cash.map((e) => [fmt.date(e.expense_date), cashSource(e), fmt.money(e.amount)]) : BLANK.slice(0, 3).map(() => ['', '', '']),
    { totals: sheet ? (sheet.cash.length > 1 ? [['Total', '', fmt.money(sheet.cashTotal)]] : []) : [['Total', '', '']], empty: 'Aucun versement ce mois.' },
  );

  report.section('Solde');
  if (!sheet) {
    report.line('Total payé (carburant + espèces)', blank);
    report.line('Reste à payer par la station', blank, { bold: true });
    report.line('Carburant pris en plus du loyer (reporté)', blank);
  } else {
    report.line('Total payé (carburant + espèces)', fmt.money(sheet.paid));
    if (sheet.net < -0.005) report.line('Carburant pris en plus du loyer, reporté', fmt.money(-sheet.net), { bold: true });
    else report.line('Reste à payer par la station', fmt.money(Math.max(0, sheet.net)), { bold: true, color: sheet.net > 0.005 ? COLORS.BAD : COLORS.INK });
  }

  report.section('Signatures');
  report.line('Le propriétaire', '..............................');
  report.line('Pour la station', '..............................');
  return report.finish();
}

module.exports = { RENT, rentsOf, rentSheet, rentPdf };
