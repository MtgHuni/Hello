import { api } from '../api.js';
import { h, fmt, pageHeader, card, cardHeader, button, buttonRow, formDialog, confirmDialog, toast, setContent } from '../ui.js';

const line = (label, value, extra) => h('div', { class: 'summary-line' }, h('span', {}, label), h('span', {}, value, extra || null));

// « Mon compte », for every role: coordinates, password, the linked Google account, the devices signed in.
export async function renderMe(page, ctx) {
  const draw = (a) => setContent(page, pageHeader('Mon compte'), identity(a), password(a), linked(a), devices(a));
  const reload = (a) => (ctx.state.user.name = a.name, draw(a));

  function identity(a) {
    const edit = async () => {
      const done = await formDialog({
        title: 'Coordonnées',
        grid: false,
        fields: [
          { name: 'name', label: 'Nom', value: a.name, required: true, autocomplete: 'name' },
          { name: 'phone', label: 'Téléphone', type: 'tel', value: a.phone, required: a.customer, autocomplete: 'tel', inputmode: 'tel' },
          { name: 'email', label: a.email ? (a.verified ? 'Adresse e-mail · confirmée' : 'Adresse e-mail · à confirmer') : 'Adresse e-mail', type: 'email', value: a.email, autocomplete: 'email', inputmode: 'email' },
        ],
        onSubmit: async (d) => {
          const next = await api.put('/me/profile', { name: d.name, phone: d.phone });
          const mail = d.email.trim().toLowerCase() !== a.email ? await api.put('/me/mail', { email: d.email }) : null;
          return { next: mail ? { ...next, email: mail.email, verified: mail.verified } : next, mail };
        },
      });
      if (!done) return;
      toast(done.mail?.confirmationSent ? `Lien de confirmation envoyé à ${done.mail.email}` : 'Enregistré');
      reload(done.next);
    };
    return card(
      cardHeader('Coordonnées', null, button('Modifier', edit, { variant: 'secondary' })),
      line('Nom', a.name),
      line('Identifiant', a.login),
      line('Téléphone', a.phone || '—'),
      line('E-mail', a.email || '—', a.email ? h('small', { class: a.verified ? 'muted' : 'variance-neg' }, a.verified ? ' · confirmée' : ' · à confirmer') : null),
    );
  }

  function password(a) {
    const change = async () => {
      const ok = await formDialog({
        title: a.hasPassword ? 'Mot de passe' : 'Créer un mot de passe',
        grid: false,
        fields: [
          a.hasPassword ? { name: 'current', label: 'Mot de passe actuel', type: 'password', required: true, autocomplete: 'current-password' } : null,
          { name: 'password', label: 'Nouveau mot de passe', type: 'password', required: true, autocomplete: 'new-password' },
        ].filter(Boolean),
        onSubmit: (d) => api.post('/auth/password', d),
      });
      if (!ok) return;
      toast(a.hasPassword ? 'Mot de passe modifié' : 'Mot de passe créé');
      draw(await api.get('/me/profile'));
    };
    return card(
      cardHeader('Mot de passe', null, button(a.hasPassword ? 'Changer' : 'Créer', change, { variant: 'secondary' })),
      line('Mot de passe', a.hasPassword ? '••••••••' : 'Aucun'),
    );
  }

  function linked(a) {
    if (!a.google.enabled && !a.google.linked) return null;
    const unlink = async () => {
      if (!(await confirmDialog('Dissocier Google ?', null, { confirmLabel: 'Dissocier', danger: true }))) return;
      try {
        draw(await api.del('/me/identities/google'));
        toast('Google dissocié');
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    const action = a.google.linked
      ? button('Dissocier', unlink, { variant: 'secondary' })
      : button('Associer', () => (location.href = '/api/auth/google?mode=link'), { variant: 'secondary' });
    return card(cardHeader('Comptes associés', null, action), line('Google', a.google.linked ? a.google.email || 'Associé' : 'Non associé'));
  }

  function devices(a) {
    const out = async (id) => draw(await api.del(`/me/sessions/${id}`));
    const others = a.devices.filter((d) => !d.current).length;
    return card(
      cardHeader(
        'Appareils connectés',
        null,
        others
          ? button('Déconnecter les autres', async () => {
              if (await confirmDialog('Déconnecter les autres appareils ?', null, { confirmLabel: 'Déconnecter', danger: true })) await out('others');
            }, { variant: 'secondary' })
          : null,
      ),
      h(
        'ul',
        { class: 'device-list' },
        a.devices.map((d) =>
          h(
            'li',
            {},
            h('div', {}, h('strong', {}, d.device), h('div', { class: 'muted' }, d.current ? 'Cet appareil' : `Vu ${fmt.dateTime(d.last_seen || d.created_at)}`)),
            d.current ? null : buttonRow([button('Déconnecter', () => out(d.id), { variant: 'secondary' })], { inline: true }),
          ),
        ),
      ),
    );
  }

  draw(await api.get('/me/profile'));
}
