'use strict';
/**
 * Channel drivers. Secrets are read ONLY from environment variables.
 * A channel stores an `envPrefix` (e.g. "X", "X_BRAND2") and non-secret
 * config (subreddit, webhook URL). The driver resolves `${envPrefix}_<KEY>`.
 */
const crypto = require('crypto');
const { assertSafeWebhookUrl } = require('../net-guard');
// Limits and the per-platform text come from the registry — never from numbers in this file.
const { normalizeType, textFor, threadParts, capabilities, charCount } = require('../platforms');

const DEFAULT_PREFIX = { x: 'X', linkedin: 'LINKEDIN', reddit: 'REDDIT', bluesky: 'BLUESKY', webhook: 'WEBHOOK', sandbox: 'SANDBOX' };
const TYPES = Object.keys(DEFAULT_PREFIX);
const REQUIRED = {
  x: [['API_KEY', 'API_SECRET', 'ACCESS_TOKEN', 'ACCESS_SECRET'], ['OAUTH2_USER_TOKEN']],
  linkedin: [['ACCESS_TOKEN', 'AUTHOR_URN']],
  reddit: [['ACCESS_TOKEN'], ['CLIENT_ID', 'CLIENT_SECRET', 'USERNAME', 'PASSWORD']],
  bluesky: [['IDENTIFIER', 'APP_PASSWORD']],
  webhook: [['URL']],
  sandbox: [[]],
};

function envFor(channel, env = process.env) {
  const type = normalizeType(channel.type);
  const prefix = (channel.envPrefix || DEFAULT_PREFIX[type] || type).toUpperCase();
  return (key) => env[`${prefix}_${key}`] || '';
}

/** Which env vars are set/missing — never returns secret values. */
function credentialStatus(channel, env = process.env) {
  const type = normalizeType(channel.type);
  const get = envFor(channel, env);
  const prefix = (channel.envPrefix || DEFAULT_PREFIX[type] || type).toUpperCase();
  const sets = REQUIRED[type] || [[]];
  if (type === 'webhook' && channel.config && channel.config.url) return { ready: true, prefix, missing: [] };
  for (const set of sets) if (set.every((k) => get(k))) return { ready: true, prefix, missing: [] };
  return { ready: false, prefix, missing: sets[0].map((k) => `${prefix}_${k}`) };
}

async function ok(res, label) {
  if (res.ok) return res.status === 204 ? {} : res.json().catch(() => ({}));
  const body = await res.text().catch(() => '');
  const err = new Error(`${label} HTTP ${res.status}: ${body.slice(0, 500)}`);
  err.status = res.status;
  throw err;
}

// ---------- X (Twitter) API v2 ----------
const pct = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
function oauth1Header({ method, url, consumerKey, consumerSecret, token, tokenSecret, nonce, timestamp }) {
  const p = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce || crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp || Math.floor(Date.now() / 1000)),
    oauth_token: token,
    oauth_version: '1.0',
  };
  const base = [method.toUpperCase(), pct(url), pct(Object.keys(p).sort().map((k) => `${pct(k)}=${pct(p[k])}`).join('&'))].join('&');
  p.oauth_signature = crypto.createHmac('sha1', `${pct(consumerSecret)}&${pct(tokenSecret)}`).update(base).digest('base64');
  return `OAuth ${Object.keys(p).sort().map((k) => `${pct(k)}="${pct(p[k])}"`).join(', ')}`;
}

async function publishX(channel, post, { fetch, env, progress, onProgress }) {
  const get = envFor(channel, env);
  const url = 'https://api.twitter.com/2/tweets';
  const auth = () => (get('OAUTH2_USER_TOKEN')
    ? `Bearer ${get('OAUTH2_USER_TOKEN')}`
    : oauth1Header({ method: 'POST', url, consumerKey: get('API_KEY'), consumerSecret: get('API_SECRET'), token: get('ACCESS_TOKEN'), tokenSecret: get('ACCESS_SECRET') }));
  const caps = capabilities('x');
  const parts = threadParts(post, 'x');
  for (const p of parts) if (charCount(p) > caps.textLimit) throw new Error(`${caps.label} post exceeds ${caps.textLimit} characters (${charCount(p)}). Shorten it or split with a line containing ---`);
  // Resume a half-published thread instead of posting its first tweets again. Progress is only
  // reused when it was recorded for this exact thread text.
  const contentHash = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const ids = progress && progress.contentHash === contentHash && Array.isArray(progress.remoteIds) && progress.remoteIds.length <= parts.length
    ? progress.remoteIds.slice()
    : [];
  for (let i = ids.length; i < parts.length; i++) {
    const body = { text: parts[i] };
    if (ids.length) body.reply = { in_reply_to_tweet_id: ids[ids.length - 1] };
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth() }, body: JSON.stringify(body) });
    const data = await ok(res, 'X API');
    const tweetId = data && data.data && data.data.id;
    if (!tweetId) throw new Error('X API returned a success status with no tweet id');
    ids.push(String(tweetId));
    if (onProgress) await onProgress({ contentHash, parts: parts.length, remoteIds: ids.slice() });
  }
  return { remoteId: ids[0], remoteIds: ids, url: ids[0] ? `https://x.com/i/status/${ids[0]}` : null };
}

// ---------- LinkedIn UGC ----------
async function publishLinkedIn(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const caps = capabilities('linkedin');
  const { text } = textFor(post, 'linkedin');
  if (charCount(text) > caps.textLimit) throw new Error(`${caps.label} post exceeds ${caps.textLimit} characters (${charCount(text)})`);
  const res = await fetch('https://api.linkedin.com/v2/ugcPosts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${get('ACCESS_TOKEN')}`, 'X-Restli-Protocol-Version': '2.0.0' },
    body: JSON.stringify({
      author: get('AUTHOR_URN'),
      lifecycleState: 'PUBLISHED',
      specificContent: { 'com.linkedin.ugc.ShareContent': { shareCommentary: { text }, shareMediaCategory: 'NONE' } },
      visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
    }),
  });
  const data = await ok(res, 'LinkedIn API');
  const id = data.id || res.headers.get('x-restli-id');
  if (!id) throw new Error('LinkedIn API returned a success status with no post id');
  return { remoteId: id, url: `https://www.linkedin.com/feed/update/${id}` };
}

// ---------- Reddit ----------
async function redditToken(get, fetch) {
  if (get('ACCESS_TOKEN')) return get('ACCESS_TOKEN');
  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${get('CLIENT_ID')}:${get('CLIENT_SECRET')}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': get('USER_AGENT') || 'open-post/1.0 (+https://github.com/CodesbyFebin/Open-Post)',
    },
    body: new URLSearchParams({ grant_type: 'password', username: get('USERNAME'), password: get('PASSWORD') }).toString(),
  });
  const data = await ok(res, 'Reddit OAuth');
  if (!data.access_token) throw new Error(`Reddit OAuth failed: ${JSON.stringify(data).slice(0, 200)}`);
  return data.access_token;
}

async function publishReddit(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const sr = (channel.config && channel.config.subreddit) || get('SUBREDDIT');
  if (!sr) throw new Error('Reddit channel needs config.subreddit (or REDDIT_SUBREDDIT)');
  const caps = capabilities('reddit');
  const { text, title } = textFor(post, 'reddit');
  const rawTitle = String(title || text.split('\n')[0] || '');
  // An explicit title must fit; a title derived from the first line is trimmed to the limit.
  if (typeof title === 'string' && charCount(title) > caps.titleLimit) throw new Error(`${caps.label} title exceeds ${caps.titleLimit} characters (${charCount(title)})`);
  const finalTitle = [...rawTitle].slice(0, caps.titleLimit).join('');
  const token = await redditToken(get, fetch);
  const res = await fetch('https://oauth.reddit.com/api/submit', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': get('USER_AGENT') || 'open-post/1.0 (+https://github.com/CodesbyFebin/Open-Post)' },
    body: new URLSearchParams({ api_type: 'json', kind: 'self', sr: sr.replace(/^r\//, ''), title: finalTitle, text }).toString(),
  });
  const data = await ok(res, 'Reddit API');
  const errs = data && data.json && data.json.errors;
  if (errs && errs.length) throw new Error(`Reddit rejected post: ${JSON.stringify(errs)}`);
  const d = (data && data.json && data.json.data) || {};
  const rid = d.name || d.id;
  if (!rid) throw new Error('Reddit API returned a success status with no post id');
  return { remoteId: rid, url: d.url || null };
}

// ---------- Bluesky (AT Protocol) ----------
function buildFacets(text) {
  const facets = [];
  const enc = new TextEncoder();
  const byteIndex = (i) => enc.encode(text.slice(0, i)).length;
  for (const m of text.matchAll(/https?:\/\/[^\s)]+/g)) {
    facets.push({ index: { byteStart: byteIndex(m.index), byteEnd: byteIndex(m.index + m[0].length) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] });
  }
  for (const m of text.matchAll(/(^|\s)#([\p{L}\p{N}_]+)/gu)) {
    const start = m.index + m[1].length;
    facets.push({ index: { byteStart: byteIndex(start), byteEnd: byteIndex(start + m[2].length + 1) }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[2] }] });
  }
  return facets;
}

async function publishBluesky(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const service = get('SERVICE') || 'https://bsky.social';
  const caps = capabilities('bluesky');
  const { text } = textFor(post, 'bluesky');
  if (charCount(text) > caps.textLimit) throw new Error(`${caps.label} post exceeds ${caps.textLimit} characters (${charCount(text)})`);
  const sres = await fetch(`${service}/xrpc/com.atproto.server.createSession`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: get('IDENTIFIER'), password: get('APP_PASSWORD') }),
  });
  const session = await ok(sres, 'Bluesky auth');
  if (!session || !session.accessJwt || !session.did) throw new Error('Bluesky auth returned no session');
  const record = { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString() };
  const facets = buildFacets(text);
  if (facets.length) record.facets = facets;
  const pres = await fetch(`${service}/xrpc/com.atproto.repo.createRecord`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessJwt}` },
    body: JSON.stringify({ repo: session.did, collection: 'app.bsky.feed.post', record }),
  });
  const data = await ok(pres, 'Bluesky createRecord');
  if (!data || !data.uri) throw new Error('Bluesky createRecord returned a success status with no record uri');
  return { remoteId: data.uri, url: `https://bsky.app/profile/${session.handle}/post/${data.uri.split('/').pop()}` };
}

// ---------- Webhook ----------
async function publishWebhook(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const url = (channel.config && channel.config.url) || get('URL');
  if (!url) throw new Error('Webhook channel needs config.url or WEBHOOK_URL');
  const target = await assertSafeWebhookUrl(url, { env });
  const body = JSON.stringify({
    event: 'post.publish',
    channel: { id: channel.id, name: channel.name, type: channel.type },
    post: { id: post.id, content: post.content, platformOverrides: post.platformOverrides, tags: post.tags, scheduledFor: post.scheduledFor },
    sentAt: new Date().toISOString(),
  });
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'open-post-webhook/1.0', 'X-Open-Post-Event': 'post.publish' };
  const secret = get('SECRET');
  if (secret) headers['X-Open-Post-Signature'] = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  // Redirects are not followed: a 3xx could point at an internal address that passed the guard.
  const res = await fetch(target, { method: 'POST', headers, body, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) throw new Error(`Webhook answered with a redirect (HTTP ${res.status}); redirects are not followed`);
  if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
  let remoteId = null;
  try { const j = await res.json(); remoteId = j && (j.id || j.remoteId) ? String(j.id || j.remoteId) : null; } catch (_) { /* non-JSON response is fine */ }
  return { remoteId, url: null, httpStatus: res.status };
}

// ---------- Sandbox ----------
async function publishSandbox(channel, post) {
  // Explicit sandbox: nothing leaves the machine. The result says so plainly — no fake URLs.
  return { sandbox: true, remoteId: null, url: null, preview: textFor(post, normalizeType(channel.config && channel.config.simulate) || 'x').text };
}

const DRIVERS = { x: publishX, linkedin: publishLinkedIn, reddit: publishReddit, bluesky: publishBluesky, webhook: publishWebhook, sandbox: publishSandbox };

/**
 * Publish one post to one channel.
 * opts.sandbox (global SANDBOX_MODE) routes every channel to the sandbox driver.
 */
/** Every outbound request gets a hard timeout (OP-11). PUBLISH_TIMEOUT_MS=0 turns it off. */
function withTimeout(fetchImpl, timeoutMs, label) {
  if (!(timeoutMs > 0)) return fetchImpl;
  return async (url, init = {}) => {
    const signal = init.signal || AbortSignal.timeout(timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal });
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new Error(`${label} request timed out after ${timeoutMs} ms`, { cause: err });
      throw err;
    }
  };
}

async function publish(channel, post, opts = {}) {
  const env = opts.env || process.env;
  const timeoutMs = Number(opts.timeoutMs || env.PUBLISH_TIMEOUT_MS || 15000);
  const fetchImpl = withTimeout(opts.fetch || globalThis.fetch, timeoutMs, 'Publishing');
  const type = normalizeType(channel.type);
  if (opts.sandbox) return { ...(await publishSandbox({ ...channel, config: { simulate: type } }, post)), forcedBySandboxMode: true };
  const driver = DRIVERS[type];
  if (!driver) throw new Error(`Unsupported channel type: ${channel.type}`);
  const status = credentialStatus(channel, env);
  if (!status.ready) throw new Error(`Channel "${channel.name}" is missing env vars: ${status.missing.join(', ')}`);
  return driver(channel, post, { fetch: fetchImpl, env, progress: opts.progress, onProgress: opts.onProgress });
}

module.exports = { publish, credentialStatus, normalizeType, oauth1Header, buildFacets, TYPES, DEFAULT_PREFIX };
