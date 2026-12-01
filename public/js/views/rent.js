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

  // One fuel taken: product, litres, time, price; to its shift.
  const fuelRow = (f) =>
    h(
      'li',
      f.shift_id ? { class: 'clickable', tabIndex: 0, role: 'link', onclick: () => (location.hash = `#/postes/${f.shift_id}`), onkeydown: (k) => k.key === 'Enter' && (location.hash = `#/postes/${f.shift_id}`) } : {},
      h('div', {}, h('strong', {}, `${f.product_name} · ${fmt.liters(f.liters)}`), h('div', { class: 'muted' }, `${fmt.dateTime(f.created_at)} · ${fmt.price(f.unit_price)}`)),
      h('span', { class: 'num' }, fmt.money(f.amount)),
    );
  // One cash payment: amount, date, where from, its voucher; touched, corrected or removed.
  const cashRow = (e) =>
    touchable(
      h(
        'li',
        {},
        h('div', {}, h('strong', {}, fmt.money(e.amount)), h('div', { class: 'muted' }, `${fmt.date(e.expense_date)} · ${e.shift_id ? `poste n°${e.shift_id}` : e.method === 'mobile money' ? 'mobile money' : 'caisse'}`)),
        e.voucher
          ? h('a', { class: 'btn secondary', href: `/api/expenses/${e.id}/voucher`, target: '_blank', rel: 'noopener' }, 'Bon de sortie')
          : edit(voucherButton('Joindre le bon', (base64) => api.put(`/expenses/${e.id}/voucher`, { voucher: base64 }).then(() => (toast('Bon de sortie joint'), load())))),
      ),
      `Versement · ${fmt.money(e.amount)}`,
      cashActions(e),
    );
  // How a month ends, in words.
  const status = (m) => {
    if (m.net > 0.005) return { label: 'Reste à payer', value: fmt.money(m.net), cls: 'total variance-neg' };
    if (m.due <= 0.005) return { label: 'Couvert par l’avance des mois d’avant', value: fmt.money(m.amount), cls: 'total' };
    if (m.net < -0.005) return { label: m.cashTotal < 0.005 ? 'Couvert par le carburant · avance' : 'Payé · avance', value: fmt.money(-m.net), cls: 'total' };
    return { label: m.cashTotal < 0.005 ? 'Couvert par le carburant' : 'Payé', value: fmt.money(m.paid), cls: 'total' };
  };
  // An advance: the months it covers, and what is left on the next one.
  const aheadLines = (a, net) =>
    a
      ? [
          line('Avance sur les mois à venir', fmt.money(-net)),
          a.coveredUntil ? line('Couvre le loyer jusqu’à', capitalize(monthName(a.coveredUntil))) : null,
          a.rest > 0.005 ? line(`Déjà payé sur ${monthName(a.restMonth)}`, fmt.money(a.rest)) : null,
        ]
      : null;
  // The rent today: this month's status and how far an advance goes.
  const situation = (m) => {
    const st = status(m);
    return [line(`${capitalize(monthName(m.month))} · ${st.label}`, st.value, st.cls), aheadLines(m.ahead, m.net)];
  };
  const carriedLine = (m) =>
    Math.abs(m.carried) < 0.005
      ? null
      : m.carried > 0
        ? line('Reste du mois d’avant', fmt.money(m.carried))
        : line(m.first ? 'Carburant pris avant l’application' : 'Avance des mois d’avant', `− ${fmt.money(-m.carried)}`);
  // One month in full.
  const monthBlock = (m, open) => {
    const st = status(m);
    return h(
      'details',
      { class: 'report-ops', open },
      h('summary', {}, `${capitalize(monthName(m.month))} · ${st.label} ${st.value}`),
      line('Loyer du mois', fmt.money(m.amount)),
      carriedLine(m),
      line('À payer ce mois', fmt.money(Math.max(0, m.due)), 'total'),
      line(`Carburant pris · ${m.fuel.length}`, `− ${fmt.money(m.fuelTotal)}`),
      m.fuel.length ? h('ul', { class: 'device-list' }, m.fuel.map(fuelRow)) : null,
      line(`Espèces versées · ${m.cash.length}`, `− ${fmt.money(m.cashTotal)}`),
      m.cash.length ? h('ul', { class: 'device-list' }, m.cash.map(cashRow)) : null,
      line(st.label, st.value, st.cls),
      aheadLines(m.ahead, m.net),
      h('div', { class: 'no-print', style: 'margin:8px 0 12px' }, shareButton(`/api/rent.pdf?month=${m.month}`, `loyer-${m.month}.pdf`)),
    );
  };

  function draw({ landlord: c, rents, sheet, before, outside = [], history = [] }) {
    if (!c) {
      return setContent(page, pageHeader('Loyer'), card(h('div', { class: 'empty' }, 'Aucun propriétaire.'), buttonRow([adminEdit(button('Ajouter le propriétaire', () => landlordDialog(null), { iconName: 'plus' }))])));
    }
    const beforeTotal = before.reduce((t, d) => t + d.amount, 0);

    setContent(
      page,
      pageHeader(
        'Loyer',
        rents.length ? `${fmt.money(rents.at(-1).amount)} par mois` : null,
        rents.length ? edit(button('Payer', () => payDialog(sheet), { iconName: 'cash' })) : null,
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
              history.length ? situation(history[0]) : null,
            ]
          : h('div', { class: 'empty' }, 'Aucun loyer.'),
      ),
      // Every month, newest first (this month open): what was due, the fuel and cash in detail, how it ends.
      history.length
        ? card(
            cardHeader('Mois par mois'),
            history.map((m, i) => monthBlock(m, i === 0)),
          )
        : null,
      // Fuel taken before the first month of rent: not counted in it.
      outside.length
        ? card(
            cardHeader('Carburant pris avant le premier loyer', fmt.money(outside.reduce((t, f) => t + f.amount, 0))),
            h('ul', { class: 'device-list' }, outside.map(fuelRow)),
          )
        : null,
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
