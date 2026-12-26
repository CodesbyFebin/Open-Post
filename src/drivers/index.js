'use strict';
/**
 * Channel drivers. Secrets are read ONLY from environment variables.
 * A channel stores an `envPrefix` (e.g. "X", "X_BRAND2") and non-secret
 * config (subreddit, webhook URL). The driver resolves `${envPrefix}_<KEY>`.
 */
const crypto = require('crypto');
const fs = require('fs');
const { assertSafeWebhookUrl } = require('../net-guard');
// Limits and the per-platform text come from the registry — never from numbers in this file.
const { normalizeType, textFor, threadParts, capabilities, charCount } = require('../platforms');

const DEFAULT_PREFIX = {
  x: 'X', linkedin: 'LINKEDIN', reddit: 'REDDIT', bluesky: 'BLUESKY', webhook: 'WEBHOOK', sandbox: 'SANDBOX',
  mastodon: 'MASTODON', telegram: 'TELEGRAM', discord: 'DISCORD', wordpress: 'WORDPRESS', facebook: 'FACEBOOK',
  threads: 'THREADS', instagram: 'INSTAGRAM', pinterest: 'PINTEREST', youtube: 'YOUTUBE', tiktok: 'TIKTOK',
};
const TYPES = Object.keys(DEFAULT_PREFIX);
const REQUIRED = {
  x: [['API_KEY', 'API_SECRET', 'ACCESS_TOKEN', 'ACCESS_SECRET'], ['OAUTH2_USER_TOKEN']],
  linkedin: [['ACCESS_TOKEN', 'AUTHOR_URN']],
  reddit: [['ACCESS_TOKEN'], ['CLIENT_ID', 'CLIENT_SECRET', 'USERNAME', 'PASSWORD']],
  bluesky: [['IDENTIFIER', 'APP_PASSWORD']],
  webhook: [['URL']],
  sandbox: [[]],
  mastodon: [['INSTANCE', 'ACCESS_TOKEN']],
  telegram: [['BOT_TOKEN', 'CHAT_ID']],
  discord: [['WEBHOOK_URL']],
  wordpress: [['URL', 'USERNAME', 'APP_PASSWORD']],
  facebook: [['PAGE_ID', 'PAGE_ACCESS_TOKEN']],
  threads: [['USER_ID', 'ACCESS_TOKEN']],
  instagram: [['USER_ID', 'ACCESS_TOKEN']],
  pinterest: [['ACCESS_TOKEN', 'BOARD_ID']],
  youtube: [['ACCESS_TOKEN']],
  tiktok: [['ACCESS_TOKEN']],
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

/** Media assets on a post: [{ id, kind, bytes, sha256, path, url, contentType }] resolved by the service. */
function mediaOf(post) { return Array.isArray(post.media) ? post.media : []; }
function mediaBlob(asset) { return new Blob([fs.readFileSync(asset.path)], { type: asset.contentType }); }
/** Resume a thread from the checkpoint a previous attempt saved (only when the text is unchanged). */
function threadCheckpoint(parts, progress) {
  const contentHash = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const ids = progress && progress.contentHash === contentHash && Array.isArray(progress.remoteIds) && progress.remoteIds.length <= parts.length
    ? progress.remoteIds.slice()
    : [];
  return { contentHash, ids };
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

async function publishX(channel, post, { fetch, env, progress, onProgress, accessToken }) {
  const get = envFor(channel, env);
  const url = 'https://api.twitter.com/2/tweets';
  const token = accessToken || get('OAUTH2_USER_TOKEN');
  const auth = () => (token
    ? `Bearer ${token}`
    : oauth1Header({ method: 'POST', url, consumerKey: get('API_KEY'), consumerSecret: get('API_SECRET'), token: get('ACCESS_TOKEN'), tokenSecret: get('ACCESS_SECRET') }));
  const caps = capabilities('x');
  const parts = threadParts(post, 'x');
  for (const p of parts) if (charCount(p) > caps.textLimit) throw new Error(`${caps.label} post exceeds ${caps.textLimit} characters (${charCount(p)}). Shorten it or split with a line containing ---`);
  const media = mediaOf(post);
  for (const m of media) if (m.kind === 'video') throw new Error('X video upload is not implemented yet — images and GIFs only');
  // Resume a half-published thread instead of posting its first tweets again. Progress is only
  // reused when it was recorded for this exact thread text.
  const { contentHash, ids } = threadCheckpoint(parts, progress);
  // Media goes on the first tweet only, and only when that tweet has not been posted yet.
  let mediaIds = null;
  if (media.length && ids.length === 0) {
    mediaIds = [];
    for (const m of media) {
      const form = new FormData();
      form.append('media', mediaBlob(m), m.filename || m.id);
      form.append('media_category', m.kind === 'gif' ? 'tweet_gif' : 'tweet_image');
      const res = await fetch('https://api.x.com/2/media/upload', { method: 'POST', headers: { Authorization: auth() }, body: form });
      const data = await ok(res, 'X media');
      const mediaId = data && data.data && (data.data.id || data.data.media_id_string);
      if (!mediaId) throw new Error('X media upload returned no media id');
      mediaIds.push(String(mediaId));
    }
  }
  for (let i = ids.length; i < parts.length; i++) {
    const body = { text: parts[i] };
    if (i === 0 && mediaIds && mediaIds.length) body.media = { media_ids: mediaIds };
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
// LinkedIn Images API: initializeUpload → PUT the bytes to the returned uploadUrl → urn:li:image:…
async function uploadLinkedInImage(media, { fetch, token, owner, version }) {
  const init = await ok(await fetch('https://api.linkedin.com/rest/images?action=initializeUpload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0' },
    body: JSON.stringify({ initializeUploadRequest: { owner } }),
  }), 'LinkedIn image initialize');
  const uploadUrl = init && init.value && init.value.uploadUrl;
  const imageUrn = init && init.value && init.value.image;
  if (!uploadUrl || !imageUrn) throw new Error('LinkedIn image upload did not return an uploadUrl and an image URN');
  const put = await fetch(uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': media.contentType }, body: mediaBlob(media) });
  if (!put.ok) throw new Error(`LinkedIn image upload failed: HTTP ${put.status}`);
  return imageUrn;
}

async function publishLinkedIn(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const caps = capabilities('linkedin');
  const token = accessToken || get('ACCESS_TOKEN');
  const author = get('AUTHOR_URN');
  const version = get('VERSION') || env.LINKEDIN_VERSION || '202606';
  const { text } = textFor(post, 'linkedin');
  if (charCount(text) > caps.textLimit) throw new Error(`${caps.label} post exceeds ${caps.textLimit} characters (${charCount(text)})`);
  const media = mediaOf(post);
  for (const m of media) if (m.kind !== 'image') throw new Error('LinkedIn video upload is not implemented yet — images only');
  const urns = [];
  for (const m of media) urns.push(await uploadLinkedInImage(m, { fetch, token, owner: author, version }));
  const shareContent = { shareCommentary: { text }, shareMediaCategory: urns.length ? 'IMAGE' : 'NONE' };
  if (urns.length) shareContent.media = urns.map((urn) => ({ status: 'READY', media: urn }));
  const res = await fetch('https://api.linkedin.com/v2/ugcPosts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Restli-Protocol-Version': '2.0.0' },
    body: JSON.stringify({
      author,
      lifecycleState: 'PUBLISHED',
      specificContent: { 'com.linkedin.ugc.ShareContent': shareContent },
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


// ---------- Mastodon (RC2.3) ----------
async function publishMastodon(channel, post, { fetch, env, progress, onProgress, accessToken }) {
  const get = envFor(channel, env);
  const base = String(get('INSTANCE') || env.MASTODON_INSTANCE || '').replace(/\/+$/, '');
  const token = accessToken || get('ACCESS_TOKEN');
  if (!base) throw new Error('Mastodon channel needs MASTODON_INSTANCE (e.g. https://mastodon.social)');
  const caps = capabilities('mastodon');
  const mediaIds = [];
  for (const m of mediaOf(post)) {
    const form = new FormData();
    form.append('file', mediaBlob(m), m.filename || m.id);
    const res = await fetch(`${base}/api/v2/media`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    const data = await ok(res, 'Mastodon media');
    if (!data || !data.id) throw new Error('Mastodon media upload returned no id');
    mediaIds.push(String(data.id));
  }
  const parts = threadParts(post, 'mastodon');
  for (const p of parts) if (charCount(p) > caps.textLimit) throw new Error(`Mastodon post exceeds ${caps.textLimit} characters (${charCount(p)})`);
  const { contentHash, ids } = threadCheckpoint(parts, progress);
  let firstUrl = null;
  for (let i = ids.length; i < parts.length; i++) {
    const body = { status: parts[i], visibility: 'public' };
    if (mediaIds.length && i === 0) body.media_ids = mediaIds;
    if (ids.length) body.in_reply_to_id = ids[ids.length - 1];
    const res = await fetch(`${base}/api/v1/statuses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': `${post.id}:${i}` },
      body: JSON.stringify(body),
    });
    const data = await ok(res, 'Mastodon API');
    if (!data || !data.id) throw new Error('Mastodon API returned a success status with no status id');
    ids.push(String(data.id));
    if (i === 0) firstUrl = data.url || null;
    if (onProgress) await onProgress({ contentHash, remoteIds: ids.slice() });
  }
  return { remoteId: ids[0], remoteIds: ids, url: firstUrl };
}

// ---------- Telegram ----------
async function publishTelegram(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const base = `https://api.telegram.org/bot${get('BOT_TOKEN')}`;
  const { text } = textFor(post, 'telegram');
  const media = mediaOf(post);
  let res;
  if (media.length) {
    const form = new FormData();
    form.append('chat_id', get('CHAT_ID'));
    form.append('caption', text.slice(0, 1024));
    form.append('photo', mediaBlob(media[0]), media[0].filename || 'photo');
    res = await fetch(`${base}/sendPhoto`, { method: 'POST', body: form });
  } else {
    res = await fetch(`${base}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: get('CHAT_ID'), text }) });
  }
  const data = await ok(res, 'Telegram API');
  if (!data || !data.ok || !data.result || !data.result.message_id) throw new Error('Telegram API returned no message id');
  return { remoteId: String(data.result.message_id), url: null };
}

// ---------- Discord (webhook) ----------
async function publishDiscord(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const url = (channel.config && channel.config.url) || get('WEBHOOK_URL');
  if (!url) throw new Error('Discord channel needs config.url or DISCORD_WEBHOOK_URL');
  const target = await assertSafeWebhookUrl(url, { env });
  target.searchParams.set('wait', 'true');
  const { text } = textFor(post, 'discord');
  const media = mediaOf(post);
  let res;
  if (media.length) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify({ content: text }));
    form.append('files[0]', mediaBlob(media[0]), media[0].filename || 'file');
    res = await fetch(target, { method: 'POST', body: form, redirect: 'manual' });
  } else {
    res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text }), redirect: 'manual' });
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`Discord answered with a redirect (HTTP ${res.status}); redirects are not followed`);
  if (!res.ok) throw new Error(`Discord webhook HTTP ${res.status}`);
  let id = null;
  try { const j = await res.json(); id = j && j.id ? String(j.id) : null; } catch (_) { /* 204, no body */ }
  return { remoteId: id, url: null };
}

// ---------- WordPress ----------
async function publishWordPress(channel, post, { fetch, env }) {
  const get = envFor(channel, env);
  const base = String(get('URL')).replace(/\/+$/, '');
  if (!base) throw new Error('WordPress channel needs WORDPRESS_URL');
  const auth = `Basic ${Buffer.from(`${get('USERNAME')}:${get('APP_PASSWORD')}`).toString('base64')}`;
  const caps = capabilities('wordpress');
  const { text, title } = textFor(post, 'wordpress');
  const postTitle = [...String(title || text.split('\n')[0] || '')].slice(0, caps.titleLimit).join('');
  let featured = null;
  const media = mediaOf(post);
  if (media.length) {
    const m = media[0];
    const up = await fetch(`${base}/wp-json/wp/v2/media`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': m.contentType, 'Content-Disposition': `attachment; filename="${m.filename || m.id}"` },
      body: mediaBlob(m),
    });
    const md = await ok(up, 'WordPress media');
    if (!md || !md.id) throw new Error('WordPress media upload returned no id');
    featured = md.id;
  }
  const res = await fetch(`${base}/wp-json/wp/v2/posts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth },
    body: JSON.stringify({ title: postTitle, content: text, status: 'publish', ...(featured ? { featured_media: featured } : {}) }),
  });
  const data = await ok(res, 'WordPress API');
  if (!data || !data.id) throw new Error('WordPress API returned a success status with no post id');
  return { remoteId: String(data.id), url: data.link || null };
}

// ---------- Facebook page ----------
async function publishFacebook(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const token = accessToken || get('PAGE_ACCESS_TOKEN');
  const pageId = get('PAGE_ID');
  const { text } = textFor(post, 'facebook');
  const media = mediaOf(post);
  if (media.length && !media[0].url) throw new Error('Facebook fetches media by URL — set PUBLIC_URL so the asset can be reached');
  const base = `https://graph.facebook.com/v21.0/${pageId}`;
  const res = media.length
    ? await fetch(`${base}/photos`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: media[0].url, caption: text, access_token: token }) })
    : await fetch(`${base}/feed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text, access_token: token }) });
  const data = await ok(res, 'Facebook API');
  if (!data || (!data.id && !data.post_id)) throw new Error('Facebook API returned a success status with no post id');
  return { remoteId: String(data.post_id || data.id), url: null };
}

// ---------- Threads ----------
async function publishThreads(channel, post, { fetch, env, progress, onProgress, accessToken }) {
  const get = envFor(channel, env);
  const token = accessToken || get('ACCESS_TOKEN');
  const userId = get('USER_ID');
  const base = `https://graph.threads.net/v1.0/${userId}`;
  const parts = threadParts(post, 'threads');
  const media = mediaOf(post);
  if (media.length && !media[0].url) throw new Error('Threads fetches media by URL — set PUBLIC_URL so the asset can be reached');
  const { contentHash, ids } = threadCheckpoint(parts, progress);
  for (let i = ids.length; i < parts.length; i++) {
    const create = { media_type: media.length && i === 0 ? 'IMAGE' : 'TEXT', text: parts[i], access_token: token };
    if (media.length && i === 0) create.image_url = media[0].url;
    const c = await ok(await fetch(`${base}/threads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(create) }), 'Threads API');
    if (!c || !c.id) throw new Error('Threads API returned no container id');
    const p = await ok(await fetch(`${base}/threads_publish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ creation_id: c.id, access_token: token }) }), 'Threads API');
    if (!p || !p.id) throw new Error('Threads API returned no post id');
    ids.push(String(p.id));
    if (onProgress) await onProgress({ contentHash, remoteIds: ids.slice() });
  }
  return { remoteId: ids[0], remoteIds: ids, url: null };
}

// ---------- Instagram (Instagram Graph API) ----------
async function publishInstagram(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const token = accessToken || get('ACCESS_TOKEN');
  const userId = get('USER_ID');
  const { text } = textFor(post, 'instagram');
  const media = mediaOf(post);
  if (!media.length) throw new Error('Instagram needs an image or video');
  const m = media[0];
  if (!m.url) throw new Error('Instagram fetches media by URL — set PUBLIC_URL so the asset can be reached');
  const base = `https://graph.facebook.com/v21.0/${userId}`;
  const container = await ok(await fetch(`${base}/media`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ [m.kind === 'video' ? 'video_url' : 'image_url']: m.url, caption: text, access_token: token }),
  }), 'Instagram API');
  if (!container || !container.id) throw new Error('Instagram API returned no container id');
  const published = await ok(await fetch(`${base}/media_publish`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ creation_id: container.id, access_token: token }),
  }), 'Instagram API');
  if (!published || !published.id) throw new Error('Instagram API returned no post id');
  return { remoteId: String(published.id), url: null };
}

// ---------- Pinterest ----------
async function publishPinterest(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const token = accessToken || get('ACCESS_TOKEN');
  const { text, title } = textFor(post, 'pinterest');
  const media = mediaOf(post);
  if (!media.length || !media[0].url) throw new Error('Pinterest needs an image and PUBLIC_URL so it can be fetched');
  const res = await fetch('https://api.pinterest.com/v5/pins', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ board_id: get('BOARD_ID'), title: title || undefined, description: text, media_source: { source_type: 'image_url', url: media[0].url } }),
  });
  const data = await ok(res, 'Pinterest API');
  if (!data || !data.id) throw new Error('Pinterest API returned no pin id');
  return { remoteId: String(data.id), url: null };
}

// ---------- YouTube (resumable upload) ----------
async function publishYouTube(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const token = accessToken || get('ACCESS_TOKEN');
  const caps = capabilities('youtube');
  const video = mediaOf(post).find((m) => m.kind === 'video');
  if (!video) throw new Error('YouTube needs a video file');
  const { text, title } = textFor(post, 'youtube');
  const snippet = { title: [...String(title || text.split('\n')[0] || 'Untitled')].slice(0, caps.titleLimit).join(''), description: text, categoryId: '22' };
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Upload-Content-Type': video.contentType, 'X-Upload-Content-Length': String(video.bytes) },
    body: JSON.stringify({ snippet, status: { privacyStatus: 'public' } }),
  });
  const location = init.headers.get('location');
  if (!init.ok || !location) throw new Error(`YouTube upload could not start: HTTP ${init.status}`);
  const put = await fetch(location, { method: 'PUT', headers: { 'Content-Type': video.contentType }, body: mediaBlob(video) });
  const data = await ok(put, 'YouTube API');
  if (!data || !data.id) throw new Error('YouTube API returned no video id');
  return { remoteId: String(data.id), url: `https://www.youtube.com/watch?v=${data.id}` };
}

// ---------- TikTok (pull from URL) ----------
async function publishTikTok(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const token = accessToken || get('ACCESS_TOKEN');
  const video = mediaOf(post).find((m) => m.kind === 'video');
  if (!video) throw new Error('TikTok needs a video file');
  if (!video.url) throw new Error('TikTok pulls the video by URL — set PUBLIC_URL so the asset can be reached');
  const { text } = textFor(post, 'tiktok');
  const res = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ post_info: { title: text.slice(0, 2200) }, source_info: { source: 'PULL_FROM_URL', video_url: video.url } }),
  });
  const data = await ok(res, 'TikTok API');
  const id = data && data.data && data.data.publish_id;
  if (!id) throw new Error('TikTok API returned no publish id');
  return { remoteId: String(id), url: null };
}

// ---------- Reconciliation (RC2.4) ----------
// Called before a retry for a delivery whose outcome is unknown (a timeout after sending).
// Returns { remoteId, url } when the post is already there, null when it is safe to send again.
async function reconcileMastodon(channel, post, { fetch, env, accessToken }) {
  const get = envFor(channel, env);
  const base = String(get('INSTANCE') || env.MASTODON_INSTANCE || '').replace(/\/+$/, '');
  const token = accessToken || get('ACCESS_TOKEN');
  const first = threadParts(post, 'mastodon')[0] || '';
  const me = await ok(await fetch(`${base}/api/v1/accounts/verify_credentials`, { headers: { Authorization: `Bearer ${token}` } }), 'Mastodon API');
  const list = await ok(await fetch(`${base}/api/v1/accounts/${me.id}/statuses?limit=20`, { headers: { Authorization: `Bearer ${token}` } }), 'Mastodon API');
  const needle = first.slice(0, 60);
  const hit = (Array.isArray(list) ? list : []).find((s) => s && typeof s.content === 'string' && s.content.replace(/<[^>]+>/g, '').includes(needle));
  return hit ? { remoteId: String(hit.id), url: hit.url || null } : null;
}
const RECONCILERS = { mastodon: reconcileMastodon };

async function reconcile(channel, post, opts = {}) {
  const fn = RECONCILERS[normalizeType(channel.type)];
  if (!fn) return null;
  return fn(channel, post, opts);
}

const DRIVERS = {
  x: publishX, linkedin: publishLinkedIn, reddit: publishReddit, bluesky: publishBluesky, webhook: publishWebhook, sandbox: publishSandbox,
  mastodon: publishMastodon, telegram: publishTelegram, discord: publishDiscord, wordpress: publishWordPress, facebook: publishFacebook,
  threads: publishThreads, instagram: publishInstagram, pinterest: publishPinterest, youtube: publishYouTube, tiktok: publishTikTok,
};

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
  if (!status.ready && !opts.accessToken) throw new Error(`Channel "${channel.name}" is missing env vars: ${status.missing.join(', ')}`);
  return driver(channel, post, { fetch: fetchImpl, env, progress: opts.progress, onProgress: opts.onProgress, accessToken: opts.accessToken });
}

module.exports = { publish, reconcile, credentialStatus, normalizeType, oauth1Header, buildFacets, TYPES, DEFAULT_PREFIX };
