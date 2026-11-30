// Sign-in with Google, the server's way (OAuth authorization code): no script from Google in the page.
// GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set on Render; the redirect URI to declare at Google is
// <app address>/api/auth/google/callback.
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const config = () => ({ id: process.env.GOOGLE_CLIENT_ID || '', secret: process.env.GOOGLE_CLIENT_SECRET || '' });
const enabled = () => !!(config().id && config().secret);

function authUrl(state, redirectUri) {
  const q = new URLSearchParams({
    client_id: config().id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return `${AUTH_URL}?${q}`;
}

// The code from the callback, exchanged at Google over TLS: the id token comes straight from Google,
// so its claims are read without checking the signature (Google's own advice), only who it is for.
async function profile(code, redirectUri) {
  const { id, secret } = config();
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Google ${res.status}`);
  const { id_token: token } = await res.json();
  const claims = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'));
  if (claims.aud !== id || !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) || claims.exp * 1000 < Date.now()) {
    throw new Error('Jeton Google refusé');
  }
  return { subject: String(claims.sub), email: claims.email_verified ? String(claims.email || '').toLowerCase() || null : null, name: claims.name || '' };
}

module.exports = { enabled, authUrl, profile };
