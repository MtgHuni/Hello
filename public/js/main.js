import { flags } from './ui.js';
import { api, net, pending, setUser, forgetCache, isFlushing } from './api.js';
import { h, errorState, toast, formDialog, actionSheet, openDialog, spinner, initials, applyTheme, toggleTheme, themeButton, THEME_KEY, noticeDialog } from './ui.js';
import { icon, brandMark } from './icons.js';
import { enhance } from './motion.js';
import { renderLogin, renderSetup, renderForgot, renderReset, renderGoogleSignup } from './views/auth.js';
import { renderMe } from './views/me.js';
import { renderRent } from './views/rent.js';
import { renderDashboard } from './views/dashboard.js';
import { renderShifts, renderShiftDetail } from './views/shifts.js';
import { renderAttendant, renderMyShifts } from './views/attendant.js';
import { renderTanks } from './views/tanks.js';
import { renderCustomers, renderCustomerDetail } from './views/customers.js';
import { renderReports } from './views/reports.js';
import { renderFinance } from './views/finance.js';
import { renderStaff, renderStaffDetail } from './views/staff.js';
import { renderSettings } from './views/settings.js';
import { renderJournal } from './views/journal.js';
import { renderAccount } from './views/account.js';
import { renderExpenses } from './views/expenses.js';
import { renderCashbook } from './views/cashbook.js';

const root = document.getElementById('app');
export const state = { user: null, settings: null };

// [path, label, icon, view, short label for the global nav]
const NAV = {
  manager: [
    ['', 'Tableau de bord', 'home', renderDashboard, 'Accueil'],
    ['postes', 'Postes', 'shifts', renderShifts],
    ['pompe', 'Mon poste', 'pump', renderAttendant],
    ['caisse', 'Caisse', 'cash', renderCashbook],
    ['clients', 'Clients', 'users', renderCustomers],
    ['depenses', 'Dépenses', 'wallet', renderExpenses],
    ['agents', 'Agents', 'user', renderStaff],
    ['loyer', 'Loyer', 'card', renderRent],
    ['cuves', 'Cuves', 'tank', renderTanks],
    ['rapports', 'Rapports', 'chart', renderReports],
    ['reglages', 'Réglages', 'settings', renderSettings],
  ],
  attendant: [
    ['', 'Mon poste', 'pump', renderAttendant],
    ['historique', 'Historique', 'shifts', renderMyShifts],
  ],
  customer: [['', 'Mon compte', 'user', renderAccount]],
};
// The owner (actionnaire): the manager's screens, to read, but the pump and the settings.
NAV.owner = NAV.manager.filter(([path]) => !['pompe', 'reglages'].includes(path));

const DETAIL_ROUTES = {
  manager: { postes: renderShiftDetail, clients: renderCustomerDetail, reglages: renderJournal, rapports: renderFinance, agents: renderStaffDetail },
  attendant: { historique: renderShiftDetail },
};
DETAIL_ROUTES.owner = { postes: renderShiftDetail, clients: renderCustomerDetail, rapports: renderFinance, agents: renderStaffDetail };

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

let shell = null;
let lastRoute = null;
let routeToken = 0;

export function navigate(path) {
  location.hash = `#/${path}`;
}

// Back from a link in a mail (?mail=…): what happened, then the address bar is cleaned.
const MAIL_NOTICE = {
  confirme: ['Adresse e-mail confirmée.'],
  arret: ['Vous ne recevrez plus ces mails.'],
  'lien-expire': ['Ce lien n’est plus valable.', 'error'],
};
let openMailsAfterLogin = false;
// Back from Google (?google=…): signed in, linked, or why not.
const GOOGLE_NOTICE = {
  associe: ['Compte Google associé.'],
  'deja-lie': ['Ce compte Google est déjà associé à un autre compte.', 'error'],
  inactif: ['Ce compte est désactivé.', 'error'],
  erreur: ['Connexion Google impossible.', 'error'],
};
let googleSignup = false;
function mailNotice() {
  const params = new URLSearchParams(location.search);
  const google = params.get('google');
  if (google) {
    history.replaceState(null, '', location.pathname + location.hash);
    if (google === 'inscription') googleSignup = true;
    else if (GOOGLE_NOTICE[google]) toast(...GOOGLE_NOTICE[google]);
    return;
  }
  const notice = params.get('mail');
  if (!notice) return;
  history.replaceState(null, '', location.pathname + location.hash);
  if (notice === 'reglages') openMailsAfterLogin = true;
  else if (MAIL_NOTICE[notice]) toast(...MAIL_NOTICE[notice]);
}

async function boot() {
  shell = null;
  lastRoute = null;
  mailNotice();
  try {
    const setup = await api.get('/setup');
    flags.combos = setup.combosEnabled !== false;
    flags.google = !!setup.google;
    if (setup.needsSetup) return renderSetup(root, boot);
    if (googleSignup) {
      googleSignup = false;
      return renderGoogleSignup(root, setup.stationName, boot);
    }
    // Links from a mail: a new password (#/mot-de-passe/<lien>), or ask for one.
    const [section, token] = location.hash.replace(/^#\/?/, '').split('/');
    if (section === 'mot-de-passe' && token) return renderReset(root, setup.stationName, token, boot);
    const me = await api.get('/auth/me').catch(() => null);
    if (section === 'mot-de-passe-oublie') {
      history.replaceState(null, '', '/');
      if (!me) return renderForgot(root, setup.stationName, boot);
    }
    if (!me) return renderLogin(root, setup.stationName, boot);
    state.user = me.user;
    state.settings = me.settings;
    flags.combos = me.settings.combosEnabled !== false;
    flags.readonly = me.user.role === 'owner';
    flags.admin = !!me.user.admin;
    flags.ai = !!me.settings.ai;
    flags.photos = !!me.settings.photos;
    flags.station = me.settings.stationName;
    flags.ask = !!me.settings.ask;
    setUser(me.user.id);
    document.title = me.settings.stationName;
    await route();
    if (openMailsAfterLogin) {
      openMailsAfterLogin = false;
      myMails();
    }
  } catch (err) {
    root.replaceChildren(h('div', { class: 'auth' }, errorState(err)));
  }
}

async function logout() {
  await api.post('/auth/logout').catch(() => {});
  forgetCache();
  state.user = null;
  location.hash = '';
  boot();
}

// Night mode by default (index.html sets it before any script); light when chosen on this device.
try {
  applyTheme(localStorage.getItem(THEME_KEY));
} catch {
  /* stockage indisponible : mode nuit */
}

// « Mes mails » : the address (confirmed by a link) and the kinds of mail this person gets.
async function myMails() {
  const m = await api.get('/me/mail');
  const ok = await formDialog({
    title: 'Mes mails',
    grid: false,
    fields: [
      { name: 'email', label: m.email ? (m.verified ? 'Adresse e-mail · confirmée' : 'Adresse e-mail · à confirmer') : 'Adresse e-mail', type: 'email', value: m.email, autocomplete: 'email', inputmode: 'email' },
      { type: 'node', name: 'kinds-title', node: h('h3', { class: 'form-section' }, 'Je reçois') },
      ...m.kinds.map((k) => ({ name: `k_${k.kind}`, label: k.label, type: 'checkbox', value: k.on, full: true })),
    ],
    onSubmit: (d) => api.put('/me/mail', { email: d.email, kinds: Object.fromEntries(m.kinds.map((k) => [k.kind, !!d[`k_${k.kind}`]])) }),
  });
  if (ok) toast(ok.confirmationSent ? `Lien de confirmation envoyé à ${ok.email}` : 'Enregistré');
}

function accountMenu() {
  const actions = [
    { label: document.documentElement.dataset.theme === 'dark' ? 'Passer en mode clair' : 'Passer en mode nuit', onClick: toggleTheme },
    { label: 'Mon compte', onClick: () => navigate('compte') },
    { label: 'Mes mails', onClick: myMails },
  ];
  actions.push({ label: 'Se déconnecter', destructive: true, onClick: logout });
  actionSheet({ title: `${state.user.name} · ${state.settings.stationName}`, actions });
}

// ---------- Persistent shell: side rail on wide screens, top bar + bottom tabs on phones ----------

const ROLE_LABEL = { manager: 'Gérant', attendant: 'Pompiste', customer: 'Client', owner: 'Actionnaire' };
// The admin is a manager with the settings and the cash book.
const roleLabel = () => (state.user.admin ? 'Administrateur' : ROLE_LABEL[state.user.role]);
// On phones the tab bar keeps four destinations; the others sit behind « Plus ».
const TAB_MAX = 4;

function buildShell() {
  const role = state.user.role;
  const nav = NAV[role];
  const slot = h('div', { class: 'page-slot' });
  const netStrip = h('button', { type: 'button', class: 'offline-strip net-strip', role: 'status', hidden: true, onClick: showPending });
  const link = ([path, label, iconName, , short], useShort) =>
    h('a', { href: `#/${path}`, 'data-path': path }, icon(iconName), h('span', {}, useShort ? short || label : label));

  const side = h(
    'aside',
    { class: 'side' },
    h('a', { class: 'side-brand', href: '#/', 'aria-label': `${state.settings.stationName}, accueil` }, brandMark(), h('span', {}, state.settings.stationName)),
    nav.length > 1 ? h('nav', { class: 'side-nav', 'aria-label': 'Navigation' }, nav.map((n) => link(n, false))) : h('div', { class: 'spacer' }),
    h(
      'div',
      { class: 'side-account' },
      h(
        'button',
        { class: 'side-foot', type: 'button', 'aria-label': 'Mon compte', onClick: accountMenu },
        h('span', { class: 'avatar' }, initials(state.user.name)),
        h('span', { class: 'who' }, h('strong', {}, state.user.name), h('span', {}, roleLabel())),
        icon('more'),
      ),
      themeButton(),
    ),
  );

  const topTitle = h('span', { class: 'topbar-title' }, state.settings.stationName);
  const topbar = h(
    'header',
    { class: 'topbar' },
    h('a', { class: 'topbar-brand', href: '#/', 'aria-label': `${state.settings.stationName}, accueil` }, brandMark()),
    topTitle,
    themeButton(),
    h('button', { class: 'topbar-account', type: 'button', 'aria-label': 'Mon compte', onClick: accountMenu }, h('span', { class: 'avatar' }, initials(state.user.name))),
  );

  const overflow = nav.length > TAB_MAX + 1;
  const tabs = overflow ? nav.slice(0, TAB_MAX) : nav;
  const rest = overflow ? nav.slice(TAB_MAX) : [];
  const more = rest.length
    ? h(
        'button',
        {
          class: 'tab-more',
          type: 'button',
          onClick: openNavDrawer,
        },
        icon('more'),
        h('span', {}, 'Plus'),
      )
    : null;
  const tabbar = nav.length > 1 ? h('nav', { class: 'tabbar', 'aria-label': 'Navigation', style: `--n:${tabs.length + (more ? 1 : 0)}` }, tabs.map((n) => link(n, true)), more) : null;

  const el = h('div', { class: `shell ${role} ${tabbar ? 'has-tabs' : ''}` }, side, h('div', { class: 'shell-main' }, topbar, h('main', { class: 'main' }, netStrip, slot)), tabbar);
  shell = { role, el, slot, netStrip, topTitle, more, rest: rest.map(([path]) => path) };
  drawNet();
  return shell;
}

// « Plus » on a phone: every section, those of the tab bar included, in a drawer from the side
// built like the side rail of wide screens.
function openNavDrawer() {
  const nav = NAV[state.user.role];
  const section = location.hash.replace(/^#\/?/, '').split('/')[0];
  const current = (nav.find(([path]) => path === section) || nav[0])[0];
  openDialog(
    (close) => {
      const go = (path) => (e) => {
        e.preventDefault();
        close();
        navigate(path);
      };
      return h(
        'div',
        { class: 'nav-drawer', role: 'navigation', 'aria-label': 'Toutes les rubriques' },
        h(
          'div',
          { class: 'nav-drawer-head' },
          h('a', { class: 'side-brand', href: '#/', onClick: go('') }, brandMark(), h('span', {}, state.settings.stationName)),
          h('button', { class: 'circle-btn', type: 'button', 'aria-label': 'Fermer', onClick: close }, icon('close')),
        ),
        h(
          'nav',
          { class: 'side-nav' },
          nav.map(([path, label, iconName]) =>
            h('a', { href: `#/${path}`, class: path === current ? 'active' : '', 'aria-current': path === current ? 'page' : null, onClick: go(path) }, icon(iconName), h('span', {}, label)),
          ),
        ),
        h(
          'button',
          { class: 'side-foot', type: 'button', 'aria-label': 'Mon compte', onClick: () => (close(), accountMenu()) },
          h('span', { class: 'avatar' }, initials(state.user.name)),
          h('span', { class: 'who' }, h('strong', {}, state.user.name), h('span', {}, roleLabel())),
          icon('more'),
        ),
      );
    },
    { kind: 'nav' },
  );
}

function setActive(path, label) {
  shell.el.querySelectorAll('a[data-path]').forEach((a) => {
    const on = a.dataset.path === path;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  shell.more?.classList.toggle('active', shell.rest.includes(path));
  shell.topTitle.textContent = NAV[shell.role].length > 1 ? label : state.settings.stationName;
}

// Swap page content with a navigation transition: push / pop / cross-fade.
function swap(update, direction) {
  const finish = () => {
    shell.slot.classList.add('entering');
    setTimeout(() => shell.slot.classList.remove('entering'), 900);
  };
  if (direction === 'none' || reducedMotion()) {
    update();
    return finish();
  }
  if (document.startViewTransition) {
    document.documentElement.dataset.nav = direction;
    const t = document.startViewTransition(() => {
      update();
      if (direction === 'fade') finish();
    });
    t.finished.finally(() => delete document.documentElement.dataset.nav);
    return;
  }
  update();
  if (direction === 'fade') finish();
  else shell.slot.firstElementChild?.classList.add(`enter-${direction}`);
}

async function route() {
  if (!state.user) return;
  const [section = '', id, sub] = location.hash.replace(/^#\/?/, '').split('/');
  const role = state.user.role;
  const nav = NAV[role];
  // « Mon compte » (#/compte): every role, outside the navigation.
  const entry = section === 'compte' ? ['compte', 'Mon compte', 'user', renderMe] : nav.find(([path]) => path === section) || nav[0];
  const detail = id ? DETAIL_ROUTES[role]?.[section] : null;
  const view = detail || entry[3];

  if (!shell || shell.role !== role) {
    buildShell();
    root.replaceChildren(shell.el);
  }

  const depth = detail ? 1 : 0;
  let direction = 'none';
  if (lastRoute) {
    if (depth > lastRoute.depth) direction = 'push';
    else if (depth < lastRoute.depth && entry[0] === lastRoute.section) direction = 'pop';
    else direction = 'fade';
  }
  lastRoute = { section: entry[0], depth };
  setActive(entry[0], entry[1]);

  const token = ++routeToken;
  const page = h('div', { class: `page ${['manager', 'owner'].includes(role) ? '' : 'narrow'}` });
  const slow = setTimeout(() => {
    if (token === routeToken) shell.slot.replaceChildren(h('div', { class: 'loading' }, spinner()));
  }, 300);
  try {
    await view(page, { id, sub, state, navigate, refresh: route });
  } catch (err) {
    page.replaceChildren(errorState(err, () => route()));
  }
  clearTimeout(slow);
  if (token !== routeToken) return; // a newer navigation won

  swap(() => {
    shell.slot.replaceChildren(page);
    window.scrollTo(0, 0);
    enhance(page);
  }, direction);
}

// Without network: a strip at the top (since when, how many entries wait to be sent).
function drawNet() {
  if (!shell?.netStrip) return;
  const count = pending().length;
  const at = new Date(net.lastOk).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const parts = [net.offline ? `Hors connexion · à jour à ${at}` : count && isFlushing() ? 'Envoi…' : null, count ? `${count} en attente d’envoi` : null].filter(Boolean);
  shell.netStrip.hidden = !parts.length;
  shell.netStrip.textContent = parts.join(' · ');
}
function showPending() {
  const list = pending();
  if (!list.length) return;
  noticeDialog('En attente d’envoi', h('ul', { class: 'notice-list' }, list.map((x) => h('li', {}, h('span', {}, x.label), h('small', {}, new Date(x.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))))), {
    level: 'warning',
    iconName: 'info',
  });
}
window.addEventListener('net:change', drawNet);
// Sent once the network is back; what the server refused is shown, to enter again.
window.addEventListener('outbox:sent', ({ detail: { sent, refused } }) => {
  if (sent.length) toast(`${sent.length} opération${sent.length > 1 ? 's' : ''} envoyée${sent.length > 1 ? 's' : ''}`);
  if (refused.length) noticeDialog('Non enregistré', h('ul', { class: 'notice-list' }, refused.map((x) => h('li', {}, h('span', {}, x.label), h('small', {}, x.error)))));
  if (state.user) route();
});

// The app's files kept on the phone (public/sw.js): it opens without network.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        const files = performance.getEntriesByType('resource').map((e) => e.name.split('#')[0]).filter((u) => u.startsWith(location.origin) && !u.includes('/api/') && !/\.(mp4|webm)$/.test(u));
        reg.active?.postMessage({ keep: [`${location.origin}/`, ...files] });
      })
      .catch(() => {});
  });
}

window.addEventListener('hashchange', route);
window.addEventListener('auth:lost', () => {
  if (state.user) {
    state.user = null;
    toast('Session expirée. Reconnectez-vous.', 'error');
    boot();
  }
});

boot();
