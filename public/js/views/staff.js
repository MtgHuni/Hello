import { api } from '../api.js';
import { h, fmt, flags, edit, adminEdit, canAdmin, pageHeader, cardHeader, kpi, badge, button, table, field, formDialog, confirmDialog, actionSheet, toast, todayISO, setContent, shareButton, buttonRow } from '../ui.js';
import { icon } from '../icons.js';
import { voucherButton, voucherPicker } from '../photo.js';

// Agents: the pay of a month (#/agents) and each agent's record (#/agents/<id>). An advance or a
// salary paid is an expense « Salaires » of the agent (src/routes/staff.js, src/payroll.js).
const FUNCTIONS = ['Pompiste', 'Gérant', 'Caissier', 'Gardien', 'Autre'];
const SOURCES = [
  ['espèces', 'Espèces'],
  ['mobile money', 'Mobile money'],
  ['poste', 'Argent du poste'],
];
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

export const monthLabel = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const addMonths = (m, n) => {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const thisMonth = () => todayISO().slice(0, 7);
// From this month back to the first one, the most recent first.
const monthsFrom = (first) => {
  const list = [];
  for (let m = thisMonth(); m >= first; m = addMonths(m, -1)) list.push(m);
  return list;
};
// A salary paid earlier and not entered: on the pay only, never in the cash book.
const PAY_SOURCES = [...SOURCES, ['hors caisse', 'Déjà payé']];
const sourceLabel = (e) => (e.source === 'poste' ? `Argent du poste n°${e.shift_id}` : e.source === 'hors caisse' ? 'Déjà payé, hors caisse' : SOURCES.find(([v]) => v === e.source)?.[1] || e.source);
const isZero = (n) => Math.abs(n) < 0.005;
// What the month leaves: to pay, paid, or advanced too much; nothing yet before the first day.
function netCell(sheet) {
  if (sheet.net < -0.005) return h('span', { class: 'variance-neg' }, `Avancé ${fmt.money(-sheet.net)}`);
  if (sheet.due > 0.005) return h('strong', {}, fmt.money(sheet.due));
  return sheet.salary.amount || sheet.advances.length || sheet.payments.length ? badge('Payé', 'good') : '—';
}

let shownMonth = null;

export async function renderStaff(page, ctx) {
  const data = await api.get(`/staff${shownMonth ? `?month=${shownMonth}` : ''}`);
  const month = data.month;
  const reload = () => renderStaff(page, ctx);

  const pick = field({ name: 'month', label: 'Mois', type: 'select', value: month, options: monthsFrom(data.firstMonth).map((m) => [m, capital(monthLabel(m))]) });
  pick.querySelector('select').addEventListener('change', (e) => {
    shownMonth = e.target.value;
    reload();
  });

  setContent(
    page,
    pageHeader('Agents', capital(monthLabel(month)), adminEdit(button('Nouvel agent', () => staffDialog(null, ctx), { iconName: 'userPlus' }))),
    h('div', { class: 'row no-print', style: 'margin-bottom:24px' }, pick),
    h(
      'div',
      { class: 'grid grid-4' },
      kpi('Salaires du mois', fmt.money(data.totals.salaries)),
      kpi('Avances', fmt.money(data.totals.advanced)),
      kpi('Payé', fmt.money(data.totals.paid)),
      kpi('Reste à payer', fmt.money(data.totals.net)),
    ),
    h(
      'section',
      { class: 'card section' },
      cardHeader('Paie du mois', `${data.agents.length} agent${data.agents.length > 1 ? 's' : ''}`),
      table(
        [
          { label: 'Agent', render: (a) => h('div', {}, h('strong', {}, a.name), h('div', { class: 'muted' }, a.left_on ? `${a.function} · parti le ${fmt.date(a.left_on)}` : a.function)) },
          { label: 'Net à payer', align: 'right', render: (a) => netCell(a.sheet) },
          { label: 'Salaire', align: 'right', render: (a) => (a.sheet.salary.days < a.sheet.salary.daysInMonth && a.sheet.salary.days ? `${fmt.money(a.sheet.salary.amount)} (${a.sheet.salary.days} j)` : fmt.money(a.sheet.salary.amount)) },
          { label: 'Reste d’avant', align: 'right', render: (a) => (isZero(a.sheet.carried) ? '—' : fmt.signedMoney(a.sheet.carried)) },
          { label: 'Avances', align: 'right', render: (a) => (a.sheet.advanced ? fmt.money(a.sheet.advanced) : '—') },
          { label: 'Payé', align: 'right', render: (a) => (a.sheet.paid ? fmt.money(a.sheet.paid) : '—') },
          { label: 'Retenues', align: 'right', render: (a) => (a.sheet.deducted ? fmt.money(a.sheet.deducted) : '—') },
          {
            label: '',
            align: 'right',
            render: (a) =>
              a.sheet.due > 0.005
                ? edit(button('Payer', (e) => (e.stopPropagation(), payDialog(a, [{ month, due: a.sheet.due }], reload)), { variant: 'secondary' }))
                : null,
          },
        ],
        data.agents,
        { onRowClick: (a) => ctx.navigate(`agents/${a.id}`), empty: 'Aucun agent.' },
      ),
    ),
  );
}

export async function renderStaffDetail(page, ctx) {
  const data = await api.get(`/staff/${ctx.id}`);
  const s = data.staff;
  const reload = () => renderStaffDetail(page, ctx);
  // « Payer » goes to the oldest month still owed, else this month.
  const owed = [...data.months].reverse().filter((m) => m.due > 0.005);

  setContent(
    page,
    h('a', { class: 'back no-print', href: '#/agents' }, icon('back'), 'Agents'),
    pageHeader(
      s.name,
      [s.function, s.phone, s.user_name ? (s.user_name === s.name ? 'a un compte' : `compte ${s.user_name}`) : null].filter(Boolean).join(' · '),
      s.left_on ? badge(`Parti le ${fmt.date(s.left_on)}`, 'warning') : null,
      edit(button('Avance', () => advanceDialog(s, reload), { iconName: 'cash' })),
      edit(button('Payer', () => payDialog(s, (owed.length ? owed : data.months.slice(0, 1)).map((m) => ({ month: m.month, due: m.due })), reload), { variant: 'secondary', iconName: 'wallet' })),
      adminEdit(button('Modifier', () => staffDialog(data, ctx, reload), { variant: 'secondary', iconName: 'edit' })),
    ),
    h(
      'section',
      { class: 'card' },
      cardHeader('Salaire', `${fmt.money(s.salary)} par mois`),
      line('Entré le', fmt.date(s.hired_on)),
      line('Paie depuis', capital(monthLabel(s.pay_from))),
      data.salaries.length > 1 ? data.salaries.map((x) => line(`Dès ${monthLabel(x.from_month)}`, fmt.money(x.amount))) : null,
    ),
    toKeepCard(s, data.toKeep, data.deductionMonth, reload),
    data.months.map((m, i) => monthCard(s, m, i === 0, reload)),
  );
}

const line = (label, value, { total = false, lost = false } = {}) =>
  h('div', { class: `summary-line${total ? ' total' : ''}` }, h('span', {}, label), h('span', { class: `num${lost ? ' variance-neg' : ''}` }, value));

// One month of the agent: salary, what the month before left, each advance and payment, the net.
function monthCard(s, m, current, reload) {
  const operations = [...m.advances, ...m.payments].sort((a, b) => a.expense_date.localeCompare(b.expense_date) || a.id - b.id);
  return h(
    'section',
    { class: 'card section' },
    cardHeader(
      capital(monthLabel(m.month)),
      null,
      // A month paid: its payslip only.
      m.paid > 0.005 && m.due < 0.005 ? null : edit(button('Retenue', () => deductionDialog(s, m.month, reload), { variant: 'secondary', iconName: 'plus' })),
      shareButton(`/api/staff/${s.id}/payslip.pdf?month=${m.month}`, `bulletin-${s.id}-${m.month}.pdf`),
    ),
    line(m.salary.days < m.salary.daysInMonth ? `Salaire du mois (${m.salary.days} j sur ${m.salary.daysInMonth})` : 'Salaire du mois', fmt.money(m.salary.amount)),
    isZero(m.carried) ? null : line(m.carried > 0 ? 'Reste dû du mois d’avant' : 'Avancé en trop le mois d’avant', fmt.signedMoney(m.carried), { lost: m.carried < 0 }),
    // Each advance and payment; touched, it can be cancelled.
    operations.map((e) => {
      const reason = e.pay_kind === 'avance' && e.description?.startsWith('Avance à ') ? e.description.slice(e.description.indexOf(' : ') + 3) : '';
      const row = line(`${e.pay_kind === 'avance' ? 'Avance' : 'Salaire'} du ${fmt.date(e.expense_date)} · ${sourceLabel(e)}${reason ? ` · ${reason}` : ''}${e.voucher ? ' · bon de sortie' : ''}`, fmt.money(-e.amount));
      if (flags.readonly) return row;
      row.classList.add('clickable');
      Object.assign(row, { tabIndex: 0, role: 'button', onclick: () => operationMenu(s, e, reload), onkeydown: (k) => k.key === 'Enter' && operationMenu(s, e, reload) });
      return row;
    }),
    // Kept from the pay, set by hand; touched, it can be removed.
    m.deductions.map((d) => {
      const row = line(d.refund_of ? deductionLabel(d) : `${d.auto ? 'Retenue automatique' : 'Retenue'} · ${deductionLabel(d)}${d.covered_at ? ' · réglé' : ''}`, d.refund_of ? `+${fmt.money(-d.amount)}` : fmt.money(-d.amount));
      const shiftLink = d.shift_id
        ? { label: 'Voir le poste', onClick: () => (location.hash = `#/postes/${d.shift_id}`) }
        : d.expense_id ? { label: 'Voir les dépenses', onClick: () => (location.hash = '#/depenses') } : null;
      const asLink = () => {
        if (!shiftLink) return row;
        row.classList.add('clickable');
        Object.assign(row, { tabIndex: 0, role: 'link', onclick: shiftLink.onClick, onkeydown: (k) => k.key === 'Enter' && shiftLink.onClick() });
        return row;
      };
      if (d.refund_of || flags.readonly) return asLink();
      row.classList.add('clickable');
      // Kept by itself: forgiven, it goes to the next month. Set by hand: removed.
      const forgive = {
        label: 'Pardonner (mois suivant)',
        onClick: async () => {
          if (!(await confirmDialog('Pardonner cette retenue ?', `${deductionLabel(d)} · ${fmt.money(d.amount)}`, { confirmLabel: 'Pardonner' }))) return;
          try {
            await api.post(`/staff/${s.id}/deductions/${d.id}/forgive`);
            toast('Retenue reportée au mois suivant');
            reload();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      };
      if (d.auto && d.covered_at) return asLink();
      const open = () =>
        actionSheet({
          title: `Retenue · ${fmt.money(d.amount)}`,
          actions: [shiftLink, ...(d.auto ? [forgive] : [
            {
              label: 'Retirer',
              destructive: true,
              onClick: async () => {
                if (!(await confirmDialog('Retirer cette retenue ?', `${deductionLabel(d)} · ${fmt.money(d.amount)}`, { confirmLabel: 'Retirer', danger: true }))) return;
                try {
                  await api.del(`/staff/${s.id}/deductions/${d.id}`);
                  toast('Retenue retirée');
                  reload();
                } catch (err) {
                  toast(err.message, 'error');
                }
              },
            },
          ])].filter(Boolean),
        });
      Object.assign(row, { tabIndex: 0, role: 'button', onclick: open, onkeydown: (k) => k.key === 'Enter' && open() });
      return row;
    }),
    m.net < -0.005
      ? line('Avancé en trop', fmt.money(-m.net), { total: true, lost: true })
      : !current && m.due < 0.005 && m.net > 0.005
        ? line('Reporté au mois suivant', fmt.money(m.net), { total: true })
        : line('Net à payer', fmt.money(current ? m.net : m.due), { total: true }),
    activityList(m.activity),
  );
}

// The credits the agent granted, still owed and not kept: « Retenir » puts one on the month still open (the
// amount can be lowered). Those over a month old are kept by themselves.
function toKeepCard(s, list, month, reload) {
  if (!list?.length) return null;
  let stale = false;
  const keep = async (c) => {
    stale = false;
    const ok = await formDialog({
      title: `Retenir · ${c.customer_name}`,
      grid: false,
      fields: [{ name: 'amount', label: 'Montant retenu ($)', type: 'number', step: '0.01', min: '0.01', max: String(c.left), required: true, value: c.left.toFixed(2) }],
      submitLabel: 'Retenir',
      onSubmit: async (d) => {
        try {
          return await api.post(`/staff/${s.id}/deductions`, { saleId: c.id, amount: Number(String(d.amount).replace(',', '.')), month });
        } catch (err) {
          // The list was out of date: shown again as it is now.
          if (err.code === 'not_deductible') stale = true;
          throw err;
        }
      },
    });
    if (ok) toast('Retenue enregistrée');
    if (ok || stale) reload();
  };
  return h(
    'section',
    { class: 'card section' },
    cardHeader('Crédits à retenir', `${list.length} crédit${list.length > 1 ? 's' : ''}`),
    h(
      'ul',
      { class: 'decide-list' },
      list.map((c) =>
        h(
          'li',
          {},
          h(c.shift_id ? 'a' : 'div', { class: 'summary-line', href: c.shift_id ? `#/postes/${c.shift_id}` : null }, h('span', {}, h('strong', {}, c.customer_name), h('span', { class: 'muted' }, ` · ${fmt.date(c.created_at)} · ${c.product_name} ${fmt.liters(c.liters)}`)), h('strong', { class: 'num' }, fmt.money(c.left))),
          edit(buttonRow([button('Retenir', () => keep(c))])),
        ),
      ),
    ),
  );
}

// A deduction: « Crédit de Marie du 12 sept. 2026 », « Dépense « Carton » du 3 oct. 2026 ».
function deductionLabel(d) {
  if (d.refund_of) return `Remboursé : crédit de ${d.customer_name || 'un client'}${d.sale_at ? ` du ${fmt.date(d.sale_at)}` : ''}`;
  const what = d.sale_id
    ? `crédit de ${d.customer_name || 'un client'}${d.sale_at ? ` du ${fmt.date(d.sale_at)}` : ' (annulé)'}`
    : `dépense n°${d.expense_id} ${d.expense_description ? `« ${d.expense_description} »` : '(annulée)'}${d.expense_day ? ` du ${fmt.date(d.expense_day)}` : ''}${d.expense_amount ? ` (${fmt.money(d.expense_amount)})` : ''}`;
  return d.note ? `${what} · ${d.note}` : what;
}

// A deduction set by hand: a credit the agent granted (what the customer still owes on it) or an expense
// they entered, and the amount kept from the month's pay.
async function deductionDialog(s, month, reload) {
  let sources;
  try {
    sources = await api.get(`/staff/${s.id}/deductions/sources`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const options = [
    ...sources.credits.map((c) => [`sale:${c.id}`, `Crédit · ${c.customer_name} · ${fmt.date(c.created_at)} · reste ${fmt.money(c.left)}`, c.left]),
    ...sources.expenses.map((e) => [`expense:${e.id}`, `Dépense n°${e.id} · ${e.description} · ${fmt.date(e.expense_date)} · ${fmt.money(e.amount)}${e.left < e.amount - 0.005 ? ` · reste ${fmt.money(e.left)}` : ''}`, e.left]),
  ];
  if (!options.length) return toast('Rien à retenir.', 'error');
  const left = Object.fromEntries(options.map(([v, , l]) => [v, l]));
  const ok = await formDialog({
    title: `Retenue · ${capital(monthLabel(month))}`,
    grid: false,
    fields: [
      {
        name: 'source',
        label: 'Crédit ou dépense',
        type: 'select',
        required: true,
        options: [['', 'Choisir…'], ...options.map(([v, label]) => [v, label])],
        onInput: (e) => {
          const amount = e.target.form?.elements.amount;
          if (amount && left[e.target.value]) amount.value = left[e.target.value].toFixed(2);
        },
      },
      { name: 'amount', label: 'Montant retenu ($)', type: 'number', step: '0.01', min: '0.01', required: true },
      { name: 'note', label: 'Remarque', placeholder: 'Facultatif' },
    ],
    submitLabel: 'Retenir',
    onSubmit: (d) => {
      const [kind, id] = d.source.split(':');
      return api.post(`/staff/${s.id}/deductions`, { [kind === 'sale' ? 'saleId' : 'expenseId']: Number(id), amount: Number(d.amount), note: d.note, month });
    },
  });
  if (ok) {
    toast('Retenue enregistrée');
    reload();
  }
}

// What the agent did that month: the credits they granted and the expenses they entered, each row to its shift.
function activityList(a) {
  if (!a || !a.credits.length) return null;
  const row = (label, amount, shiftId) =>
    h(shiftId ? 'a' : 'div', { class: 'summary-line', href: shiftId ? `#/postes/${shiftId}` : null }, h('span', {}, label), h('span', { class: 'num' }, fmt.money(amount)));
  const group = (title, rows, total, render) =>
    rows.length ? h('details', { class: 'report-ops' }, h('summary', {}, `${title} (${rows.length}) · ${fmt.money(total)}`), rows.map(render)) : null;
  return h(
    'div',
    { class: 'report-list' },
    group('Crédits accordés', a.credits, a.creditTotal, (c) => row(`${fmt.dateTime(c.created_at)} · ${c.customer_name} · ${c.product_name} ${fmt.liters(c.liters)}${c.kind === 'credit' ? '' : ' · payé'}`, c.amount, c.shift_id)),
  );
}

// The agents to choose from: those of this month's pay still there.
const agentsList = async () => (await api.get('/staff')).agents.filter((a) => !a.left_on || a.left_on >= todayISO());

// Who granted a credit (admin): an agent, or the record of the login that entered it.
export async function creditAgentDialog(sale, reload) {
  const agents = await agentsList();
  const ok = await formDialog({
    title: 'Accordé par',
    fields: [
      {
        name: 'staffId',
        label: 'Agent',
        type: 'select',
        value: sale.staff_id ?? '',
        options: [['', 'L’agent de son compte'], ...agents.map((a) => [a.id, a.name])],
      },
    ],
    onSubmit: (d) => api.put(`/staff/credits/${sale.id}`, { staffId: d.staffId ? Number(d.staffId) : null }),
  });
  if (ok) {
    toast('Agent du crédit enregistré.');
    reload?.();
  }
}

// Touched: its amount corrected, or cancelled.
function operationMenu(s, e, reload) {
  const what = e.pay_kind === 'avance' ? 'l’avance' : 'le paiement';
  actionSheet({
    title: `${e.pay_kind === 'avance' ? 'Avance' : 'Salaire'} · ${fmt.money(e.amount)} · ${fmt.date(e.expense_date)}`,
    actions: [
      e.voucher ? { label: 'Voir le bon de sortie', onClick: () => window.open(`/api/expenses/${e.id}/voucher`, '_blank', 'noopener') } : null,
      { label: e.voucher ? 'Remplacer le bon de sortie' : 'Joindre le bon de sortie', onClick: () => attachVoucher(s, e, reload) },
      { label: 'Corriger le montant', onClick: () => correctOperation(s, e, reload) },
      { label: `Annuler ${what}`, destructive: true, onClick: () => cancelOperation(s, e, reload) },
    ].filter(Boolean),
  });
}

// A salary payment's or advance's voucher taken afterwards: the camera or the phone's photos.
function attachVoucher(s, e, reload) {
  const btn = voucherButton('', async (base64) => {
    await api.put(`/staff/${s.id}/operations/${e.id}/voucher`, { voucher: base64 });
    toast('Bon de sortie joint');
    reload();
  });
  btn.click();
}

async function correctOperation(s, e, reload) {
  const ok = await formDialog({
    title: e.pay_kind === 'avance' ? 'Corriger l’avance' : 'Corriger le paiement',
    fields: [{ name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: e.amount }],
    onSubmit: (d) => api.put(`/staff/${s.id}/operations/${e.id}`, { amount: Number(d.amount) }),
  });
  if (ok) {
    toast('Montant corrigé.');
    reload();
  }
}

async function cancelOperation(s, e, reload) {
  const what = e.pay_kind === 'avance' ? 'l’avance' : 'le paiement';
  if (!(await confirmDialog(`Annuler ${what} ?`, `${fmt.money(e.amount)} · ${fmt.date(e.expense_date)} · ${sourceLabel(e)}`, { confirmLabel: `Annuler ${what}`, danger: true }))) return;
  try {
    await api.del(`/staff/${s.id}/operations/${e.id}`);
    toast(e.pay_kind === 'avance' ? 'Avance annulée.' : 'Paiement annulé.');
    reload();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function advanceDialog(s, reload) {
  const voucher = voucherPicker();
  const ok = await formDialog({
    title: `Avance — ${s.name}`,
    fields: [
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true },
      { name: 'reason', label: 'Motif', placeholder: 'Facultatif' },
      { name: 'date', label: 'Date', type: 'date', value: todayISO(), max: todayISO() },
      { name: 'source', label: 'D’où', type: 'segment', options: SOURCES, value: 'espèces', full: true },
      { type: 'node', name: 'voucher', full: true, node: voucher.node },
    ],
    submitLabel: 'Donner l’avance',
    onSubmit: (d) => api.post(`/staff/${s.id}/advances`, { reason: d.reason, date: d.date, source: d.source, amount: Number(d.amount), voucher: voucher.value }),
  });
  if (ok) {
    toast('Avance enregistrée.');
    reload();
  }
}

// months: [{ month, due }], the first proposed; the amount follows the month chosen.
async function payDialog(s, months, reload) {
  const netOf = (m) => months.find((x) => x.month === m)?.due || 0;
  // The voucher (« bon de sortie »), when there is one.
  const voucher = voucherPicker();
  const ok = await formDialog({
    title: `Payer — ${s.name}`,
    fields: [
      {
        name: 'month',
        label: 'Mois',
        type: 'select',
        value: months[0].month,
        options: months.map((x) => [x.month, capital(monthLabel(x.month))]),
        onInput: (e) => {
          e.target.form.elements.amount.value = netOf(e.target.value) || '';
        },
      },
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: netOf(months[0].month) || '' },
      { name: 'date', label: 'Date', type: 'date', value: todayISO(), max: todayISO() },
      { name: 'source', label: 'D’où', type: 'segment', options: PAY_SOURCES, value: 'espèces', full: true },
      { type: 'node', name: 'voucher', full: true, node: voucher.node },
    ],
    submitLabel: 'Payer',
    onSubmit: (d) => api.post(`/staff/${s.id}/payments`, { month: d.month, date: d.date, source: d.source, amount: Number(d.amount), voucher: voucher.value }),
  });
  if (ok) {
    toast('Paiement enregistré.');
    reload();
  }
}

// Created by the admin (data null), or changed: the record, its login, a new salary from a month.
async function staffDialog(data, ctx, reload) {
  const s = data?.staff;
  const users = (await api.get('/users')).filter((u) => u.active || u.id === s?.user_id);
  const ok = await formDialog({
    title: s ? `Modifier — ${s.name}` : 'Nouvel agent',
    fields: [
      { name: 'name', label: 'Nom', value: s?.name, required: true },
      { name: 'phone', label: 'Téléphone', type: 'tel', value: s?.phone || '' },
      { name: 'function', label: 'Fonction', type: 'select', value: s?.function || 'Pompiste', options: FUNCTIONS.map((f) => [f, f]) },
      { name: 'hiredOn', label: 'Date d’entrée', type: 'date', value: s?.hired_on || todayISO(), required: true },
      { name: 'salary', label: s ? 'Nouveau salaire ($ par mois)' : 'Salaire ($ par mois)', type: 'number', step: '0.01', min: '0', value: s?.salary ?? '', required: !s },
      s
        ? { name: 'salaryFrom', label: 'Nouveau salaire dès', type: 'month', value: thisMonth(), min: s.pay_from }
        : { name: 'payFrom', label: 'Paie depuis', type: 'month', value: thisMonth(), max: thisMonth() },
      { name: 'userId', label: 'Compte de connexion', type: 'select', value: s?.user_id ?? '', options: [['', 'Aucun'], ...users.map((u) => [u.id, u.name])] },
      s ? { name: 'leftOn', label: 'Date de départ', type: 'date', value: s.left_on || '' } : null,
    ].filter(Boolean),
    onSubmit: (d) => {
      const body = { ...d, userId: d.userId ? Number(d.userId) : null, salary: d.salary === '' || d.salary == null ? undefined : Number(d.salary) };
      if (s) {
        if (body.salary === s.salary && body.salaryFrom === thisMonth()) delete body.salary;
        if (body.salary === undefined) delete body.salaryFrom;
        body.leftOn = d.leftOn || null;
        return api.put(`/staff/${s.id}`, body);
      }
      return api.post('/staff', body);
    },
  });
  if (!ok) return;
  toast(s ? 'Fiche enregistrée.' : 'Agent ajouté.');
  if (s) reload();
  else ctx.navigate(`agents/${ok.id}`);
}
