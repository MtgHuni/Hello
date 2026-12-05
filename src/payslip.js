// An agent's payslip for a month (Agents → the agent → the month's « Partager »): the salary, what the
// month before left, each advance and each payment, what remains, then the credits the agent granted
// and the expenses they entered that month.
const { Report, fmt, COLORS } = require('./pdfReport');
const { monthLabel } = require('./payroll');
const { deductionLabel } = require('./deductions');

const SOURCE = { espèces: 'Espèces', 'mobile money': 'Mobile money', 'hors caisse': 'Déjà payé, hors caisse' };
const sourceLabel = (e) => (e.source === 'poste' ? `Argent du poste n°${e.shift_id}` : SOURCE[e.source] || e.source);

const advanceReason = (e) => (e.description?.startsWith('Avance à ') ? e.description.slice(e.description.indexOf(' : ') + 3) : '');

function payslipPdf({ staff, sheet, activity, vouchers = {}, stationName, now }) {
  const month = monthLabel(sheet.month);
  const report = new Report({
    title: `Bulletin de paie ${month}`,
    stationName,
    heading: 'Bulletin de paie',
    subtitle: `${staff.name}  ·  ${staff.function}  ·  ${month.charAt(0).toUpperCase()}${month.slice(1)}`,
    now,
  });
  const s = sheet.salary;

  report.section('Salaire');
  report.line('Salaire mensuel', fmt.money(s.base));
  if (s.days < s.daysInMonth) report.line('Jours comptés', `${s.days} sur ${s.daysInMonth}`);
  report.line('Salaire du mois', fmt.money(s.amount), { bold: true });
  if (sheet.carried > 0.005) report.line('Reste dû du mois d’avant', fmt.money(sheet.carried));
  if (sheet.carried < -0.005) report.line('Avancé en trop le mois d’avant', fmt.money(-sheet.carried), { color: COLORS.BAD });

  // An advance's reason: what follows « Avance à <agent> : » (money given to the agent for something).
  report.section('Avances');
  report.table(
    [{ label: 'Date', width: 1 }, { label: 'Motif', width: 2.4 }, { label: 'D’où', width: 1.6 }, { label: 'Bon de sortie', width: 1 }, { label: 'Montant', align: 'right', width: 1 }],
    sheet.advances.map((e) => [fmt.date(e.expense_date), advanceReason(e) || '—', sourceLabel(e), e.voucher ? 'En annexe' : '—', fmt.money(e.amount)]),
    { totals: sheet.advances.length > 1 ? [['Total', '', '', '', fmt.money(sheet.advanced)]] : [], empty: 'Aucune avance ce mois.' },
  );
  report.section('Paiements');
  report.table(
    [{ label: 'Date', width: 1 }, { label: 'D’où', width: 2 }, { label: 'Bon de sortie', width: 1 }, { label: 'Montant', align: 'right', width: 1 }],
    sheet.payments.map((e) => [fmt.date(e.expense_date), sourceLabel(e), e.voucher ? 'En annexe' : '—', fmt.money(e.amount)]),
    { totals: sheet.payments.length > 1 ? [['Total', '', '', fmt.money(sheet.paid)]] : [], empty: 'Aucun paiement ce mois.' },
  );

  if (sheet.deductions.length) {
    report.section('Retenues');
    report.table(
      [{ label: 'Retenue', width: 3 }, { label: 'État', width: 1 }, { label: 'Montant', align: 'right', width: 1 }],
      // Settled: the salary of the month was paid, the agent covered the credit; the customer paying it back
      // gives the money back to the agent (+).
      sheet.deductions.map((d) => [deductionLabel(d, fmt.date), d.refund_of ? 'Payé par le client' : d.expense_id ? 'Dépense remboursée' : d.covered_at ? 'Réglé' : 'À régler', d.refund_of ? `+${fmt.money(-d.amount)}` : fmt.money(d.amount)]),
      { totals: sheet.deductions.length > 1 ? [['Total', '', fmt.money(sheet.deducted)]] : [] },
    );
  }

  report.section('Reste');
  report.line('Payé pour ce mois', fmt.money(sheet.advanced + sheet.paid));
  if (sheet.net < -0.005) report.line('Avancé en trop', fmt.money(-sheet.net), { bold: true, color: COLORS.BAD });
  // A rest paid with the next month is not owed any more.
  else if (sheet.due < 0.005 && sheet.net > 0.005) report.line('Reporté au mois suivant', fmt.money(sheet.net), { bold: true });
  else report.line('Reste à payer', fmt.money(sheet.due), { bold: true, color: sheet.due > 0.005 ? COLORS.BAD : COLORS.INK });

  // What the agent did that month, as on their record: the credits granted.
  if (activity) {
    report.section('Crédits accordés');
    report.table(
      [{ label: 'Date', width: 1.2 }, { label: 'Client', width: 2 }, { label: 'Carburant', width: 1.4 }, { label: 'Poste', width: 0.7 }, { label: 'Montant', align: 'right', width: 1 }],
      activity.credits.map((c) => [fmt.dateTime(c.created_at), `${c.customer_name}${c.kind === 'credit' ? '' : ' (payé)'}`, `${c.product_name} ${fmt.liters(c.liters)}`, c.shift_id ? `n°${c.shift_id}` : '—', fmt.money(c.amount)]),
      { totals: activity.credits.length > 1 ? [['Total', `${activity.credits.length} crédits`, '', '', fmt.money(activity.creditTotal)]] : [], empty: 'Aucun crédit accordé ce mois.' },
    );
  }
  // Each advance's and salary payment's voucher on a page of its own.
  for (const e of [...sheet.advances, ...sheet.payments]) if (vouchers[e.id]) report.annex(`Bon de sortie · ${e.pay_kind === 'avance' ? 'avance' : 'salaire'} · ${fmt.date(e.expense_date)} · ${fmt.money(e.amount)}`, vouchers[e.id]);
  return report.finish();
}

module.exports = { payslipPdf, advanceReason };
