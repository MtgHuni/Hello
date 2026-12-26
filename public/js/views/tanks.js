import { api } from '../api.js';
import { withMeterPhoto } from '../photo.js';
import { icon } from '../icons.js';
import { flags, edit, adminEdit, canAdmin } from '../ui.js';
import { h, fmt, pageHeader, cardHeader, table, segmented, tankGauge, button, formDialog, confirmDialog, actionSheet, openDialog, confirmPayment, field, toast, badge, setContent, nameChips } from '../ui.js';

let tab = 'deliveries';

// A delivery on credit: paid, what is left, or nothing paid yet (a supplier's payments settle its oldest deliveries first).
const creditBadge = (d) => {
  const paid = d.paid || 0;
  if (paid >= d.amount - 0.005) return badge('Payée', 'good');
  if (paid > 0.005) return badge(`Reste ${fmt.money(d.amount - paid)}`, 'warning');
  return badge('À crédit', 'warning');
};

// A delivery or a dip asks the meters: with the station closed for the night, the opening comes first.
const whenOpen = (what, open) => async () => {
  const { stationClosed } = await api.get('/stock/status');
  if (stationClosed) return toast(`La station est fermée : faites d’abord l’ouverture, puis ${what}.`, 'error');
  return open();
};

export async function renderTanks(page, ctx) {
  const [tanks, products, deliveries, dips, sup, meters] = await Promise.all([api.get('/tanks'), api.get('/products'), api.get('/deliveries'), api.get('/dips'), api.get('/suppliers'), api.get('/stock/meters')]);
  const tol = ctx.state.settings.stockTolerance;
  const active = tanks.filter((t) => t.active);
  const reload = () => renderTanks(page, ctx);
  const lastDips = new Set(active.map((t) => dips.find((d) => d.tank_id === t.id)?.id).filter(Boolean));

  setContent(page, 
    pageHeader(
      'Cuves',
      null,
      edit(button('Jaugeage', whenOpen('le jaugeage', () => dipDialog(active, meters, reload)), { variant: 'secondary', iconName: 'ruler' })),
      edit(button('Livraison', whenOpen('la livraison', () => deliveryDialog(active, sup.names, meters, reload, ctx.state.settings)), { iconName: 'truck' })),
    ),
    h(
      'div',
      { class: 'grid grid-2' },
      tanks.map((t) =>
        h(
          'section',
          { class: 'card stack' },
          tankGauge(t),
          h(
            'div',
            { class: 'row between small' },
            h(
              'span',
              { class: 'muted' },
              t.last_dip_at ? ['Dernier jaugeage ', fmt.dateTime(t.last_dip_at), ' · écart ', h('span', { class: Math.abs(t.last_dip_variance) > tol ? 'variance-neg' : '' }, `${t.last_dip_variance > 0 ? '+' : ''}${fmt.liters(t.last_dip_variance)}`)] : 'Aucun jaugeage',
            ),
            h('span', { class: 'row' }, t.active ? null : badge('Désactivée'), edit(button('Modifier', () => tankDialog(products, t, reload), { variant: 'ghost sm' }))),
          ),
        ),
      ),
      edit(h(
        'button',
        { class: 'card empty no-print add-tile', onClick: () => tankDialog(products, null, reload) },
        icon('plus'),
        'Ajouter une cuve',
      )),
    ),
    suppliersCard(sup, reload),
    tripsCard(deliveries.filter((d) => d.trip_owed > 0), reload),
    h(
      'section',
      { class: 'card flush section' },
      h(
        'div',
        { class: 'card-header' },
        segmented(
          [
            ['deliveries', 'Livraisons'],
            ['dips', 'Jaugeages'],
          ],
          tab,
          (v) => {
            tab = v;
            reload();
          },
        ),
      ),
      tab === 'deliveries'
        ? table(
            [
              { label: 'Date', render: (d) => fmt.dateTime(d.created_at) },
              { label: 'Cuve', key: 'tank_name' },
              { label: 'Fournisseur', render: (d) => d.supplier || '—' },
              { label: 'Bon', render: (d) => d.reference || '—' },
              { label: 'Reçu', align: 'right', render: (d) => fmt.liters(d.liters_received) },
              {
                label: 'Manquant',
                align: 'right',
                render: (d) => {
                  const diff = d.liters_received - d.liters_ordered;
                  return diff < 0 ? h('span', { class: 'variance-neg' }, fmt.liters(diff)) : '—';
                },
              },
              { label: 'Montant', align: 'right', render: (d) => (d.amount ? fmt.money(d.amount) : d.unit_cost ? fmt.money(d.unit_cost * d.liters_received) : '—') },
              { label: 'Paiement', render: (d) => (d.payment === 'credit' ? creditBadge(d) : d.payment === 'prepaid' ? 'Déjà payée' : d.payment === 'shift' ? 'Argent du poste' : d.payment === 'cash' ? 'Caisse' : '—') },
              { label: 'Course', align: 'right', render: (d) => (d.trip_owed ? h('span', { class: 'variance-neg' }, `${fmt.money(d.trip_owed)} à crédit`) : d.trip_amount ? fmt.money(d.trip_amount) : '—') },
            ],
            deliveries,
            { empty: 'Aucune livraison enregistrée.', onRowClick: flags.readonly ? undefined : (d) => deliveryEditDialog(d, active, sup.names, reload) },
          )
        : table(
            [
              { label: 'Date', render: (d) => fmt.dateTime(d.created_at) },
              { label: 'Cuve', key: 'tank_name' },
              { label: 'Stock théorique', align: 'right', render: (d) => fmt.liters(d.book_stock) },
              { label: 'Mesuré', align: 'right', render: (d) => fmt.liters(d.measured) },
              {
                label: 'Écart',
                align: 'right',
                render: (d) => {
                  const bad = Math.abs(d.variance) > tol;
                  return h('span', { class: bad ? 'variance-neg' : '', title: bad ? 'Hors tolérance' : null }, `${d.variance > 0 ? '+' : ''}${fmt.liters(d.variance)}`);
                },
              },
              { label: 'Par', render: (d) => d.user_name || '—' },
              { label: 'Note', wrap: true, render: (d) => d.note || '' },
            ],
            dips,
            // The last dip of a tank, done wrongly, is cancelled.
            { empty: 'Aucun jaugeage enregistré.', onRowClick: flags.readonly ? undefined : (d) => cancelDip(d, reload), canClick: (d) => lastDips.has(d.id) },
          ),
    ),
  );
}

const PAYMENTS = [['cash', 'Caisse'], ['shift', 'Argent du poste'], ['credit', 'À crédit'], ['prepaid', 'Déjà payée']];
const tankOptions = (tanks) => tanks.map((t) => [t.id, `${t.name} (${t.product_name})`]);

// While the shift is open, the index of each nozzle fed by the tank, read at the same moment:
// the fuel sold since the opening comes off the stock, so the tank never shows more than it holds.
function meterFields(meters) {
  const host = h('div', { class: 'stack full' });
  const show = (tankId) =>
    setContent(
      host,
      meters
        .filter((m) => m.tankId === Number(tankId))
        .map((m) =>
          withMeterPhoto(
            field({ name: `meter-${m.nozzleId}`, label: `Index ${m.label} maintenant`, type: 'number', step: '0.01', min: String(m.latest), required: true, hint: `Dernier relevé : ${fmt.number(m.latest)}` }),
            { product: m.label, last: m.latest },
          ),
        ),
    );
  const read = (form) => meters.filter((m) => form.elements[`meter-${m.nozzleId}`]).map((m) => ({ nozzleId: m.nozzleId, meter: Number(form.elements[`meter-${m.nozzleId}`].value) }));
  return { host, show, read };
}

// Paid with the shift's money: a part may come from the till (2026-12-26, the user's request). The line shows
// both parts; a field shown only for « Argent du poste ».
function tillSplit(initial, initialTotal = 0, shift = false) {
  const line = h('p', { class: 'hint-line full', hidden: !(shift && initial) }, shift && initial ? `Argent du poste : ${fmt.money(Math.max(0, initialTotal - initial))} · Caisse : ${fmt.money(initial)}` : '');
  const node = field({ name: 'tillPart', label: 'Dont caisse ($)', type: 'number', step: '0.01', min: '0', value: initial ?? '', full: true, hidden: true });
  const show = (form) => {
    const shift = form.elements.payment.value === 'shift';
    node.hidden = !shift;
    const total = Number(form.elements.amount?.value) || (Number(form.elements.litersReceived.value) || 0) * (Number(form.elements.unitCost.value) || 0);
    const till = Number(form.elements.tillPart.value) || 0;
    line.hidden = !shift || !till;
    line.textContent = shift && till ? `Argent du poste : ${fmt.money(Math.max(0, total - till))} · Caisse : ${fmt.money(till)}` : '';
  };
  node.querySelector('input').addEventListener('input', (e) => show(e.target.form));
  return { node, line, show, value: (form) => (form.elements.payment.value === 'shift' ? form.elements.tillPart.value : '') };
}

const TRIP_SOURCES = [
  ['poste', 'Argent du poste'],
  ['espèces', 'Caisse'],
  ['mobile money', 'Mobile money'],
];
// The trip on credit, like a delivery's payment: owed until paid.
const TRIP_CHOICES = [...TRIP_SOURCES, ['credit', 'À crédit']];

// A trip owed, paid now.
async function payTripDialog(d, reload) {
  const ok = await formDialog({
    title: `Course · livraison n°${d.id}`,
    grid: false,
    fields: [{ name: 'source', label: `${fmt.money(d.trip_owed)} payée avec`, type: 'segment', full: true, options: TRIP_SOURCES, value: 'poste' }],
    submitLabel: 'Payer la course',
    onSubmit: (v) => api.post(`/deliveries/${d.id}/trip`, { source: v.source }),
  });
  if (ok) {
    toast('Course payée');
    reload();
  }
}
async function deliveryDialog(tanks, supplierNames, meters, reload, settings = {}) {
  if (!tanks.length) return toast('Ajoutez d’abord une cuve.', 'error');
  const named = nameChips(supplierNames);
  const index = meterFields(meters);
  index.show(tanks[0].id);
  const total = h('p', { class: 'hint-line full' });
  const split = tillSplit();
  // Paid on the spot: out of the cash book. On credit: a debt to the supplier (supplier and amount required).
  const update = (e) => {
    const form = e.target.form;
    const credit = form.elements.payment.value === 'credit';
    form.elements.supplier.required = credit || form.elements.payment.value === 'shift';
    const received = Number(form.elements.litersReceived.value) || 0;
    const cost = Number(form.elements.unitCost.value) || 0;
    total.textContent = received && cost ? `Montant : ${fmt.money(received * cost)}${credit ? ' dû au fournisseur' : form.elements.payment.value === 'prepaid' ? ' déjà payé' : ' payé maintenant'}` : '';
    split.show(form);
  };
  const ok = await formDialog({
    title: 'Enregistrer une livraison',
    fields: [
      { name: 'tankId', label: 'Cuve', type: 'select', options: tankOptions(tanks), required: true, full: true, onInput: (e) => index.show(e.target.value) },
      { name: 'meters', type: 'node', node: index.host },
      { name: 'litersOrdered', label: 'Litres commandés (bon)', type: 'number', step: '0.01', min: '0', required: true },
      { name: 'litersReceived', label: 'Litres reçus (mesurés)', type: 'number', step: '0.01', min: '0', required: true, onInput: update },
      { name: 'supplier', label: 'Fournisseur', onInput: named.onInput },
      named.node,
      { name: 'reference', label: 'N° du bon de livraison' },
      { name: 'unitCost', label: 'Prix d’achat ($/L)', type: 'number', step: '0.001', min: '0', onInput: update },
      { name: 'payment', label: 'Paiement', type: 'segment', full: true, options: PAYMENTS, onInput: update },
      { name: 'tillRow', type: 'node', node: split.node },
      { name: 'split', type: 'node', node: split.line },
      { name: 'total', type: 'node', node: total },
      // The tanker driver's trip, paid with every delivery (the station's amount, 0: none).
      { name: 'tripFee', label: 'Course du ravitailleur ($)', type: 'number', step: '0.01', min: '0', value: settings.deliveryTrip ?? 15 },
      { name: 'tripSource', label: 'Course payée avec', type: 'segment', full: true, options: TRIP_CHOICES, value: 'poste' },
    ],
    onSubmit: async (d, form) => {
      if (d.payment === 'credit' && !d.unitCost) throw new Error('Indiquez le prix d’achat : c’est ce que la station devra au fournisseur.');
      if (d.payment === 'shift' && !d.supplier) throw new Error('Indiquez le fournisseur payé avec l’argent du poste.');
      if (d.payment === 'shift' && !d.unitCost) throw new Error('Indiquez le prix d’achat : c’est ce qui sort de l’argent du poste.');
      const body = { ...d, tankId: Number(d.tankId), meters: index.read(form), tillPart: split.value(form) };
      try {
        return await api.post('/deliveries', body);
      } catch (err) {
        if (err.code !== 'over_capacity') throw err;
        if (!(await confirmDialog('Dépasser la capacité ?', err.message, { confirmLabel: 'Enregistrer quand même', danger: true }))) throw new Error('Livraison non enregistrée.');
        return api.post('/deliveries', { ...body, force: true });
      }
    },
  });
  if (ok) {
    toast('Livraison enregistrée.');
    reload();
  }
}

// The payment of a delivery, corrected afterwards: the litres stay, they made the stock.
function cancelDip(d, reload) {
  actionSheet({
    title: `Jaugeage du ${fmt.dateTime(d.created_at)} · ${d.tank_name} · ${fmt.liters(d.measured)}`,
    actions: [
      {
        label: 'Annuler ce jaugeage',
        destructive: true,
        onClick: async () => {
          if (!(await confirmDialog('Annuler ce jaugeage ?', `${d.tank_name} · ${fmt.liters(d.measured)} mesurés · écart ${d.variance > 0 ? '+' : ''}${fmt.liters(d.variance)}`, { confirmLabel: 'Annuler le jaugeage', danger: true }))) return;
          try {
            await api.del(`/dips/${d.id}`);
            toast('Jaugeage annulé.');
            reload();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      },
    ],
  });
}

// Every detail of a delivery, corrected: the stock follows the litres.
async function deliveryEditDialog(d, tanks, supplierNames, reload) {
  const named = nameChips(supplierNames);
  const options = tankOptions(tanks.some((t) => t.id === d.tank_id) ? tanks : [...tanks, { id: d.tank_id, name: d.tank_name, product_name: d.product_name }]);
  const split = tillSplit(d.till_part, d.amount, d.payment === 'shift');
  split.node.hidden = d.payment !== 'shift';
  const ok = await formDialog({
    title: `Livraison du ${fmt.date(d.created_at)}`,
    fields: [
      { name: 'tankId', label: 'Cuve', type: 'select', options, value: d.tank_id, required: true, full: true },
      { name: 'litersOrdered', label: 'Litres commandés (bon)', type: 'number', step: '0.01', min: '0.01', value: d.liters_ordered, required: true },
      { name: 'litersReceived', label: 'Litres reçus (mesurés)', type: 'number', step: '0.01', min: '0.01', value: d.liters_received, required: true },
      { name: 'supplier', label: 'Fournisseur', value: d.supplier || '', onInput: named.onInput },
      named.node,
      { name: 'reference', label: 'N° du bon de livraison', value: d.reference || '' },
      { name: 'unitCost', label: 'Prix d’achat ($/L)', type: 'number', step: '0.001', min: '0', value: d.unit_cost ?? '' },
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0', value: d.amount ?? '', onInput: (e) => split.show(e.target.form) },
      { name: 'payment', label: 'Paiement', type: 'segment', full: true, options: PAYMENTS, value: d.payment || 'cash', onInput: (e) => split.show(e.target.form) },
      { name: 'tillRow', type: 'node', node: split.node },
      { name: 'split', type: 'node', node: split.line },
      { name: 'tripFee', label: 'Course du ravitailleur ($)', type: 'number', step: '0.01', min: '0', value: d.trip_amount ?? d.trip_owed ?? 0 },
      { name: 'tripSource', label: 'Course payée avec', type: 'segment', full: true, options: TRIP_CHOICES, value: d.trip_source || 'poste' },
    ],
    onSubmit: async (v, form) => {
      const body = { ...v, tankId: Number(v.tankId), tillPart: split.value(form) };
      try {
        return await api.put(`/deliveries/${d.id}`, body);
      } catch (err) {
        if (err.code !== 'over_capacity') throw err;
        if (!(await confirmDialog('Dépasser la capacité ?', err.message, { confirmLabel: 'Corriger quand même', danger: true }))) throw new Error('Livraison non corrigée.');
        return api.put(`/deliveries/${d.id}`, { ...body, force: true });
      }
    },
  });
  if (ok) {
    toast('Livraison corrigée.');
    reload();
  }
}

// The suppliers with their contacts, what the station owes them (deliveries on credit), and their payment.
// Touching a row pays the supplier, or lets the admin change its record (name, phone, e-mail).
// The tanker driver's trips paid later: owed until « Payer » (only when there are some).
function tripsCard(owed, reload) {
  if (!owed.length) return null;
  return h(
    'section',
    { class: 'card flush section' },
    cardHeader('Courses du ravitailleur', `${fmt.money(owed.reduce((t, d) => t + d.trip_owed, 0))} à crédit`),
    table(
      [
        { label: 'Date', render: (d) => fmt.dateTime(d.created_at) },
        { label: 'Livraison', render: (d) => `n°${d.id} · ${d.tank_name}${d.supplier ? ` · ${d.supplier}` : ''}` },
        { label: 'À payer', align: 'right', render: (d) => h('strong', { class: 'variance-neg' }, fmt.money(d.trip_owed)) },
      ],
      owed,
      { onRowClick: flags.readonly ? undefined : (d) => payTripDialog(d, reload) },
    ),
  );
}

function suppliersCard(sup, reload) {
  const list = sup.suppliers;
  if (!list.length && !canAdmin()) return null;
  const total = list.reduce((t, s) => t + Math.max(0, s.balance), 0);
  const owing = list.filter((s) => s.balance > 0);
  const contacts = (s) => [s.phone, s.email].filter(Boolean).join(' · ');
  const touch = (s) => {
    const actions = [
      { label: 'Voir le détail', onClick: () => supplierDetailDialog(s, reload) },
      s.balance > 0 ? { label: `Payer ${s.name}`, onClick: () => supplierPaymentDialog(owing, s, reload) } : null,
      canAdmin() && s.id ? { label: 'Modifier la fiche', onClick: () => supplierDialog(s, reload) } : null,
    ].filter(Boolean);
    if (actions.length === 1) actions[0].onClick();
    else if (actions.length) actionSheet({ title: s.name, actions });
  };
  return h(
    'section',
    { class: 'card flush section' },
    cardHeader(
      'Fournisseurs',
      total ? `${fmt.money(total)} à payer pour des livraisons à crédit` : 'Rien à payer',
      owing.length ? edit(button('Payer', () => supplierPaymentDialog(owing, null, reload), { variant: 'secondary sm', iconName: 'cash' })) : null,
      adminEdit(button('Ajouter', () => supplierDialog(null, reload), { variant: 'secondary sm', iconName: 'plus' })),
    ),
    table(
      [
        { label: 'Fournisseur', wrap: true, render: (s) => [h('strong', {}, s.name), contacts(s) ? h('div', { class: 'muted small' }, contacts(s)) : null] },
        { label: 'Livré à crédit', align: 'right', render: (s) => fmt.money(s.owed) },
        { label: 'Payé', align: 'right', render: (s) => fmt.money(s.paid) },
        {
          label: 'Reste à payer',
          align: 'right',
          render: (s) => (s.balance > 0 ? h('strong', { class: 'variance-neg' }, fmt.money(s.balance)) : 'Soldé'),
        },
      ],
      list,
      { empty: 'Aucun fournisseur.', onRowClick: flags.readonly ? undefined : touch },
    ),
    sup.payments.length
      ? h(
          'details',
          { class: 'card-details' },
          h('summary', {}, `Derniers paiements (${sup.payments.length})`),
          table(
            [
              { label: 'Date', render: (p) => fmt.dateTime(p.created_at) },
              { label: 'Fournisseur', key: 'supplier' },
              { label: 'Mode', key: 'method' },
              { label: 'Montant', align: 'right', render: (p) => fmt.money(p.amount) },
            ],
            sup.payments,
            { onRowClick: flags.readonly ? undefined : (p) => (p.expense_id ? (location.hash = p.shift_id ? `#/postes/${p.shift_id}` : '#/depenses') : removeSupplierPayment(p, reload)) },
          ),
        )
      : null,
  );
}

// The admin's record of a supplier: a new name follows on its deliveries and payments.
async function supplierDialog(s, reload) {
  const ok = await formDialog({
    title: s ? `Modifier ${s.name}` : 'Nouveau fournisseur',
    grid: false,
    fields: [
      { name: 'name', label: 'Nom', value: s?.name, required: true },
      { name: 'phone', label: 'Téléphone', type: 'tel', value: s?.phone, inputmode: 'tel' },
      { name: 'email', label: 'E-mail', type: 'email', value: s?.email, inputmode: 'email' },
    ],
    onSubmit: (d) => (s ? api.put(`/suppliers/${s.id}`, d) : api.post('/suppliers', d)),
  });
  if (ok) {
    toast(s ? 'Fournisseur modifié.' : 'Fournisseur ajouté.');
    reload();
  }
}

async function supplierPaymentDialog(suppliers, s, reload) {
  const ok = await formDialog({
    title: s ? `Payer ${s.name}` : 'Payer un fournisseur',
    grid: false,
    fields: [
      { name: 'supplier', label: 'Fournisseur', type: 'select', options: suppliers.filter((x) => x.balance > 0).map((x) => [x.name, `${x.name} · reste ${fmt.money(x.balance)}`]), value: s?.name, required: true },
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: s ? s.balance.toFixed(2) : '' },
      { name: 'method', label: 'Payé avec', type: 'segment', full: true, options: [['espèces', 'Caisse'], ['mobile money', 'Mobile money'], ['poste', 'Argent du poste']] },
      { name: 'reference', label: 'Référence', placeholder: 'Facultatif (reçu, n° de transaction…)' },
    ],
    submitLabel: 'Enregistrer le paiement',
    onSubmit: (d) => confirmPayment((x) => api.post('/suppliers/payments', { ...d, ...x })),
  });
  if (ok) {
    toast('Paiement au fournisseur enregistré.');
    reload();
  }
}

const line = (label, value) => h('div', { class: 'summary-line' }, h('span', { class: 'muted' }, label), h('span', { style: 'text-align:right' }, value));
const DELIVERY_PAYMENT = { credit: 'À crédit', prepaid: 'Déjà payée', shift: 'Argent du poste', cash: 'Caisse' };

// One supplier's account: every delivery and payment.
async function supplierDetailDialog(s, reload) {
  let d;
  try {
    d = await api.get(`/suppliers/detail?name=${encodeURIComponent(s.name)}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const t = d.supplier;
  openDialog((close) =>
    h(
      'div',
      { class: 'sheet' },
      h(
        'div',
        { class: 'sheet-handle' },
        h('div', { class: 'sheet-grabber', 'aria-hidden': 'true' }),
        h('div', { class: 'sheet-header' }, h('h2', {}, t.name), h('button', { class: 'circle-btn', type: 'button', 'aria-label': 'Fermer', title: 'Fermer', onClick: close }, icon('close'))),
      ),
      h(
        'div',
        { class: 'sheet-body' },
        h(
          'div',
          { class: 'stack', style: 'gap:16px' },
          h(
            'div',
            {},
            line('Livré à crédit', fmt.money(t.owed)),
            line('Payé', fmt.money(t.paid)),
            line('Reste à payer', h('strong', { class: t.balance > 0 ? 'variance-neg' : '' }, t.balance > 0 ? fmt.money(t.balance) : t.balance < 0 ? `Avance ${fmt.money(-t.balance)}` : 'Soldé')),
          ),
          h('h3', {}, 'Livraisons'),
          table(
            [
              { label: 'Date', render: (x) => [fmt.date(x.created_at), h('div', { class: 'muted small' }, x.tank)] },
              { label: 'Reçu', align: 'right', render: (x) => fmt.liters(x.liters_received) },
              { label: 'Paiement', render: (x) => (x.payment === 'credit' ? creditBadge(x) : DELIVERY_PAYMENT[x.payment] || '—') },
              { label: 'Montant', align: 'right', render: (x) => (x.amount == null ? '—' : fmt.money(x.amount)) },
            ],
            d.deliveries,
            { empty: 'Aucune livraison.' },
          ),
          h('h3', {}, 'Paiements'),
          table(
            [
              { label: 'Date', render: (x) => fmt.dateTime(x.created_at) },
              { label: 'Mode', key: 'method' },
              { label: 'Montant', align: 'right', render: (x) => fmt.money(x.amount) },
            ],
            d.payments,
            { empty: 'Aucun paiement.' },
          ),
        ),
      ),
    ),
  );
}

async function removeSupplierPayment(p, reload) {
  if (!(await confirmDialog('Retirer ce paiement ?', `${p.supplier} · ${fmt.money(p.amount)}`, { confirmLabel: 'Retirer', danger: true }))) return;
  try {
    await api.del(`/suppliers/payments/${p.id}`);
    toast('Paiement retiré.');
    reload();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function dipDialog(tanks, meters, reload) {
  if (!tanks.length) return toast('Ajoutez d’abord une cuve.', 'error');
  const index = meterFields(meters);
  index.show(tanks[0].id);
  const ok = await formDialog({
    title: 'Saisir un jaugeage',
    grid: false,
    fields: [
      { name: 'tankId', label: 'Cuve', type: 'select', options: tankOptions(tanks), required: true, onInput: (e) => index.show(e.target.value) },
      { name: 'meters', type: 'node', node: index.host },
      { name: 'measured', label: 'Volume mesuré (litres)', type: 'number', step: '0.01', min: '0', required: true },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    onSubmit: (d, form) => api.post('/dips', { ...d, tankId: Number(d.tankId), meters: index.read(form) }),
  });
  if (ok) {
    toast('Jaugeage enregistré.');
    reload();
  }
}

async function tankDialog(products, tank, reload) {
  const fields = [
    { name: 'name', label: 'Nom', value: tank?.name, required: true },
    { name: 'productId', label: 'Produit', type: 'select', options: products.map((p) => [p.id, p.name]), value: tank?.product_id, required: true },
    { name: 'capacity', label: 'Capacité (L)', type: 'number', step: '1', min: '1', value: tank?.capacity, required: true },
    { name: 'lowLevel', label: "Seuil d'alerte (L)", type: 'number', step: '1', min: '0', value: tank?.low_level ?? 0, required: true },
  ];
  if (tank) fields.push({ name: 'active', label: 'Cuve active', type: 'checkbox', value: !!tank.active, full: true });
  else fields.push({ name: 'initialStock', label: 'Stock actuel (L)', type: 'number', step: '0.01', min: '0', value: 0, full: true });

  const ok = await formDialog({
    title: tank ? `Modifier ${tank.name}` : 'Nouvelle cuve',
    fields,
    onSubmit: (d) => {
      const body = { ...d, productId: Number(d.productId) };
      return tank ? api.put(`/tanks/${tank.id}`, body) : api.post('/tanks', body);
    },
  });
  if (ok) {
    toast(tank ? 'Cuve modifiée.' : 'Cuve ajoutée.');
    reload();
  }
}
