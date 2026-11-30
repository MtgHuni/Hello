import { flags, edit, adminEdit, canAdmin, shareButton } from '../ui.js';
import { api } from '../api.js';
import { h, fmt, receipt, pageHeader, card, cardHeader, table, segmented, kpi, badge, button, formDialog, confirmDialog, toast, field, todayISO, isoDate, setContent, sharePdf, whatsappNumber, noticeDialog, buttonRow, nameChips } from '../ui.js';
import { icon } from '../icons.js';
import { photoButton, photosOn, shrink } from '../photo.js';

let typeFilter = 'all';
let search = '';

const TYPE_LABEL = { account: 'Abonné', individual: 'Particulier', internal: 'Interne' };
const typeOf = (c) => (c.internal ? 'internal' : c.type);
// Names compared as the server does: without case, accents nor extra spaces.
const nameKey = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

export async function renderCustomers(page, ctx) {
  const customers = await api.get('/customers');
  const listHost = h('div');
  // Namesakes left from before names had to be unique.
  const seen = new Map();
  for (const c of customers) seen.set(nameKey(c.name), (seen.get(nameKey(c.name)) || 0) + 1);
  const namesake = (c) => seen.get(nameKey(c.name)) > 1;

  const typeCell = (c) => (namesake(c) ? badge('Même nom', 'warning') : !c.active ? badge('Désactivé') : c.needs_review ? badge('À compléter', 'warning') : TYPE_LABEL[typeOf(c)]);
  const draw = () => {
    const q = search.trim().toLowerCase();
    const rows = customers.filter(
      (c) =>
        (typeFilter === 'all' || (typeFilter === 'review' ? c.needs_review && c.active : typeOf(c) === typeFilter)) &&
        (!q || [c.name, c.phone, c.plate, c.email].some((v) => v?.toLowerCase().includes(q))),
    );
    setContent(listHost, 
      table(
        [
          // On a phone the type goes under the name, so the balance stays in view.
          { label: 'Client', render: (c) => h('div', {}, h('div', { style: 'font-weight:600' }, c.name), [c.phone, c.plate].some(Boolean) ? h('div', { class: 'muted small' }, [c.phone, c.plate].filter(Boolean).join(' · ')) : null, h('div', { class: 'only-phone', style: 'margin-top:6px' }, typeCell(c))) },
          { label: 'Type', phone: false, render: typeCell },
          { label: 'Solde dû', align: 'right', render: (c) => (c.balance < 0 ? `Avance ${fmt.money(-c.balance)}` : c.balance ? fmt.money(c.balance) : '—') },
          ...(flags.combos ? [{ label: 'Combos', align: 'right', render: (c) => fmt.number(c.loyalty_points) }] : []),
          { label: 'Dernier achat', phone: false, render: (c) => fmt.date(c.last_purchase_at) },
        ],
        rows,
        { onRowClick: (c) => ctx.navigate(`clients/${c.id}`), empty: customers.length ? 'Aucun client ne correspond.' : 'Aucun client pour le moment.' },
      ),
    );
  };

  const searchInput = h('input', { type: 'search', class: 'search', placeholder: 'Rechercher (nom, téléphone, plaque)', value: search, 'aria-label': 'Rechercher un client' });
  searchInput.addEventListener('input', () => {
    search = searchInput.value;
    draw();
  });

  const receivables = customers.reduce((t, c) => t + Math.max(0, c.balance), 0);
  const toReview = customers.filter((c) => c.needs_review && c.active).length;
  if (typeFilter === 'review' && !toReview) typeFilter = 'all';
  setContent(page, 
    pageHeader(
      'Clients',
      `${customers.length} client${customers.length > 1 ? 's' : ''} · encours total ${fmt.money(receivables)}`,
      button('Créances', () => ctx.navigate('clients/creances'), { variant: 'secondary', iconName: 'cash' }),
      edit(button('Nouveau client', () => customerDialog(null, ctx), { iconName: 'plus' })),
      photosOn()
        ? photoButton({
            label: 'Cahier des dettes',
            text: 'Cahier',
            className: 'btn secondary',
            camera: false,
            onImage: async (image) => {
              const read = await api.post('/customers/notebook/read', { image, mediaType: 'image/jpeg' }, { timeout: 90000 });
              if (await notebookDialog(read.rows, customers)) renderCustomers(page, ctx);
            },
          })
        : null,
    ),
    h(
      'section',
      { class: 'card flush' },
      h(
        'div',
        { class: 'card-header' },
        segmented(
          [
            ['all', 'Tous'],
            ['account', 'Abonnés'],
            ['individual', 'Particuliers'],
            ...(customers.some((c) => c.internal) ? [['internal', 'Internes']] : []),
            ...(toReview ? [['review', `À compléter (${toReview})`]] : []),
          ],
          typeFilter,
          (v) => {
            typeFilter = v;
            renderCustomers(page, ctx);
          },
        ),
        searchInput,
      ),
      listHost,
    ),
  );
  draw();
}

// A page of the old debts notebook as read by Claude: one line per person, the name matched to a
// customer when it is one (else created), the amount in dollars; the manager checks every line.
async function notebookDialog(rows, customers) {
  const known = (name) => customers.find((c) => nameKey(c.name) === nameKey(name));
  const listId = `nb-${Math.random().toString(36).slice(2, 7)}`;
  const lines = rows.map((r, i) => {
    const dollars = r.currency !== 'CDF';
    const status = h('p', { class: 'hint-line' });
    const show = () => {
      const name = nameField.querySelector('input').value;
      const c = known(name);
      status.textContent = [c ? `Client : ${c.name}` : name.trim() ? 'Nouveau client' : '', r.currency === 'CDF' ? `Écrit ${fmt.number(r.amount)} FC` : r.currency === 'inconnue' ? 'Monnaie non écrite' : '', r.note]
        .filter(Boolean)
        .join(' · ');
      status.className = `hint-line${c ? '' : ' new'}`;
    };
    const nameField = field({ name: `name_${i}`, label: 'Nom', value: r.customerName || r.name, list: listId, onInput: () => show() });
    show();
    const node = h(
      'div',
      { class: 'notebook-line' },
      field({ name: `keep_${i}`, label: r.name, type: 'checkbox', value: dollars, full: true }),
      nameField,
      field({ name: `amount_${i}`, label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', value: dollars ? r.amount : '' }),
      status,
    );
    return { node, note: r.note };
  });
  const ok = await formDialog({
    title: `Cahier · ${rows.length} ligne${rows.length > 1 ? 's' : ''}`,
    grid: false,
    fields: [
      {
        name: 'lines',
        type: 'node',
        node: h('div', { class: 'stack' }, lines.map((l) => l.node), h('datalist', { id: listId }, customers.map((c) => h('option', { value: c.name })))),
      },
    ],
    submitLabel: 'Ajouter les dettes',
    onSubmit: (d, form) => {
      const picked = lines
        .map((l, i) => ({ keep: form.elements[`keep_${i}`].checked, name: form.elements[`name_${i}`].value.trim(), amount: Number(form.elements[`amount_${i}`].value), note: l.note }))
        .filter((l) => l.keep);
      if (!picked.length) throw new Error('Cochez au moins une ligne.');
      const bad = picked.find((l) => !l.name || !(l.amount > 0));
      if (bad) throw new Error(`Ligne « ${bad.name || '…'} » : nom et montant en dollars.`);
      return api.post('/customers/notebook/import', { rows: picked });
    },
  });
  if (!ok) return false;
  toast(`${ok.count} dette${ok.count > 1 ? 's' : ''} ajoutée${ok.count > 1 ? 's' : ''} · ${fmt.money(ok.total)}${ok.created ? ` · ${ok.created} client${ok.created > 1 ? 's' : ''} créé${ok.created > 1 ? 's' : ''}` : ''}`);
  return true;
}

async function customerDialog(customer, ctx, onDone) {
  const ok = await formDialog({
    title: customer ? `Modifier ${customer.name}` : 'Nouveau client',
    fields: [
      {
        name: 'type',
        label: 'Catégorie',
        type: 'segment',
        value: customer ? typeOf(customer) : 'individual',
        options: [
          ['individual', 'Particulier'],
          ['account', 'Abonné'],
          ['internal', 'Interne'],
        ],
        full: true,
        onInput: (e) => {
          const day = e.target.form.elements.paymentDay;
          const account = e.target.value === 'account';
          day.closest('.field').hidden = !account;
          day.required = account;
        },
      },
      {
        name: 'paymentDay',
        label: 'Jour de paiement du mois',
        type: 'number',
        step: '1',
        min: '1',
        max: '28',
        value: customer?.payment_day ?? ctx?.state?.settings?.subscriberGraceDays ?? 5,
        hidden: (customer?.type || 'individual') !== 'account',
        required: customer?.type === 'account',
        full: true,
      },
      { name: 'name', label: 'Nom ou raison sociale', value: customer?.name, required: true, full: true },
      { name: 'phone', label: 'Téléphone', value: customer?.phone, type: 'tel' },
      { name: 'email', label: 'E-mail', value: customer?.email, type: 'email' },
      { name: 'plate', label: 'Immatriculation principale', value: customer?.plate, full: true },
      { name: 'address', label: 'Adresse', value: customer?.address, full: true },
      ...(customer ? [{ name: 'active', label: 'Client actif', type: 'checkbox', value: !!customer.active, full: true }] : []),
    ],
    onSubmit: (d) => (customer ? api.put(`/customers/${customer.id}`, d) : api.post('/customers', d)),
  });
  if (!ok) return;
  toast(customer ? 'Client modifié.' : 'Client créé.');
  if (onDone) onDone();
  else ctx.navigate(`clients/${ok.id}`);
}

// Who owes what, by age: payments settle the oldest credit first, so the old column is what to chase.
async function renderReceivables(page, ctx) {
  const { rows, totals } = await api.get('/customers/receivables');
  const station = ctx.state.settings.stationName;
  const remind = (r) => {
    const number = whatsappNumber(r.phone);
    if (flags.readonly) return null;
    if (!number) return h('span', { class: 'muted small' }, 'Pas de téléphone');
    const text = `Bonjour ${r.name}, votre solde chez ${station} est de ${fmt.money(r.balance)}${r.old ? `, dont ${fmt.money(r.old)} depuis plus de 30 jours` : ''}. Merci de passer le régler. ${station}`;
    return h(
      'a',
      { class: 'btn secondary sm', href: `https://wa.me/${number}?text=${encodeURIComponent(text)}`, target: '_blank', rel: 'noopener', onClick: (e) => e.stopPropagation() },
      'Relancer',
    );
  };
  setContent(
    page,
    h('a', { class: 'back no-print', href: '#/clients' }, icon('back'), 'Clients'),
    pageHeader('Créances', null),
    h(
      'div',
      { class: 'grid grid-4' },
      kpi('Plus de 30 jours', fmt.money(totals.old), 'À relancer en priorité'),
      kpi('8 à 30 jours', fmt.money(totals.month)),
      kpi('7 derniers jours', fmt.money(totals.recent)),
      kpi('Total dû', fmt.money(totals.balance), `${rows.length} client${rows.length > 1 ? 's' : ''}`),
    ),
    // Phones: one stacked row per customer, the Relancer button full width.
    h(
      'section',
      { class: 'card flush section recv-list' },
      rows.length
        ? rows.map((r) =>
            h(
              'div',
              { class: 'recv-item' },
              h(
                'a',
                { class: 'recv-head', href: `#/clients/${r.id}` },
                h('span', {}, h('strong', {}, r.name), h('span', { class: 'muted small' }, `${TYPE_LABEL[r.type]}${r.oldest_days ? ` · plus ancien : ${r.oldest_days} j` : ''}`)),
                h('span', { class: 'recv-total' }, fmt.money(r.balance)),
              ),
              h('div', { class: 'muted small' }, [r.old ? `${fmt.money(r.old)} à + 30 j` : null, r.month ? `${fmt.money(r.month)} à 8–30 j` : null, r.recent ? `${fmt.money(r.recent)} sur 7 j` : null].filter(Boolean).join(' · ')),
              remind(r),
            ),
          )
        : h('div', { class: 'empty' }, 'Aucun client ne doit d’argent.'),
    ),
    h(
      'section',
      { class: 'card flush section recv-table' },
      table(
        [
          { label: 'Client', render: (r) => h('span', {}, h('strong', {}, r.name), h('div', { class: 'muted small' }, `${TYPE_LABEL[r.type]}${r.oldest_days ? ` · plus ancien : ${r.oldest_days} j` : ''}`)) },
          { label: '+ 30 jours', align: 'right', render: (r) => (r.old ? h('strong', { class: 'variance-neg' }, fmt.money(r.old)) : '—') },
          { label: '8 à 30 j', align: 'right', render: (r) => (r.month ? fmt.money(r.month) : '—') },
          { label: '7 jours', align: 'right', render: (r) => (r.recent ? fmt.money(r.recent) : '—') },
          { label: 'Total', align: 'right', render: (r) => h('strong', {}, fmt.money(r.balance)) },
          { label: '', align: 'right', render: remind },
        ],
        rows,
        { empty: 'Aucun client ne doit d’argent.', onRowClick: (r) => ctx.navigate(`clients/${r.id}`) },
      ),
    ),
  );
}

export async function renderCustomerDetail(page, ctx) {
  if (ctx.id === 'creances') return renderReceivables(page, ctx);
  const period = defaultPeriod();
  const load = async () => {
    const acc = await api.get(`/customers/${ctx.id}?${periodQuery(period)}`);
    if (!period.from) period.from = acc.since || period.to;
    const c = acc.customer;
    const reload = () => load();
    setContent(page, 
      h('a', { class: 'back no-print', href: '#/clients' }, icon('back'), 'Clients'),
      pageHeader(
        c.name,
        [TYPE_LABEL[typeOf(c)], c.type === 'account' && c.payment_day ? `paie avant le ${c.payment_day} du mois` : null, c.phone, c.email, c.plate].filter(Boolean).join(' · '),
        // A customer « Interne » never owes: no payment, no old debt.
        c.internal ? null : edit(button('Règlement', () => paymentDialog(c, reload), { iconName: 'card' })),
        // The landlord's fuel taken before the app goes in as an old debt, counted against the rent.
        c.internal && !acc.landlord ? null : edit(button('Ancienne dette', () => oldDebtDialog(c, reload), { variant: 'secondary', iconName: 'plus' })),
        edit(button('Modifier', () => customerDialog(c, ctx, reload), { variant: 'secondary', iconName: 'edit' })),
        edit(button(c.login ? 'Accès client' : 'Créer un accès', () => loginDialog(c, ctx, reload), { variant: 'secondary', iconName: 'user' })),
        edit(button('Supprimer', () => removeCustomer(c, ctx), { variant: 'secondary', iconName: 'trash' })),
      ),
      c.needs_review
        ? h(
            'section',
            { class: 'card row between', style: 'margin-bottom:20px;box-shadow:inset 0 0 0 2px color-mix(in srgb, var(--orange) 55%, transparent)' },
            h(
              'div',
              { style: 'flex:1;min-width:220px' },
              h('h3', {}, 'Fiche à compléter'),
              h('p', { class: 'muted', style: 'font-size:15px;margin-top:2px' }, `Créé à la pompe${c.created_by_name ? ` par ${c.created_by_name}` : ''}`),
            ),
            edit(button('Compléter la fiche', () => customerDialog(c, ctx, reload), { iconName: 'edit' })),
          )
        : null,
      statement(
        acc,
        period,
        (p) => {
          Object.assign(period, p);
          load();
        },
        { shareUrl: `/api/customers/${c.id}/statement.pdf`, onOldDebt: flags.readonly ? null : (m) => removeOldDebt(c, m, reload), first: c.internal ? rentCard(c) : priceCard(acc, reload) },
      ),
    );
  };
  await load();
}

// The station's rent, on the landlord's record (a customer « Interne »): the month's rent, the fuel they
// took (at the pump price) and the cash paid (expenses « Loyer ») count as paid; the month's sheet as a PDF.
const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const monthName = (m) => `${MONTHS_FR[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
function rentCard(c) {
  const box = h('section', { class: 'card' });
  let month = todayISO().slice(0, 7);
  const draw = ({ rents, sheet }) => {
    if (!rents.length && !canAdmin()) return box.remove();
    const pick = h('input', { type: 'month', class: 'input', value: month, min: rents[0]?.from_month, max: todayISO().slice(0, 7), 'aria-label': 'Mois' });
    pick.addEventListener('change', () => pick.value && ((month = pick.value), load()));
    const pay = rents.length ? edit(button('Payer', () => payDialog(sheet), { iconName: 'cash' })) : null;
    const set = adminEdit(button(rents.length ? 'Modifier' : 'Définir le loyer', () => rentDialog(rents), { variant: 'ghost' }));
    const line = (label, value, cls = '') => h('div', { class: `summary-line ${cls}` }, h('span', {}, label), h('span', { class: 'num' }, value));
    setContent(
      box,
      cardHeader('Loyer', rents.length ? `${fmt.money(rents.at(-1).amount)} par mois` : null, set),
      rents.length ? h('div', { class: 'row no-print', style: 'margin-bottom:12px' }, pick) : null,
      sheet
        ? [
            line(`Loyer de ${monthName(month)}`, fmt.money(sheet.amount)),
            Math.abs(sheet.carried) > 0.005 ? line(sheet.carried > 0 ? 'Reste du mois d’avant' : sheet.first ? 'Carburant pris avant l’application' : 'Pris en avance le mois d’avant', fmt.money(Math.abs(sheet.carried))) : null,
            line(`Carburant pris · ${sheet.fuel.length}`, fmt.money(sheet.fuelTotal)),
            line(`Espèces versées · ${sheet.cash.length}`, fmt.money(sheet.cashTotal)),
            sheet.cash.length
              ? h(
                  'ul',
                  { class: 'device-list' },
                  sheet.cash.map((e) =>
                    h(
                      'li',
                      {},
                      h('div', {}, h('strong', {}, fmt.money(e.amount)), h('div', { class: 'muted' }, `${fmt.date(e.expense_date)} · ${e.shift_id ? `poste n°${e.shift_id}` : e.method === 'mobile money' ? 'mobile money' : 'caisse'}`)),
                      e.voucher
                        ? h('a', { class: 'btn secondary', href: `/api/expenses/${e.id}/voucher`, target: '_blank', rel: 'noopener' }, 'Bon de sortie')
                        : edit(voucherButton('Joindre le bon', (base64) => api.put(`/expenses/${e.id}/voucher`, { voucher: base64 }).then(() => (toast('Bon de sortie joint'), load())))),
                    ),
                  ),
                )
              : null,
            sheet.net < -0.005
              ? line('Carburant pris en plus, reporté', fmt.money(-sheet.net), 'total')
              : line('Reste à payer', fmt.money(Math.max(0, sheet.net)), `total${sheet.net > 0.005 ? ' variance-neg' : ''}`),
          ]
        : rents.length ? h('div', { class: 'empty' }, 'Pas de loyer ce mois.') : null,
      buttonRow([pay, sheet ? shareButton(`/api/customers/${c.id}/rent.pdf?month=${month}`, `loyer-${month}.pdf`) : null]),
    );
  };
  // Paying the rent: the amount, where the money comes from, and the photo of the voucher (required).
  async function payDialog(sheet) {
    let voucher = null;
    const thumb = h('img', { class: 'voucher-thumb', alt: 'Bon de sortie', hidden: true });
    const take = voucherButton('Photo du bon de sortie', (base64) => {
      voucher = base64;
      thumb.src = `data:image/jpeg;base64,${base64}`;
      thumb.hidden = false;
    });
    const ok = await formDialog({
      title: `Payer le loyer — ${c.name}`,
      grid: false,
      fields: [
        { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: sheet && sheet.net > 0.005 ? sheet.net.toFixed(2) : '' },
        { name: 'source', label: 'Payé avec', type: 'segment', full: true, options: [['caisse', 'Caisse'], ['mobile money', 'Mobile money'], ['poste', 'Argent du poste']] },
        { type: 'node', name: 'voucher', node: h('div', { class: 'stack voucher-pick' }, take, thumb) },
      ],
      submitLabel: 'Enregistrer le paiement',
      onSubmit: (d) => {
        if (!voucher) throw new Error('Joignez la photo du bon de sortie.');
        return api.post(`/customers/${c.id}/rent/payments`, { amount: Number(d.amount), source: d.source, voucher });
      },
    });
    if (ok) {
      toast('Loyer payé');
      month = todayISO().slice(0, 7);
      load();
    }
  }
  async function rentDialog(rents) {
    const ok = await formDialog({
      title: `Loyer — ${c.name}`,
      grid: false,
      fields: [
        { name: 'amount', label: 'Loyer par mois ($)', type: 'number', step: '0.01', min: '0', required: true, value: rents.at(-1)?.amount ?? '' },
        { name: 'from', label: rents.length ? 'Dès le mois' : 'Depuis le mois', type: 'month', required: true, value: rents.length ? todayISO().slice(0, 7) : month },
      ],
      onSubmit: (d) => api.put(`/customers/${c.id}/rent`, { amount: Number(d.amount), from: d.from, month }),
    });
    if (ok) {
      toast('Loyer enregistré');
      draw(ok);
    }
  }
  const load = () => api.get(`/customers/${c.id}/rent?month=${month}`).then(draw).catch((err) => setContent(box, h('div', { class: 'empty' }, err.message)));
  load();
  return box;
}

// The voucher's photo: the camera or the phone's photos, reduced like the meters' photos.
function voucherButton(label, onImage) {
  const btn = h('button', { class: 'btn secondary', type: 'button', onClick: () => {
    const file = h('input', { type: 'file', accept: 'image/*', hidden: true });
    file.addEventListener('change', async () => {
      const photo = file.files?.[0];
      file.remove();
      if (!photo) return;
      btn.disabled = true;
      try {
        await onImage(await shrink(photo));
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
    document.body.append(file);
    file.click();
  } }, h('span', { class: 'png-icon png-camera', 'aria-hidden': 'true' }), label);
  return btn;
}

// A subscriber's prices: the subscribers' price, or with their own difference agreed with the station
// (it follows the station's price changes); shown in their space.
const signedPrice = (d) => `${d < 0 ? '−' : '+'} ${fmt.price(Math.abs(d))}`;
function priceCard(acc, reload) {
  const c = acc.customer;
  if (c.type !== 'account') return null;
  return h(
    'section',
    { class: 'card' },
    cardHeader('Prix', null, edit(button('Modifier', () => pricesDialog(acc, reload), { variant: 'ghost' }))),
    acc.prices.map((p) =>
      h(
        'div',
        { class: 'summary-line' },
        h('span', {}, p.name, h('span', { class: 'muted small' }, p.own ? ` · prix abonnés ${signedPrice(p.delta)}` : ' · prix abonnés')),
        h(p.own ? 'strong' : 'span', {}, fmt.price(p.price)),
      ),
    ),
  );
}

async function pricesDialog(acc, reload) {
  const c = acc.customer;
  const ok = await formDialog({
    title: `Prix — ${c.name}`,
    grid: false,
    // The difference in $/L (− 0,05: five cents less); the hint shows the price it gives.
    fields: acc.prices.map((p) => {
      const shown = (delta) => `Prix abonnés ${fmt.price(p.base)}${delta ? ` → ${fmt.price(Math.round((p.base + delta) * 1000) / 1000)}` : ''}`;
      return {
        name: `p${p.product_id}`,
        label: `${p.name} : écart ($/L)`,
        type: 'number',
        step: '0.001',
        inputmode: 'text',
        value: p.own ? p.delta : '',
        hint: shown(p.delta),
        onInput: (e) => (e.target.closest('.field').querySelector('.hint').textContent = shown(Number(e.target.value) || 0)),
      };
    }),
    onSubmit: (d) => api.put(`/customers/${c.id}/prices`, { deltas: Object.fromEntries(acc.prices.map((p) => [p.product_id, d[`p${p.product_id}`]])) }),
  });
  if (ok) {
    toast('Prix enregistrés');
    reload();
  }
}

// By default the statement covers everything since the app began (`from` set from `acc.since` once loaded).
export function defaultPeriod() {
  return { from: null, to: todayISO() };
}
// The account's address: without a start, the server counts from the beginning.
export const periodQuery = (period) => `${period.from ? `from=${period.from}&` : ''}to=${period.to}`;

// Account statement shared with the client space: KPIs, period picker, movements.
// `first`: a card on top of the column (the subscriber's prices on their record).
export function statement(acc, period, onPeriod, { onOldDebt, clientSpace = false, shareUrl, first = null } = {}) {
  const c = acc.customer;
  const subscriber = c.type === 'account';
  const from = field({ name: 'from', label: 'Du', type: 'date', value: period.from });
  const to = field({ name: 'to', label: 'Au', type: 'date', value: period.to });
  const apply = () => onPeriod({ from: from.querySelector('input').value, to: to.querySelector('input').value });
  from.querySelector('input').addEventListener('change', apply);
  to.querySelector('input').addEventListener('change', apply);

  const combos = acc.combos;
  const dues = acc.dues;
  return h(
    'div',
    { class: 'stack' },
    first,
    dues && (dues.overdue > 0 || dues.currentMonth > 0)
      ? h(
          'section',
          { class: 'card', style: dues.late ? 'box-shadow:inset 0 0 0 2px var(--red)' : '' },
          cardHeader('Paiement mensuel (abonné)', null),
          dues.overdue > 0
            ? h(
                'div',
                { class: 'summary-line' },
                h('span', {}, dues.late ? badge('En retard', 'critical') : badge('À payer', 'warning'), ' Mois précédent', h('span', { class: 'muted small' }, ` — avant le ${fmt.date(dues.overdueDeadline)}`)),
                h('strong', { class: dues.late ? 'variance-neg' : '' }, fmt.money(dues.overdue)),
              )
            : null,
          h('div', { class: 'summary-line' }, h('span', {}, 'Mois en cours', h('span', { class: 'muted small' }, ` — à payer avant le ${fmt.date(dues.nextDeadline)}`)), h('strong', {}, fmt.money(dues.currentMonth))),
        )
      : null,
    h(
      'div',
      { class: `grid ${subscriber && flags.combos && !clientSpace ? 'grid-2' : ''}` },
      // A customer « Interne » owes nothing: what they took over the period.
      c.internal ? kpi('Pris sur la période', fmt.money(acc.consumed || 0)) : kpi(
        c.balance < 0 ? 'Avance du client' : 'Solde dû',
        h('span', { class: c.type !== 'account' && c.balance > 0.001 ? 'variance-neg' : '' }, fmt.money(Math.abs(c.balance))),
        [
          c.type !== 'account' && c.balance > 0.001 ? 'Crédit en cours : pas d’autre crédit avant paiement' : null,
          c.old_debt ? `dont ancienne dette ${fmt.money(c.old_debt)} au départ` : null,
        ].filter(Boolean).join(' · ') || TYPE_LABEL[c.type],
      ),
      // The balance; a subscriber's combos too (the client space shows them in their own card).
      !flags.combos || !subscriber || clientSpace ? null : kpi(
        'Combos',
        fmt.number(combos.balance),
        combos.balance >= combos.threshold
          ? `= ${fmt.money(combos.value)} · échangeables`
          : `${fmt.number(combos.threshold - combos.balance)} avant l’échange${combos.pending ? ` · +${fmt.number(combos.pending)} au paiement du crédit` : ''}`,
      ),
    ),
    h(
      'section',
      { class: 'card flush' },
      h('div', { class: 'print-only', style: 'padding:0 0 12px' }, h('h2', {}, `Relevé de compte — ${c.name}`), h('p', {}, `Période du ${fmt.date(period.from)} au ${fmt.date(period.to)}`)),
      h(
        'div',
        { class: 'card-header' },
        h('div', {}, h('h2', {}, 'Relevé de compte'), h('p', {}, `Solde au début de la période : ${fmt.money(acc.opening)}`)),
        h(
          'div',
          { class: 'row no-print', style: 'align-items:flex-end' },
          from,
          to,
          // « Partager » the statement as a PDF over the period chosen here.
          shareUrl
            ? button('Partager', () => sharePdf(`${shareUrl}?from=${period.from}&to=${period.to}`, `releve-${period.from}-au-${period.to}.pdf`), { variant: 'secondary', iconName: 'share' })
            : null,
        ),
      ),
      table(
        [
          { label: 'Date', render: (m) => fmt.dateTime(m.date) },
          { label: 'Libellé', wrap: true, key: 'label' },
          { label: 'Montant', align: 'right', render: (m) => (m.type === 'sale' ? fmt.money(m.amount) : '') },
          { label: 'Dû', align: 'right', render: (m) => (m.debit ? fmt.money(m.debit) : '') },
          { label: 'Payé', align: 'right', render: (m) => (m.credit ? fmt.money(m.credit) : '') },
          { label: 'Solde', align: 'right', render: (m) => fmt.money(m.balance) },
          ...(flags.combos ? [{ label: 'Combos', align: 'right', render: (m) => (m.points ? `+${m.points}` : m.combosUsed ? `−${m.combosUsed}` : '') }] : []),
        ],
        acc.movements,
        { empty: 'Aucune opération sur cette période.', onRowClick: onOldDebt ? (m) => m.type === 'old_debt' && onOldDebt(m) : undefined },
      ),
      acc.movements.length
        ? h('div', { class: 'summary-line total', style: 'padding:14px 22px' }, h('span', {}, 'Solde en fin de période'), h('span', {}, fmt.money(acc.closing)))
        : null,
    ),
  );
}

async function paymentDialog(c, reload) {
  const ok = await formDialog({
    title: `Règlement — ${c.name}`,
    intro: `${c.balance < 0 ? `Avance actuelle : ${fmt.money(-c.balance)}` : `Solde dû actuel : ${fmt.money(c.balance)}`}`,
    fields: [
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: c.balance > 0 ? c.balance : '' },
      { name: 'method', label: 'Mode', type: 'select', options: ['espèces', 'mobile money'].map((m) => [m, m[0].toUpperCase() + m.slice(1)]) },
      { name: 'reference', label: 'Référence', full: true, placeholder: 'N° de transaction mobile money…' },
    ],
    onSubmit: (d) => api.post(`/customers/${c.id}/payments`, d),
  });
  if (ok) {
    toast(`Règlement enregistré. Nouveau solde : ${fmt.money(ok.balance)}`, 'info', {
      action: receipt(ok.receipt),
    });
    reload();
  }
}

// A debt from before the app (the notebook): added to the balance, settled first by payments.
// A record entered by mistake: removed as is when it holds nothing; otherwise its operations
// and its login go to the right customer, chosen among the others.
async function removeCustomer(c, ctx) {
  if (!c.operations && !c.login) {
    if (!(await confirmDialog(`Supprimer ${c.name} ?`, null, { confirmLabel: 'Supprimer', danger: true }))) return;
    try {
      await api.del(`/customers/${c.id}`);
      toast('Client supprimé.');
      ctx.navigate('clients');
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  const others = (await api.get('/customers?form=1')).filter((o) => o.id !== c.id);
  const chips = nameChips(others.map((o) => o.name));
  const n = c.operations;
  const ok = await formDialog({
    title: `Supprimer ${c.name}`,
    grid: false,
    fields: [
      { name: 'into', label: !n ? 'Son accès client va à' : n > 1 ? `Ses ${n} opérations vont à` : 'Son opération va à', required: true, onInput: chips.onInput },
      chips.node,
    ],
    submitLabel: 'Transférer et supprimer',
    onSubmit: (d) => {
      const into = others.find((o) => nameKey(o.name) === nameKey(d.into));
      if (!into) throw new Error('Touchez un client proposé.');
      return api.post(`/customers/${c.id}/merge`, { into: into.id });
    },
  });
  if (!ok) return;
  toast(`${c.name} supprimé.`);
  ctx.navigate(`clients/${ok.id}`);
}

async function oldDebtDialog(c, reload) {
  const ok = await formDialog({
    title: `Ancienne dette — ${c.name}`,
    grid: false,
    fields: [
      { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true },
      { name: 'note', label: 'Remarque', placeholder: 'Facultatif (ex. : cahier 2025, page 12)' },
    ],
    submitLabel: 'Ajouter',
    onSubmit: (d) => api.post(`/customers/${c.id}/old-debts`, d),
  });
  if (ok) {
    toast(`Ancienne dette ajoutée. Nouveau solde : ${fmt.money(ok.balance)}`);
    reload();
  }
}

async function removeOldDebt(c, m, reload) {
  if (!(await confirmDialog('Retirer cette ancienne dette ?', `${fmt.money(m.amount)} · ${m.label}`, { confirmLabel: 'Retirer', danger: true }))) return;
  try {
    const r = await api.del(`/customers/${c.id}/old-debts/${m.id}`);
    toast(`Ancienne dette retirée. Nouveau solde : ${fmt.money(r.balance)}`);
    reload();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// The customer's login: their phone by default, and the default password, which they change later.
const DEFAULT_PASSWORD = '12345678';

async function loginDialog(c, ctx, reload) {
  const sent = {};
  const ok = await formDialog({
    title: c.login ? 'Accès à l’espace client' : 'Créer un accès client',
    grid: false,
    fields: [
      { name: 'login', label: 'Identifiant', value: c.login || (c.phone || '').replace(/[\s.-]/g, ''), required: true },
      { name: 'password', label: c.login ? 'Nouveau mot de passe' : 'Mot de passe', type: 'text', value: DEFAULT_PASSWORD, required: true },
    ],
    submitLabel: 'Enregistrer et partager',
    onSubmit: async (d) => {
      Object.assign(sent, d);
      return api.post(`/customers/${c.id}/login`, d);
    },
  });
  if (!ok) return;
  reload();
  if (ok.mailed) toast(`Accès envoyé aussi à ${c.email}`);
  shareAccess(c, sent, ctx?.state?.settings?.stationName || 'la station');
}

// Sends the customer the link, their login and password on WhatsApp, to the number of their record
// (without one, WhatsApp asks for the contact); they change the password in their space.
function shareAccess(c, { login, password }, stationName) {
  const text = [
    `Bonjour ${c.name}, voici votre espace client ${stationName} : ${location.origin}`,
    `Identifiant : ${login}`,
    `Mot de passe : ${password}`,
    'Vous pouvez changer ce mot de passe dans votre espace : touchez vos initiales en haut à droite, puis « Changer le mot de passe ».',
  ].join('\n');
  const whatsapp = h(
    'a',
    { class: 'btn secondary', href: `https://wa.me/${whatsappNumber(c.phone) || ''}?text=${encodeURIComponent(text)}`, target: '_blank', rel: 'noopener' },
    h('span', { class: 'logo-whatsapp', 'aria-hidden': 'true' }),
    'WhatsApp',
  );
  return noticeDialog('Accès client enregistré', [
    h('p', {}, `Identifiant : `, h('strong', {}, login), h('br'), 'Mot de passe : ', h('strong', {}, password)),
    h('div', { class: 'notice-share' }, buttonRow([whatsapp])),
  ], { okLabel: 'Terminé', level: 'good', iconName: 'check' });
}
