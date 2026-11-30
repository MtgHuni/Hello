const crypto = require('node:crypto');
const express = require('express');
const google = require('../google');
const { getSettings } = require('../db');
const { customerNamed } = require('./customers');
const { fail, str, transaction } = require('../util');
const { requireRole, startSession, readCookie, sha256, loginLimiter } = require('../auth');

const STATE_COOKIE = 'gstate';
const PENDING_COOKIE = 'gpend';
const PENDING_MINUTES = 15;

// « Mon compte » for every role (coordinates, linked Google account, devices signed in) and the
// sign-in with Google: an existing account, or a new customer who gives their phone afterwards.
module.exports = function meRoutes(db, { mailer }) {
  const router = express.Router();
  const limiter = loginLimiter();
  const secret = () => db.prepare("SELECT value FROM settings WHERE key = 'mail_secret'").get()?.value || 'mtg';
  const sign = (s) => crypto.createHmac('sha256', secret()).update(s).digest('base64url');
  const cookieOpts = (req, minutes) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: minutes * 60e3 });
  // The callback is on the host the person started from (the address declared at Google).
  const redirectUri = (req) => `${req.protocol}://${req.get('host')}/api/auth/google/callback`;
  const back = (res, notice, hash = '') => res.redirect(303, `/${notice ? `?google=${notice}` : ''}${hash}`);

  // The Google profile waiting for its phone number (signed, 15 minutes).
  function readPending(req) {
    const raw = readCookie(req, PENDING_COOKIE) || '';
    const [body, mac] = raw.split('.');
    if (!body || !mac || sign(body) !== mac) return null;
    try {
      const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return p.exp > Date.now() ? p : null;
    } catch {
      return null;
    }
  }

  const findIdentity = db.prepare(
    "SELECT i.user_id, u.active FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.subject = ?",
  );
  const link = (userId, p) => {
    db.prepare("DELETE FROM user_identities WHERE user_id = ? AND provider = 'google'").run(userId);
    db.prepare("INSERT INTO user_identities (provider, subject, user_id, email) VALUES ('google', ?, ?, ?)").run(p.subject, userId, p.email);
  };
  // An account whose confirmed address is the Google one (team: users.email, customer: their record's).
  const byConfirmedEmail = (email) =>
    email
      ? db
          .prepare(
            `SELECT u.id FROM users u LEFT JOIN customers c ON c.id = u.customer_id
             WHERE u.active = 1 AND (
               (u.customer_id IS NULL AND u.email = ? COLLATE NOCASE AND u.email_verified_at IS NOT NULL)
               OR (u.customer_id IS NOT NULL AND c.email = ? COLLATE NOCASE AND c.email_verified_at IS NOT NULL))`,
          )
          .all(email, email)
      : [];

  router.get('/auth/google', (req, res) => {
    if (!google.enabled()) return back(res, 'erreur');
    const mode = req.query.mode === 'link' ? 'link' : 'login';
    if (mode === 'link' && !req.user) return back(res, 'erreur');
    const state = crypto.randomBytes(16).toString('base64url');
    res.cookie(STATE_COOKIE, `${state}.${mode}`, cookieOpts(req, 10));
    res.redirect(303, google.authUrl(state, redirectUri(req)));
  });

  router.get('/auth/google/callback', async (req, res) => {
    const [state, mode] = String(readCookie(req, STATE_COOKIE) || '').split('.');
    res.clearCookie(STATE_COOKIE, { path: '/' });
    const hash = mode === 'link' ? '#/compte' : '';
    if (!google.enabled() || !state || state !== req.query.state || !req.query.code) return back(res, 'erreur', hash);
    let p;
    try {
      p = await google.profile(String(req.query.code), redirectUri(req));
    } catch (err) {
      console.error('Connexion Google :', err.message);
      return back(res, 'erreur', hash);
    }
    const found = findIdentity.get(p.subject);

    if (mode === 'link') {
      if (!req.user) return back(res, 'erreur');
      if (found && found.user_id !== req.user.id) return back(res, 'deja-lie', hash);
      link(req.user.id, p);
      return back(res, 'associe', hash);
    }

    if (found) {
      if (!found.active) return back(res, 'inactif');
      startSession(db, req, res, found.user_id);
      mailer.noteLogin(req, res, found.user_id);
      return back(res, null);
    }
    const matches = byConfirmedEmail(p.email);
    if (matches.length === 1) {
      link(matches[0].id, p);
      startSession(db, req, res, matches[0].id);
      mailer.noteLogin(req, res, matches[0].id);
      return back(res, null);
    }
    // Nobody yet: a new customer, who gives their name and phone next.
    const body = Buffer.from(JSON.stringify({ ...p, exp: Date.now() + PENDING_MINUTES * 60e3 })).toString('base64url');
    res.cookie(PENDING_COOKIE, `${body}.${sign(body)}`, cookieOpts(req, PENDING_MINUTES));
    back(res, 'inscription');
  });

  router.get('/auth/google/pending', (req, res) => {
    const p = readPending(req);
    if (!p) fail(404, 'La connexion Google a expiré : recommencez.', 'expired');
    res.json({ name: p.name, email: p.email });
  });

  // The customer account from the Google profile: name and phone typed, no password (set later).
  router.post('/register/google', (req, res) => {
    const p = readPending(req);
    if (!p) fail(400, 'La connexion Google a expiré : recommencez.', 'expired');
    const key = `${req.ip}|register`;
    limiter.check(key);
    const name = str(req.body?.name, 'Votre nom', { max: 120 });
    const phone = phoneParam(req.body?.phone);
    if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(phone)) fail(409, 'Un compte existe déjà avec ce numéro. Connectez-vous, puis associez Google dans Mon compte.');
    if (customerNamed(db, name)) fail(409, 'Ce nom est déjà pris : ajoutez votre post-nom ou votre prénom.', 'duplicate');
    if (findIdentity.get(p.subject)) fail(409, 'Ce compte Google est déjà associé à un compte.');
    const userId = transaction(db, () => {
      const customerId = db
        .prepare(
          "INSERT INTO customers (type, name, phone, email, email_verified_at, credit_limit, needs_review) VALUES ('individual', ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END, ?, 1)",
        )
        .run(name, phone, p.email, p.email, getSettings(db).individualCreditLimit).lastInsertRowid;
      const id = Number(
        db.prepare("INSERT INTO users (name, login, password_hash, role, customer_id) VALUES (?, ?, '', 'customer', ?)").run(name, phone, customerId).lastInsertRowid,
      );
      link(id, p);
      return id;
    });
    limiter.fail(key); // slows down mass sign-ups, as /register does
    res.clearCookie(PENDING_COOKIE, { path: '/' });
    startSession(db, req, res, userId);
    mailer.noteLogin(req, res, userId);
    res.status(201).json({ ok: true });
  });

  // ---------- Mon compte ----------

  function account(req) {
    const u = db
      .prepare(
        `SELECT u.id, u.name, u.login, u.role, u.customer_id, u.password_hash != '' AS has_password,
           CASE WHEN u.customer_id IS NULL THEN u.phone ELSE c.phone END AS phone,
           CASE WHEN u.customer_id IS NULL THEN u.email ELSE c.email END AS email,
           CASE WHEN u.customer_id IS NULL THEN u.email_verified_at ELSE c.email_verified_at END AS verified_at
         FROM users u LEFT JOIN customers c ON c.id = u.customer_id WHERE u.id = ?`,
      )
      .get(req.user.id);
    const identity = db.prepare("SELECT email, created_at FROM user_identities WHERE user_id = ? AND provider = 'google'").get(u.id);
    const devices = db
      .prepare(
        `SELECT rowid AS id, device, created_at, last_seen FROM sessions
         WHERE user_id = ? AND expires_at > datetime('now') ORDER BY COALESCE(last_seen, created_at) DESC`,
      )
      .all(u.id)
      .map((d) => ({ ...d, device: d.device || 'Appareil inconnu', current: d.id === req.user.session_id }));
    return {
      name: u.name,
      login: u.login,
      phone: u.phone || '',
      email: u.email || '',
      verified: !!u.verified_at,
      customer: !!u.customer_id,
      hasPassword: !!u.has_password,
      google: { enabled: google.enabled(), linked: !!identity, email: identity?.email || null },
      devices,
    };
  }

  router.get('/me/profile', requireRole(), (req, res) => res.json(account(req)));

  // Name and phone. A customer's phone is their login and their record's phone.
  router.put('/me/profile', requireRole(), (req, res) => {
    const name = str(req.body?.name, 'Votre nom', { max: 120 });
    const u = db.prepare('SELECT customer_id FROM users WHERE id = ?').get(req.user.id);
    if (u.customer_id) {
      const phone = phoneParam(req.body?.phone);
      if (customerNamed(db, name, u.customer_id)) fail(409, 'Ce nom est déjà pris : ajoutez votre post-nom ou votre prénom.', 'duplicate');
      if (db.prepare('SELECT 1 FROM users WHERE login = ? AND id != ?').get(phone, req.user.id)) fail(409, 'Un autre compte utilise déjà ce numéro.');
      transaction(db, () => {
        db.prepare('UPDATE customers SET name = ?, phone = ? WHERE id = ?').run(name, phone, u.customer_id);
        db.prepare('UPDATE users SET name = ?, login = ? WHERE id = ?').run(name, phone, req.user.id);
      });
    } else {
      const phone = str(req.body?.phone, 'Votre téléphone', { required: false, max: 30 }) || null;
      db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name, phone, req.user.id);
    }
    res.json(account(req));
  });

  // Unlinked only while a password remains, so the account can still be opened.
  router.delete('/me/identities/google', requireRole(), (req, res) => {
    const u = db.prepare("SELECT password_hash != '' AS has_password FROM users WHERE id = ?").get(req.user.id);
    if (!u.has_password) fail(409, 'Créez d’abord un mot de passe : sans lui, le compte ne pourrait plus s’ouvrir.', 'no_password');
    db.prepare("DELETE FROM user_identities WHERE user_id = ? AND provider = 'google'").run(req.user.id);
    res.json(account(req));
  });

  // One device signed out, or every other one (« others »).
  router.delete('/me/sessions/:id', requireRole(), (req, res) => {
    const token = readCookie(req, 'sid');
    if (req.params.id === 'others') {
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(req.user.id, token ? sha256(token) : '');
    } else {
      const id = Number(req.params.id);
      if (id === req.user.session_id) fail(400, 'Pour cet appareil, utilisez « Se déconnecter ».');
      db.prepare('DELETE FROM sessions WHERE rowid = ? AND user_id = ?').run(id, req.user.id);
    }
    res.json(account(req));
  });

  return router;
};

function phoneParam(value) {
  const phone = str(value, 'Votre téléphone', { max: 30 }).replace(/[\s.-]/g, '');
  if (!/^\+?\d{6,15}$/.test(phone)) fail(400, 'Numéro de téléphone invalide.');
  return phone;
}
