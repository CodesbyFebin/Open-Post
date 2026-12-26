'use strict';
/**
 * OAuth 2.0 plumbing (RC2.1): provider endpoints, PKCE, the authorize URL, the code
 * exchange and refresh. Endpoints are data, so a provider changing its URLs is an env
 * override (e.g. MASTODON_INSTANCE), not a code change. Check the provider's own docs
 * before relying on a scope list.
 */
const crypto = require('crypto');

const b64url = (buf) => buf.toString('base64url');
const trim = (u) => String(u || '').replace(/\/+$/, '');

const PROVIDERS = {
  pinterest: {
    authorizeUrl: 'https://www.pinterest.com/oauth/',
    tokenUrl: 'https://api.pinterest.com/v5/oauth/token',
    scopes: ['boards:read', 'pins:read', 'pins:write'],
    clientAuth: 'basic', pkce: false,
  },
  facebook: {
    authorizeUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    scopes: ['pages_show_list', 'pages_manage_posts'],
    clientAuth: 'body', pkce: false,
  },
  threads: {
    authorizeUrl: 'https://threads.net/oauth/authorize',
    tokenUrl: 'https://graph.threads.net/oauth/access_token',
    scopes: ['threads_basic', 'threads_content_publish'],
    clientAuth: 'body', pkce: false,
  },
  instagram: {
    authorizeUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    scopes: ['instagram_basic', 'instagram_content_publish'],
    clientAuth: 'body', pkce: false,
  },
  youtube: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/youtube.upload'],
    clientAuth: 'body', pkce: true, extra: { access_type: 'offline', prompt: 'consent' },
  },
  tiktok: {
    authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    scopes: ['user.info.basic', 'video.publish'],
    clientAuth: 'body', pkce: true,
  },
  mastodon: {
    authorizeUrl: (env) => `${trim(env.MASTODON_INSTANCE)}/oauth/authorize`,
    tokenUrl: (env) => `${trim(env.MASTODON_INSTANCE)}/oauth/token`,
    scopes: ['read', 'write'],
    clientAuth: 'body', pkce: true,
  },
};

function providerFor(type, env = process.env) {
  const t = String(type || '').toLowerCase();
  const p = PROVIDERS[t];
  if (!p) return null;
  const prefix = t.toUpperCase();
  const resolve = (u) => (typeof u === 'function' ? u(env) : u);
  return {
    type: t,
    authorizeUrl: resolve(p.authorizeUrl),
    tokenUrl: resolve(p.tokenUrl),
    scopes: p.scopes,
    clientAuth: p.clientAuth,
    pkce: p.pkce,
    extra: p.extra || {},
    clientId: env[`${prefix}_CLIENT_ID`] || '',
    clientSecret: env[`${prefix}_CLIENT_SECRET`] || '',
  };
}

function newPkce() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function authorizeUrl(provider, { redirectUri, state, codeChallenge }) {
  const u = new URL(provider.authorizeUrl);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', provider.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', provider.scopes.join(' '));
  u.searchParams.set('state', state);
  if (provider.pkce && codeChallenge) { u.searchParams.set('code_challenge', codeChallenge); u.searchParams.set('code_challenge_method', 'S256'); }
  for (const [k, v] of Object.entries(provider.extra)) u.searchParams.set(k, v);
  return u.toString();
}

function normalizeTokenResponse(data, previous = {}) {
  if (!data || !data.access_token) throw new Error('OAuth token endpoint returned no access_token');
  const expiresIn = Number(data.expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || previous.refreshToken || null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
    scopes: data.scope ? String(data.scope).split(/[ ,]+/).filter(Boolean) : (previous.scopes || []),
  };
}

async function tokenRequest(provider, params) {
  const body = new URLSearchParams(params);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (provider.clientAuth === 'basic') {
    headers.Authorization = `Basic ${Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString('base64')}`;
  } else {
    body.set('client_id', provider.clientId);
    body.set('client_secret', provider.clientSecret);
  }
  const res = await provider.fetch(provider.tokenUrl, { method: 'POST', headers, body: body.toString() });
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* provider returned non-JSON */ }
  if (!res.ok) {
    const err = new Error(`OAuth token request failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function exchangeCode(provider, { code, redirectUri, codeVerifier, fetch }) {
  const p = { ...provider, fetch };
  const params = { grant_type: 'authorization_code', code, redirect_uri: redirectUri };
  if (provider.pkce && codeVerifier) params.code_verifier = codeVerifier;
  return normalizeTokenResponse(await tokenRequest(p, params));
}

async function refreshTokens(provider, { refreshToken, fetch }) {
  const p = { ...provider, fetch };
  return normalizeTokenResponse(await tokenRequest(p, { grant_type: 'refresh_token', refresh_token: refreshToken }), { refreshToken });
}

module.exports = { PROVIDERS, providerFor, newPkce, authorizeUrl, exchangeCode, refreshTokens, normalizeTokenResponse };
