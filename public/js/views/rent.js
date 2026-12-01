import { api } from '../api.js';
import { h, fmt, pageHeader, card, cardHeader, button, buttonRow, formDialog, confirmDialog, actionSheet, toast, setContent, todayISO, edit, adminEdit, shareButton, flags, canAdmin } from '../ui.js';
import { shrink } from '../photo.js';

// « Loyer »: the station's landlord, the monthly rent, what they took in fuel (at the pump price) and the
// cash paid with its voucher (« bon de sortie »), what remains; the month's sheet as a PDF.
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const monthName = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const thisMonth = () => todayISO().slice(0, 7);
const line = (label, value, cls = '') => h('div', { class: `summary-line ${cls}` }, h('span', {}, label), h('span', { class: 'num' }, value));

// The voucher's photo: the camera or the phone's photos, reduced like the meters' photos.
function voucherButton(label, onImage) {
  const btn = h(
    'button',
    {
      class: 'btn secondary',
      type: 'button',
      onClick: () => {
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
      },
    },
    h('span', { class: 'png-icon png-camera', 'aria-hidden': 'true' }),
    label,
  );
  return btn;
}

export async function renderRent(page) {
  let month = thisMonth();
  const load = async () => draw(await api.get(`/rent?month=${month}`));

  async function landlordDialog(c) {
    const list = await api.get('/customers').catch(() => []);
    const customers = (Array.isArray(list) ? list : list.customers || []).filter((x) => x.id !== c?.id);
    // The landlord may already be a customer: their record is picked here; its details fill the form.
    const fill = (e) => {
      const picked = customers.find((x) => String(x.id) === e.target.value);
      const form = e.target.form;
      for (const k of ['name', 'phone', 'email', 'address']) form.elements[k].value = picked ? picked[k] ?? '' : c?.[k] ?? '';
    };
    const ok = await formDialog({
      title: 'Propriétaire',
      grid: false,
      fields: [
        { name: 'customerId', label: 'Fiche client', type: 'select', value: '', options: [['', c ? c.name : 'Nouvelle fiche'], ...customers.map((x) => [x.id, x.name])], onInput: fill },
        { name: 'name', label: 'Nom', value: c?.name, required: true, autocomplete: 'off' },
        { name: 'phone', label: 'Téléphone', type: 'tel', value: c?.phone, inputmode: 'tel' },
        { name: 'email', label: 'Adresse e-mail', type: 'email', value: c?.email, inputmode: 'email' },
        { name: 'address', label: 'Adresse', value: c?.address },
      ],
      onSubmit: async (d) => {
        try {
          return await api.put('/rent/landlord', { ...d, customerId: d.customerId ? Number(d.customerId) : null, link: !!d.customerId, month });
        } catch (err) {
          // Already a customer: linked to that record once confirmed.
          if (err.code !== 'landlord_link') throw err;
          const name = err.data?.customer || d.name;
          if (!(await confirmDialog(`Lier à la fiche « ${name} » ?`, null, { confirmLabel: 'Lier' }))) return false;
          return api.put('/rent/landlord', { ...d, name, month, link: true });
        }
      },
    });
    if (ok) {
      toast('Enregistré');
      draw(ok);
    }
  }

  async function rentDialog(rents) {
    const ok = await formDialog({
      title: 'Loyer',
      grid: false,
      fields: [
        { name: 'amount', label: 'Loyer par mois ($)', type: 'number', step: '0.01', min: '0', required: true, value: rents.at(-1)?.amount ?? '' },
        { name: 'from', label: rents.length ? 'Dès le mois' : 'Depuis le mois', type: 'month', required: true, value: thisMonth() },
      ],
      onSubmit: (d) => api.put('/rent', { amount: Number(d.amount), from: d.from, month }),
    });
    if (ok) {
      toast('Loyer enregistré');
      draw(ok);
    }
  }

  async function beforeDialog(d = null) {
    const ok = await formDialog({
      title: 'Carburant pris avant l’application',
      grid: false,
      fields: [
        { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: d?.amount ?? '' },
        { name: 'note', label: 'Remarque', placeholder: 'Facultatif (ex. : janvier à octobre)', value: d?.note ?? '' },
      ],
      submitLabel: d ? 'Enregistrer' : 'Ajouter',
      onSubmit: (v) => (d ? api.put(`/rent/before/${d.id}`, { amount: Number(v.amount), note: v.note, month }) : api.post('/rent/before', { amount: Number(v.amount), note: v.note, month })),
    });
    if (ok) {
      toast(d ? 'Enregistré' : 'Ajouté');
      draw(ok);
    }
  }

  // A line touched: its actions (Modifier, Supprimer…), when there are any.
  const touchable = (el, title, actions) => {
    const list = actions.filter(Boolean);
    if (!list.length) return el;
    const open = () => actionSheet({ title, actions: list });
    el.classList.add('clickable');
    Object.assign(el, { tabIndex: 0, role: 'button', onclick: (e) => !e.target.closest('a,button') && open(), onkeydown: (k) => k.key === 'Enter' && open() });
    return el;
  };
  const removeAction = (question, detail, run) => ({
    label: 'Supprimer',
    destructive: true,
    onClick: async () => {
      if (!(await confirmDialog(question, detail, { confirmLabel: 'Supprimer', danger: true }))) return;
      try {
        draw(await run());
        toast('Supprimé');
      } catch (err) {
        toast(err.message, 'error');
      }
    },
  });

  // A rent line corrected or removed (admin).
  async function rentLineDialog(r) {
    const ok = await formDialog({
      title: 'Loyer',
      grid: false,
      fields: [
        { name: 'amount', label: 'Loyer par mois ($)', type: 'number', step: '0.01', min: '0', required: true, value: r.amount },
        { name: 'from', label: 'Dès le mois', type: 'month', required: true, value: r.from_month },
      ],
      onSubmit: (d) => api.put(`/rent/lines/${r.from_month}`, { amount: Number(d.amount), from: d.from, month }),
    });
    if (ok) {
      toast('Loyer enregistré');
      draw(ok);
    }
  }

  // A cash payment of the rent corrected (amount, date) or removed; one paid with a shift's money is corrected there.
  async function cashDialog(e) {
    const ok = await formDialog({
      title: 'Espèces versées',
      grid: false,
      fields: [
        { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: e.amount },
        { name: 'date', label: 'Date', type: 'date', required: true, value: e.expense_date },
      ],
      onSubmit: (d) => api.put(`/expenses/${e.id}`, { amount: Number(d.amount), expenseDate: d.date }),
    });
    if (ok) {
      toast('Enregistré');
      load();
    }
  }
  const cashActions = (e) =>
    flags.readonly
      ? []
      : e.shift_id
        ? [{ label: 'Voir le poste', onClick: () => (location.hash = `#/postes/${e.shift_id}`) }]
        : [
            { label: 'Modifier', onClick: () => cashDialog(e) },
            removeAction('Supprimer ce versement ?', fmt.money(e.amount), async () => {
              await api.del(`/expenses/${e.id}`);
              return api.get(`/rent?month=${month}`);
            }),
          ];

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
      title: 'Payer le loyer',
      grid: false,
      fields: [
        { name: 'amount', label: 'Montant ($)', type: 'number', step: '0.01', min: '0.01', required: true, value: sheet && sheet.net > 0.005 ? sheet.net.toFixed(2) : '' },
        { name: 'source', label: 'Payé avec', type: 'segment', full: true, options: [['caisse', 'Caisse'], ['mobile money', 'Mobile money'], ['poste', 'Argent du poste']] },
        { type: 'node', name: 'voucher', node: h('div', { class: 'stack voucher-pick' }, take, thumb) },
      ],
      submitLabel: 'Enregistrer le paiement',
      onSubmit: (d) => {
        if (!voucher) throw new Error('Joignez la photo du bon de sortie.');
        return api.post('/rent/payments', { amount: Number(d.amount), source: d.source, voucher });
      },
    });
    if (ok) {
      toast('Loyer payé');
      month = ok.month;
      draw(ok);
    }
  }

  function draw({ landlord: c, rents, sheet, before, fuel = [] }) {
    if (!c) {
      return setContent(page, pageHeader('Loyer'), card(h('div', { class: 'empty' }, 'Aucun propriétaire.'), buttonRow([adminEdit(button('Ajouter le propriétaire', () => landlordDialog(null), { iconName: 'plus' }))])));
    }
    const pick = h('input', { type: 'month', class: 'input', value: month, min: rents[0]?.from_month, max: thisMonth(), 'aria-label': 'Mois' });
    pick.addEventListener('change', () => pick.value && ((month = pick.value), load()));
    const beforeTotal = before.reduce((t, d) => t + d.amount, 0);

    setContent(
      page,
      pageHeader(
        'Loyer',
        rents.length ? `${fmt.money(rents.at(-1).amount)} par mois` : null,
        rents.length ? edit(button('Payer', () => payDialog(sheet), { iconName: 'cash' })) : null,
        sheet ? shareButton(`/api/rent.pdf?month=${month}`, `loyer-${month}.pdf`) : null,
      ),
      card(
        cardHeader(
          'Propriétaire',
          null,
          adminEdit(button('Modifier', () => landlordDialog(c), { variant: 'ghost' })),
          adminEdit(
            button('Supprimer', async () => {
              if (!(await confirmDialog('Supprimer le propriétaire ?', c.name, { confirmLabel: 'Supprimer', danger: true }))) return;
              try {
                draw(await api.del(`/rent/landlord?month=${month}`));
                toast('Propriétaire supprimé');
              } catch (err) {
                toast(err.message, 'error');
              }
            }, { variant: 'ghost' }),
          ),
        ),
        line('Nom', c.name),
        line('Téléphone', c.phone || '—'),
        line('E-mail', c.email || '—'),
        line('Adresse', c.address || '—'),
      ),
      card(
        cardHeader('Loyer', null, adminEdit(button(rents.length ? 'Modifier' : 'Définir le loyer', () => rentDialog(rents), { variant: 'ghost' }))),
        rents.length
          ? [
              rents.map((r) =>
                touchable(line(`Dès ${monthName(r.from_month)}`, `${fmt.money(r.amount)} par mois`), `Loyer dès ${monthName(r.from_month)}`, canAdmin() ? [
                  { label: 'Modifier', onClick: () => rentLineDialog(r) },
                  removeAction('Supprimer ce loyer ?', `Dès ${monthName(r.from_month)} · ${fmt.money(r.amount)}`, () => api.del(`/rent/lines/${r.from_month}?month=${month}`)),
                ] : []),
              ),
              h('div', { class: 'row no-print', style: 'margin:12px 0' }, pick),
              sheet
                ? [
                    line(`Loyer de ${monthName(month)}`, fmt.money(sheet.amount)),
                    Math.abs(sheet.carried) > 0.005
                      ? line(sheet.carried > 0 ? 'Reste du mois d’avant' : sheet.first ? 'Carburant pris avant l’application' : 'Pris en avance le mois d’avant', fmt.money(Math.abs(sheet.carried)))
                      : null,
                    line(`Carburant pris · ${sheet.fuel.length}`, fmt.money(sheet.fuelTotal)),
                    line(`Espèces versées · ${sheet.cash.length}`, fmt.money(sheet.cashTotal)),
                    sheet.net < -0.005
                      ? line('Carburant pris en plus, reporté', fmt.money(-sheet.net), 'total')
                      : line('Reste à payer', fmt.money(Math.max(0, sheet.net)), `total${sheet.net > 0.005 ? ' variance-neg' : ''}`),
                  ]
                : h('div', { class: 'empty' }, 'Pas de loyer ce mois.'),
            ]
          : h('div', { class: 'empty' }, 'Aucun loyer.'),
      ),
      sheet
        ? card(
            cardHeader('Espèces versées'),
            sheet.cash.length
              ? h(
                  'ul',
                  { class: 'device-list' },
                  sheet.cash.map((e) =>
                    touchable(h(
                      'li',
                      {},
                      h('div', {}, h('strong', {}, fmt.money(e.amount)), h('div', { class: 'muted' }, `${fmt.date(e.expense_date)} · ${e.shift_id ? `poste n°${e.shift_id}` : e.method === 'mobile money' ? 'mobile money' : 'caisse'}`)),
                      e.voucher
                        ? h('a', { class: 'btn secondary', href: `/api/expenses/${e.id}/voucher`, target: '_blank', rel: 'noopener' }, 'Bon de sortie')
                        : edit(voucherButton('Joindre le bon', (base64) => api.put(`/expenses/${e.id}/voucher`, { voucher: base64 }).then(() => (toast('Bon de sortie joint'), load())))),
                    ), `Versement · ${fmt.money(e.amount)}`, cashActions(e)),
                  ),
                )
              : h('div', { class: 'empty' }, 'Aucun versement ce mois.'),
          )
        : null,
      // Every fuel taken, by month (the month shown open), each line to its shift.
      card(
        cardHeader('Carburant pris', fuel.length ? fmt.money(fuel.reduce((t, f) => t + f.amount, 0)) : null),
        fuel.length
          ? [...new Set(fuel.map((f) => f.month))].map((m) => {
              const rows = fuel.filter((f) => f.month === m);
              return h(
                'details',
                { class: 'report-ops', open: m === month },
                h('summary', {}, `${capitalize(monthName(m))} (${rows.length}) · ${fmt.money(rows.reduce((t, f) => t + f.amount, 0))}`),
                h(
                  'ul',
                  { class: 'device-list' },
                  rows.map((f) =>
                    h('li', f.shift_id ? { class: 'clickable', tabIndex: 0, role: 'link', onclick: () => (location.hash = `#/postes/${f.shift_id}`), onkeydown: (k) => k.key === 'Enter' && (location.hash = `#/postes/${f.shift_id}`) } : {}, h('div', {}, h('strong', {}, `${f.product_name} · ${fmt.liters(f.liters)}`), h('div', { class: 'muted' }, `${fmt.dateTime(f.created_at)} · ${fmt.price(f.unit_price)}`)), h('span', { class: 'num' }, fmt.money(f.amount))),
                  ),
                ),
              );
            })
          : h('div', { class: 'empty' }, 'Aucun carburant pris.'),
      ),
      card(
        cardHeader('Carburant pris avant l’application', before.length ? fmt.money(beforeTotal) : null, edit(button('Ajouter', () => beforeDialog(), { variant: 'ghost', iconName: 'plus' }))),
        before.length
          ? h(
              'ul',
              { class: 'device-list' },
              before.map((d) =>
                touchable(
                  h('li', {}, h('div', {}, h('strong', {}, fmt.money(d.amount)), h('div', { class: 'muted' }, [fmt.date(d.created_at), d.note].filter(Boolean).join(' · ')))),
                  `Avant l’application · ${fmt.money(d.amount)}`,
                  flags.readonly ? [] : [
                    { label: 'Modifier', onClick: () => beforeDialog(d) },
                    removeAction('Supprimer cette ligne ?', fmt.money(d.amount), () => api.del(`/rent/before/${d.id}?month=${month}`)),
                  ],
                ),
              ),
            )
          : h('div', { class: 'empty' }, 'Rien.'),
      ),
    );
  }

  await load();
}
