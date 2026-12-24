import { api } from '../api.js';
import { flags, edit } from '../ui.js';
import { h, fmt, pageHeader, table, segmented, kpi, field, button, formDialog, confirmDialog, confirmPayment, actionSheet, toast, todayISO, setContent, nameChips } from '../ui.js';
import { PRESETS, presetRange } from './reports.js';
import { voucherPicker } from '../photo.js';

const METHODS = [
  ['espèces', 'Espèces'],
  ['mobile money', 'Mobile money'],
];

let preset = 'month';
let range = presetRange(preset);

let supplierNames = [];

export async function renderExpenses(page, ctx) {
  supplierNames = ctx.state.settings.supplierNames || [];
  const data = await api.get(`/expenses?from=${range.from}&to=${range.to}`);
  const categories = ctx.state.settings.expenseCategories;
  const reload = () => renderExpenses(page, ctx);

  const from = field({ name: 'from', label: 'Du', type: 'date', value: range.from });
  const to = field({ name: 'to', label: 'Au', type: 'date', value: range.to });
  const onDate = () => {
    preset = null;
    range = { from: from.querySelector('input').value, to: to.querySelector('input').value };
    if (range.from && range.to) reload();
  };
  from.querySelector('input').addEventListener('change', onDate);
  to.querySelector('input').addEventListener('change', onDate);

  const fromTill = data.expenses.filter((e) => e.shift_id);
  const tillTotal = fromTill.reduce((t, e) => t + e.amount, 0);
  const top = data.byCategory[0];

  setContent(page, 
    pageHeader(
      'Dépenses',
      range.from === range.to ? fmt.longDay(range.from) : `Du ${fmt.date(range.from)} au ${fmt.date(range.to)}`,
      h('a', { class: 'btn secondary', href: `/api/expenses?from=${range.from}&to=${range.to}&format=csv` }, 'Exporter (Excel)'),
      edit(button('Nouvelle dépense', () => expenseDialog(null, categories, reload), { iconName: 'plus' })),
      edit(button('Avance à un agent', () => agentAdvanceDialog(reload), { variant: 'secondary' })),
    ),
    h(
      'div',
      { class: 'row no-print', style: 'align-items:flex-end;margin-bottom:24px' },
      segmented(PRESETS, preset, (v) => {
        preset = v;
        range = presetRange(v);
        reload();
      }),
      h('span', { class: 'spacer' }),
      from,
      to,
    ),
    h(
      'div',
      { class: 'grid grid-4' },
      kpi('Total des dépenses', fmt.money(data.total), `${data.expenses.length} dépense${data.expenses.length > 1 ? 's' : ''}`),
      kpi('Premier poste', top ? top.category : '—', top ? fmt.money(top.amount) : 'Aucune dépense', { small: true }),
      kpi('Payées avec la caisse', fmt.money(tillTotal), 'Par les pompistes, pendant leur poste'),
      kpi('Payées par le gérant', fmt.money(data.total - tillTotal), 'Espèces, mobile money'),
    ),
    data.byCategory.length
      ? h('section', { class: 'card section' }, h('div', { class: 'card-header' }, h('div', {}, h('h2', {}, 'Par catégorie'))), categoryBars(data.byCategory))
      : null,
    h(
      'section',
      { class: 'card flush section' },
      h('div', { class: 'card-header' }, h('h2', {}, 'Détail')),
      table(
        [
          { label: 'Date', render: (e) => fmt.date(e.expense_date) },
          { label: 'Catégorie', key: 'category' },
          {
            label: 'Description',
            wrap: true,
            render: (e) =>
              h(
                'div',
                {},
                h('div', {}, `n°${e.id} · ${e.description}`),
                e.beneficiary ? h('div', { class: 'muted small' }, e.beneficiary) : null,
                // Paid back from an agent's pay: who, how much, which month.
                (e.kept || []).map((k) => h('div', { class: 'muted small' }, `Retenue sur ${k.agent} · ${fmt.money(k.amount)} · ${monthName(k.pay_month)}`)),
                // Paid back by a cash entry.
                e.repaid ? h('div', { class: 'muted small' }, `Remboursée le ${fmt.date(e.repaid.at)} · entrée de ${fmt.money(e.repaid.amount)}`) : null,
              ),
          },
          { label: 'Payée', render: (e) => (e.shift_id ? `Caisse, poste n°${e.shift_id}` : `${METHODS.find(([m]) => m === e.method)?.[1] || e.method}`) },
          { label: 'Saisie par', render: (e) => e.user_name || '—' },
          { label: 'Montant', align: 'right', render: (e) => h('strong', {}, fmt.money(e.amount)) },
        ],
        data.expenses,
        {
          empty: 'Aucune dépense sur cette période.',
          onRowClick: (e) => rowActions(e, categories, ctx, reload),
        },
      ),
    ),
  );
}

// Horizontal bars, one hue (magnitude), each value labelled directly.
function categoryBars(rows) {
  const max = Math.max(...rows.map((r) => r.amount), 1);
  return h(
    'div',
    { class: 'hbars', role: 'list' },
    rows.map((r, i) =>
      h(
        'div',
        { class: 'hbar-row', role: 'listitem' },
        h('span', { class: 'hbar-label' }, r.category),
        h('span', { class: 'hbar-track' }, h('span', { class: 'hbar-fill', style: `width:${(r.amount / max) * 100}%;--i:${i}` })),
        h('span', { class: 'hbar-value num' }, fmt.money(r.amount)),
      ),
    ),
  );
}

const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const monthName = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

// What is left to keep on an expense once its deductions are counted.
// The shift's transport (Réglages) is never kept from an agent.
export const leftOn = (e) =>
  (e.client_ref && e.client_ref === `transport-${e.shift_id}`) || e.repaid ? 0 : Math.round((e.amount - (e.kept || []).reduce((t, k) => t + k.amount, 0)) * 100) / 100;

// An expense paid back from an agent's pay: the agent, the amount (what is left on it at most).
export async function deductDialog(e, reload) {
  let agents;
  try {
    agents = (await api.get('/staff')).agents.filter((a) => !a.left_on || a.left_on >= todayISO());
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (!agents.length) return toast('Aucun agent.', 'error');
  const left = leftOn(e);
  const ok = await formDialog({
    title: `Retenue · dépense n°${e.id}`,
    grid: false,
    fields: [
      { name: 'staffId', label: 'Sur qui', type: 'select', required: true, options: [['', 'Choisir…'], ...agents.map((a) => [a.id, a.name])] },
      { name: 'amount', label: 'Montant retenu ($)', type: 'number', step: '0.01', min: '0.01', max: String(left), required: true, value: left.toFixed(2) },
      { name: 'note', label: 'Remarque', placeholder: 'Facultatif' },
    ],
    submitLabel: 'Retenir',
    onSubmit: (d) => api.post(`/staff/${d.staffId}/deductions`, { expenseId: e.id, amount: Number(String(d.amount).replace(',', '.')), note: d.note }),
  });
  if (ok) {
    toast('Retenue enregistrée');
    reload();
  }
}

function rowActions(e, categories, ctx, reload) {
  if (flags.readonly) return e.shift_id ? ctx.navigate(`postes/${e.shift_id}`) : null;
  // Kept from an agent's pay (not an agent's own pay): « Retenir sur un agent »; each deduction leads to its agent.
  const deductions = e.staff_id
    ? []
    : [
        leftOn(e) > 0.005 ? { label: 'Retenir sur un agent', onClick: () => deductDialog(e, reload) } : null,
        ...[...new Map((e.kept || []).map((k) => [k.staff_id, k])).values()].map((k) => ({ label: `Voir ${k.agent}`, onClick: () => ctx.navigate(`agents/${k.staff_id}`) })),
      ];
  if (e.shift_id) {
    actionSheet({
      title: `Dépense n°${e.id} · poste n°${e.shift_id}`,
      actions: [
        { label: `Voir le poste n°${e.shift_id}`, onClick: () => ctx.navigate(`postes/${e.shift_id}`) },
        ...deductions,
      ].filter(Boolean),
    });
    return;
  }
  actionSheet({
    title: `n°${e.id} · ${e.description} · ${fmt.money(e.amount)}`,
    actions: [
      ...deductions,
      // An agent's advance or salary is changed from Agents.
      e.staff_id ? { label: 'Voir l’agent', onClick: () => ctx.navigate(`agents/${e.staff_id}`) } : { label: 'Modifier', onClick: () => expenseDialog(e, categories, reload) },
      {
        label: 'Supprimer',
        destructive: true,
        onClick: async () => {
          if (!(await confirmDialog('Supprimer cette dépense ?', `${e.description} · ${fmt.money(e.amount)}`, { confirmLabel: 'Supprimer', danger: true }))) return;
          try {
            await api.del(`/expenses/${e.id}`);
            toast('Dépense supprimée');
            reload();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      },
    ].filter(Boolean),
  });
}

// Money given to an agent: the reason, the agent, counted as an advance on their pay (Agents).
async function agentAdvanceDialog(reload) {
  let agents;
  try {
    agents = (await api.get('/staff')).agents.filter((a) => !a.left_on || a.left_on >= todayISO());
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (!agents.length) return toast('Aucun agent.', 'error');
  const voucher = voucherPicker();
  const ok = await formDialog({
    title: 'Avance à un agent',
    grid: false,
    fields: [
      { name: 'reason', label: 'Motif', required: true },
      { name: 'staffId', label: 'Donné à', type: 'select', required: true, options: [['', 'Choisir…'], ...agents.map((a) => [a.id, a.name])] },
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true },
      { name: 'date', label: 'Date', type: 'date', value: todayISO(), max: todayISO() },
      { name: 'source', label: 'D’où', type: 'segment', options: [['espèces', 'Caisse'], ['mobile money', 'Mobile money'], ['poste', 'Argent du poste']], value: 'espèces', full: true },
      { type: 'node', name: 'voucher', full: true, node: voucher.node },
    ],
    submitLabel: 'Donner l’avance',
    onSubmit: (d) => api.post(`/staff/${d.staffId}/advances`, { reason: d.reason, amount: Number(d.amount), date: d.date, source: d.source, voucher: voucher.value }),
  });
  if (ok) {
    toast('Avance enregistrée');
    reload();
  }
}

async function expenseDialog(e, categories, reload) {
  const payTo = nameChips(supplierNames);
  const ok = await formDialog({
    title: e ? 'Modifier la dépense' : 'Nouvelle dépense',
    submitLabel: 'Enregistrer',
    fields: [
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', value: e?.amount, required: true },
      { name: 'expenseDate', label: 'Date', type: 'date', value: e?.expense_date || todayISO(), required: true },
      // A category no longer offered (« Salaires » entered before Agents) stays on its expense.
      { name: 'category', label: 'Catégorie', type: 'select', options: [...categories, ...(e && !categories.includes(e.category) ? [e.category] : [])].map((c) => [c, c]), value: e?.category, required: true },
      { name: 'method', label: 'Payée par', type: 'select', options: METHODS, value: e?.method || 'espèces' },
      { name: 'description', label: 'Description', value: e?.description, required: true, full: true, placeholder: 'Ex. : carburant du générateur…' },
      { name: 'beneficiary', label: 'Bénéficiaire', value: e?.beneficiary, placeholder: 'Facultatif', onInput: payTo.onInput },
      payTo.node,
      { name: 'reference', label: 'Référence / n° de reçu', value: e?.reference, placeholder: 'Facultatif' },
    ],
    onSubmit: (d) => confirmPayment((x) => (e ? api.put(`/expenses/${e.id}`, { ...d, ...x }) : api.post('/expenses', { ...d, ...x }))),
  });
  if (ok) {
    toast(e ? 'Dépense modifiée' : 'Dépense enregistrée');
    reload();
  }
}
