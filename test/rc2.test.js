'use strict';
/** RC2.1 – RC2.4: token store + OAuth, media vault, the ten new adapters, reconciliation. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, fakeFetch, tmpDir } = require('./helpers');
const drivers = require('../src/drivers');
const tokens = require('../src/tokens');
const oauth = require('../src/oauth');
const { MediaVault } = require('../src/media');
const { openStore } = require('../src/store');

const KEY = crypto.randomBytes(32).toString('hex');

// ---------- RC2.1: the encrypted token store ----------
test('RC2.1: tokens are encrypted at rest and bound to their channel', () => {
  const key = tokens.keyFromEnv({ TOKEN_ENCRYPTION_KEY: KEY });
  assert.equal(key.length, 32);
  const blob = tokens.encrypt('secret-token', key, 'ch_1:accessToken');
  assert.notEqual(blob.value, 'secret-token');
  assert.equal(tokens.decrypt(blob, key, 'ch_1:accessToken'), 'secret-token');
  assert.throws(() => tokens.decrypt(blob, key, 'ch_2:accessToken'), 'a blob copied to another channel does not decrypt');
  assert.throws(() => tokens.keyFromEnv({ TOKEN_ENCRYPTION_KEY: 'too-short' }), /32 bytes/);
  assert.equal(tokens.keyFromEnv({}), null);
});

test('RC2.1: OAuth start builds an authorize URL and callback stores encrypted tokens', async (t) => {
  const fetch = fakeFetch({ 'api.pinterest.com/v5/oauth/token': [200, { access_token: 'AT-live-1', refresh_token: 'RT-live-1', expires_in: 3600, scope: 'pins:write' }] });
  const ctx = await startApp({ env: { TOKEN_ENCRYPTION_KEY: KEY, PUBLIC_URL: 'https://post.example.com', PINTEREST_CLIENT_ID: 'cid', PINTEREST_CLIENT_SECRET: 'csecret' }, fetch });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'pinterest', name: 'boards' });

  const start = await ctx.api('GET', `/api/oauth/pinterest/start?channelId=${ch.body.id}`);
  assert.equal(start.status, 200);
  const u = new URL(start.body.url);
  assert.equal(u.origin + u.pathname, 'https://www.pinterest.com/oauth/');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://post.example.com/api/oauth/pinterest/callback');
  assert.equal(u.searchParams.get('state'), start.body.state);

  const cb = await ctx.api('GET', `/api/oauth/pinterest/callback?code=the-code&state=${start.body.state}`);
  assert.equal(cb.status, 200);
  assert.equal(cb.body.connected, true);
  assert.equal(cb.body.expiresAt !== null, true);

  const doc = ctx.store.get('tokens', ch.body.id);
  assert.ok(doc.accessToken.value && doc.accessToken.iv && doc.accessToken.tag, 'stored encrypted');
  assert.ok(!JSON.stringify(doc).includes('AT-live-1'), 'the plaintext token is not in the store');
  const view = (await ctx.api('GET', `/api/channels/${ch.body.id}`)).body;
  assert.equal(view.credentials.connected, true);
  assert.equal(view.credentials.via, 'oauth');
  assert.ok(!JSON.stringify(view).includes('AT-live-1'), 'the token never leaves the server');
  assert.deepEqual(view.credentials.scopes, ['pins:write']);

  // The state is single use.
  assert.equal((await ctx.api('GET', `/api/oauth/pinterest/callback?code=again&state=${start.body.state}`)).status, 400);
  assert.equal((await ctx.api('GET', '/api/oauth/pinterest/callback?code=x&state=nope')).status, 400);
});

test('RC2.1: an expiring token refreshes once under a lease, and a failed refresh marks the channel', async (t) => {
  const fetch = fakeFetch({
    'api.pinterest.com/v5/oauth/token': (url, init) => {
      const body = new URLSearchParams(init.body);
      if (body.get('grant_type') === 'refresh_token') return [200, { access_token: 'AT-new', refresh_token: 'RT-new', expires_in: 3600 }];
      return [200, { access_token: 'AT-old', refresh_token: 'RT-old', expires_in: 3600 }];
    },
  });
  const ctx = await startApp({ env: { TOKEN_ENCRYPTION_KEY: KEY, PUBLIC_URL: 'https://post.example.com', PINTEREST_CLIENT_ID: 'cid', PINTEREST_CLIENT_SECRET: 'csecret' }, fetch });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'pinterest', name: 'boards' });
  const start = await ctx.api('GET', `/api/oauth/pinterest/start?channelId=${ch.body.id}`);
  await ctx.api('GET', `/api/oauth/pinterest/callback?code=c&state=${start.body.state}`);

  // Force the token to look expired.
  ctx.store.update('tokens', ch.body.id, (d) => { d.tokenExpiresAt = new Date(Date.now() - 1000).toISOString(); return d; });
  const fresh = await ctx.svc.accessTokenFor(ctx.svc.getChannel(ch.body.id));
  assert.equal(fresh, 'AT-new');
  assert.equal(ctx.store.get('tokens', ch.body.id).refreshToken !== null, true);
  const stored = tokens.readTokens(ctx.store, ch.body.id, ctx.env);
  assert.equal(stored.refreshToken, 'RT-new', 'the rotated refresh token is kept');

  // A provider error marks the channel as needing a reconnect instead of retrying forever.
  const failFetch = fakeFetch({ 'api.pinterest.com/v5/oauth/token': [400, { error: 'invalid_grant' }] });
  const ctx2 = await startApp({ env: { TOKEN_ENCRYPTION_KEY: KEY, PUBLIC_URL: 'https://post.example.com', PINTEREST_CLIENT_ID: 'cid', PINTEREST_CLIENT_SECRET: 'csecret' }, fetch: failFetch });
  t.after(() => ctx2.close());
  const ch2 = await ctx2.api('POST', '/api/channels', { type: 'pinterest', name: 'b2' });
  tokens.saveTokens(ctx2.store, ch2.body.id, 'pinterest', { accessToken: 'a', refreshToken: 'r', expiresAt: new Date(Date.now() - 1000).toISOString(), scopes: [] }, ctx2.env);
  await assert.rejects(() => ctx2.svc.accessTokenFor(ctx2.svc.getChannel(ch2.body.id)), /Could not refresh/);
  assert.equal(ctx2.store.get('tokens', ch2.body.id).status, 'needs_reauth');
  assert.equal((await ctx2.api('GET', `/api/channels/${ch2.body.id}`)).body.credentials.needsReauth, true);
});

test('RC2.1: provider table covers the OAuth platforms and builds a PKCE challenge', () => {
  for (const type of ['pinterest', 'facebook', 'threads', 'instagram', 'youtube', 'tiktok', 'mastodon']) {
    const p = oauth.providerFor(type, { MASTODON_INSTANCE: 'https://m.example', YOUTUBE_CLIENT_ID: 'c' });
    assert.ok(p && p.authorizeUrl && p.tokenUrl, `${type} has endpoints`);
  }
  const pkce = oauth.newPkce();
  assert.equal(pkce.challenge, crypto.createHash('sha256').update(pkce.verifier).digest('base64url'));
  assert.equal(oauth.providerFor('x', {}), null);
});

// ---------- RC2.2: the media vault ----------
test('RC2.2: media uploads dedupe by sha256 and are served back', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const bytes = Buffer.from('not-really-a-png-but-fine-for-the-vault');
  const up = async (extra = '') => {
    const res = await fetch(`${ctx.base}/api/media?filename=cover.png${extra}`, { method: 'POST', headers: { 'Content-Type': 'image/png', Authorization: 'Bearer test-token' }, body: bytes });
    return { status: res.status, body: await res.json() };
  };
  const first = await up();
  assert.equal(first.status, 201);
  assert.equal(first.body.deduped, false);
  assert.equal(first.body.asset.kind, 'image');
  assert.equal(first.body.asset.bytes, bytes.length);
  const again = await up();
  assert.equal(again.body.deduped, true);
  assert.equal(again.body.asset.id, first.body.asset.id, 'the same bytes give the same asset');
  assert.equal((await ctx.api('GET', '/api/media')).body.length, 1);

  const served = await fetch(`${ctx.base}/api/media/${first.body.asset.id}`, { headers: { Authorization: 'Bearer test-token' } });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await served.arrayBuffer()).toString(), bytes.toString());

  const pub = await fetch(`${ctx.base}/media/${first.body.asset.id}`);
  assert.equal(pub.status, 200, 'public media route for platforms that fetch by URL');

  assert.equal((await fetch(`${ctx.base}/api/media`, { method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: 'Bearer test-token' }, body: 'hello' })).status, 400);
  assert.equal((await ctx.api('DELETE', `/api/media/${first.body.asset.id}`)).status, 200);
  assert.equal((await ctx.api('GET', '/api/media')).body.length, 0);
});

test('RC2.2: a post carries media ids and validation applies per platform', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const up = await fetch(`${ctx.base}/api/media`, { method: 'POST', headers: { 'Content-Type': 'image/png', Authorization: 'Bearer test-token' }, body: Buffer.from('pixels') });
  const asset = (await up.json()).asset;
  const x = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const bsky = await ctx.api('POST', '/api/channels', { type: 'bluesky', name: 'bsky' });
  const sb = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 'sb' });

  assert.equal((await ctx.api('POST', '/api/posts', { content: 'hi', channelIds: [x.body.id], media: ['asset_nope'] })).status, 400);
  const p = await ctx.api('POST', '/api/posts', { content: 'hi', channelIds: [x.body.id, bsky.body.id, sb.body.id], media: [asset.id] });
  assert.equal(p.status, 201);
  assert.deepEqual(p.body.media, [asset.id]);

  const v = await ctx.api('POST', `/api/posts/${p.body.id}/validate`);
  const byType = Object.fromEntries(v.body.channels.map((c) => [c.channelType, c]));
  assert.equal(byType.x.ok, true, 'X accepts an image');
  assert.equal(byType.sandbox.ok, true, 'sandbox accepts media');
  assert.equal(byType.bluesky.ok, false);
  assert.match(byType.bluesky.errors.join(' '), /media publishing is not implemented yet/);

  // An Instagram post without media is refused, with media it is valid (needs PUBLIC_URL to publish).
  const ig = await ctx.api('POST', '/api/channels', { type: 'instagram', name: 'ig' });
  const noMedia = await ctx.api('POST', '/api/posts', { content: 'hello', channelIds: [ig.body.id] });
  assert.match((await ctx.api('POST', `/api/posts/${noMedia.body.id}/validate`)).body.channels[0].errors.join(' '), /needs at least one image or video/);
});

test('RC2.2: X and LinkedIn accept images but refuse video upload for now', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const mk = async (contentType, body) => (await (await fetch(`${ctx.base}/api/media`, { method: 'POST', headers: { 'Content-Type': contentType, Authorization: 'Bearer test-token' }, body })).json()).asset;
  const img = await mk('image/png', Buffer.from('png-bytes'));
  const vid = await mk('video/mp4', Buffer.from('mp4-bytes'));
  const x = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const li = await ctx.api('POST', '/api/channels', { type: 'linkedin', name: 'li' });

  const okPost = await ctx.api('POST', '/api/posts', { content: 'pic', channelIds: [x.body.id, li.body.id], media: [img.id] });
  assert.equal((await ctx.api('POST', `/api/posts/${okPost.body.id}/validate`)).body.ok, true, 'an image is valid on both');

  const vidPost = await ctx.api('POST', '/api/posts', { content: 'clip', channelIds: [x.body.id, li.body.id], media: [vid.id] });
  const v = await ctx.api('POST', `/api/posts/${vidPost.body.id}/validate`);
  for (const c of v.body.channels) {
    assert.equal(c.ok, false, `${c.channelType} refuses video`);
    assert.match(c.errors.join(' '), /video upload is not implemented yet/);
  }
});

test('RC2.2: X uploads media to /2/media/upload and attaches the id to the first tweet', async () => {
  const f = fakeFetch({
    'api.x.com/2/media/upload': [200, { data: { id: 'media-77' } }],
    'api.twitter.com/2/tweets': (url, init, calls) => [201, { data: { id: `t${calls.length}` } }],
  });
  const dir = tmpDir();
  const v = new MediaVault({ store: openStore({ dataDir: dir, driver: 'json' }), dir: `${dir}/media` });
  const put = v.put({ data: Buffer.from('png'), contentType: 'image/png', filename: 'pic.png' });
  const media = { ...put.asset, path: `${v.dir}/${put.asset.file}`, url: null };
  const r = await drivers.publish({ id: 'c', name: 'x', type: 'x' }, P('hello\n---\nsecond', { media: [media] }), { env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: f });
  assert.deepEqual(r.remoteIds, ['t2', 't3']);
  assert.equal(f.calls[0].url, 'https://api.x.com/2/media/upload');
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer u');
  const first = JSON.parse(f.calls[1].init.body);
  assert.deepEqual(first.media.media_ids, ['media-77']);
  assert.equal(first.media.media_ids.length, 1, 'media is attached to the first tweet only');
  assert.equal(JSON.parse(f.calls[2].init.body).media, undefined, 'the second tweet carries no media');
});

test('RC2.2: LinkedIn initializes an image upload, PUTs the bytes and posts with the image URN', async () => {
  const f = fakeFetch({
    'rest/images?action=initializeUpload': [200, { value: { uploadUrl: 'https://api.linkedin.com/dms/upload/1', image: 'urn:li:image:ABC' } }],
    'dms/upload': [201, {}],
    'api.linkedin.com/v2/ugcPosts': [201, { id: 'urn:li:share:1' }],
  });
  const dir = tmpDir();
  const v = new MediaVault({ store: openStore({ dataDir: dir, driver: 'json' }), dir: `${dir}/media` });
  const put = v.put({ data: Buffer.from('png'), contentType: 'image/png', filename: 'pic.png' });
  const media = { ...put.asset, path: `${v.dir}/${put.asset.file}`, url: null };
  const r = await drivers.publish({ id: 'c', name: 'li', type: 'linkedin' }, P('hello', { media: [media] }), { env: { LINKEDIN_ACCESS_TOKEN: 'a', LINKEDIN_AUTHOR_URN: 'urn:li:person:1' }, fetch: f });
  assert.equal(r.remoteId, 'urn:li:share:1');
  assert.equal(f.calls[0].url, 'https://api.linkedin.com/rest/images?action=initializeUpload');
  assert.equal(JSON.parse(f.calls[0].init.body).initializeUploadRequest.owner, 'urn:li:person:1');
  assert.equal(f.calls[0].init.headers['LinkedIn-Version'], '202606');
  assert.equal(f.calls[1].method, undefined);
  assert.equal(f.calls[1].init.method, 'PUT');
  const share = JSON.parse(f.calls[2].init.body).specificContent['com.linkedin.ugc.ShareContent'];
  assert.equal(share.shareMediaCategory, 'IMAGE');
  assert.deepEqual(share.media, [{ status: 'READY', media: 'urn:li:image:ABC' }]);
});

// ---------- RC2.3: the ten new adapters ----------
const P = (content, extra = {}) => ({ id: 'p1', content, platformOverrides: {}, tags: [], ...extra });

test('RC2.3: Mastodon posts a status, a thread and uploads media', async () => {
  let n = 0;
  const f = fakeFetch({
    '/api/v2/media': [200, { id: 'media-1' }],
    '/api/v1/statuses': () => [200, { id: String(100 + ++n), url: `https://m.example/@me/${100 + n}` }],
  });
  const env = { MASTODON_INSTANCE: 'https://m.example', MASTODON_ACCESS_TOKEN: 't' };
  const ch = { id: 'c', name: 'm', type: 'mastodon', config: {} };
  const r = await drivers.publish(ch, P('one\n---\ntwo'), { env, fetch: f });
  assert.deepEqual(r.remoteIds, ['101', '102']);
  assert.equal(JSON.parse(f.calls[1].init.body).in_reply_to_id, '101');
  assert.equal(f.calls[0].init.headers['Idempotency-Key'], 'p1:0');

  const vault = new MediaVault({ store: openStore({ dataDir: tmpDir(), driver: 'json' }), dir: tmpDir() });
  const { asset } = vault.put({ data: Buffer.from('img'), contentType: 'image/png', filename: 'a.png' });
  const media = { ...asset, path: `${vault.dir}/${asset.file}`, url: null };
  const r2 = await drivers.publish(ch, P('with picture', { media: [media] }), { env, fetch: f });
  assert.equal(r2.remoteId, '103');
  assert.equal(f.calls[2].url, 'https://m.example/api/v2/media');
  assert.deepEqual(JSON.parse(f.calls[3].init.body).media_ids, ['media-1']);
});

test('RC2.3: Telegram, Discord and WordPress publish', async () => {
  const tg = fakeFetch({ 'api.telegram.org/botT/sendMessage': [200, { ok: true, result: { message_id: 42 } }] });
  const r1 = await drivers.publish({ id: 'c', name: 'tg', type: 'telegram' }, P('hello'), { env: { TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '1' }, fetch: tg });
  assert.equal(r1.remoteId, '42');

  const dc = fakeFetch({ 'discord.com/api/webhooks': [200, { id: 'disc-1' }] });
  const r2 = await drivers.publish({ id: 'c', name: 'dc', type: 'discord' }, P('hello'), { env: { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc' }, fetch: dc });
  assert.equal(r2.remoteId, 'disc-1');
  assert.match(dc.calls[0].url, /wait=true/);

  const wp = fakeFetch({ '/wp-json/wp/v2/posts': [201, { id: 7, link: 'https://blog.example/?p=7' }] });
  const r3 = await drivers.publish({ id: 'c', name: 'wp', type: 'wordpress' }, P('Body text'), { env: { WORDPRESS_URL: 'https://blog.example', WORDPRESS_USERNAME: 'u', WORDPRESS_APP_PASSWORD: 'p' }, fetch: wp });
  assert.equal(r3.remoteId, '7');
  assert.equal(JSON.parse(wp.calls[0].init.body).title, 'Body text');
});

test('RC2.3: Facebook, Threads, Instagram, Pinterest, YouTube and TikTok publish', async () => {
  const fb = fakeFetch({ 'graph.facebook.com/v21.0/PAGE1/feed': [200, { id: 'fb_1' }] });
  assert.equal((await drivers.publish({ id: 'c', name: 'fb', type: 'facebook' }, P('hello'), { env: { FACEBOOK_PAGE_ID: 'PAGE1', FACEBOOK_PAGE_ACCESS_TOKEN: 't' }, fetch: fb })).remoteId, 'fb_1');

  const th = fakeFetch({ threads_publish: [200, { id: 'th_2' }], 'graph.threads.net/v1.0/U1/threads': [200, { id: 'container_1' }] });
  assert.equal((await drivers.publish({ id: 'c', name: 'th', type: 'threads' }, P('hello'), { env: { THREADS_USER_ID: 'U1', THREADS_ACCESS_TOKEN: 't' }, fetch: th })).remoteId, 'th_2');

  const ig = fakeFetch({ media_publish: [200, { id: 'ig_2' }], 'graph.facebook.com/v21.0/U2/media': [200, { id: 'container_2' }] });
  const igMedia = { id: 'asset_1', kind: 'image', bytes: 10, contentType: 'image/png', url: 'https://post.example.com/media/asset_1', path: '/nonexistent' };
  assert.equal((await drivers.publish({ id: 'c', name: 'ig', type: 'instagram' }, P('hello', { media: [igMedia] }), { env: { INSTAGRAM_USER_ID: 'U2', INSTAGRAM_ACCESS_TOKEN: 't' }, fetch: ig })).remoteId, 'ig_2');
  await assert.rejects(drivers.publish({ id: 'c', name: 'ig', type: 'instagram' }, P('hello'), { env: { INSTAGRAM_USER_ID: 'U2', INSTAGRAM_ACCESS_TOKEN: 't' }, fetch: ig }), /needs an image or video/);

  const pin = fakeFetch({ 'api.pinterest.com/v5/pins': [201, { id: 'pin_1' }] });
  assert.equal((await drivers.publish({ id: 'c', name: 'pin', type: 'pinterest' }, P('hello', { platformOverrides: { pinterest: { title: 'Board post' } }, media: [igMedia] }), { env: { PINTEREST_ACCESS_TOKEN: 't', PINTEREST_BOARD_ID: 'b1' }, fetch: pin })).remoteId, 'pin_1');

  // YouTube: resumable upload — start returns a Location header, the PUT returns the video id.
  const ytCalls = [];
  const ytFetch = async (url) => {
    ytCalls.push(String(url));
    if (String(url).includes('uploadType=resumable')) return new Response(null, { status: 200, headers: { location: 'https://upload.example/put/1' } });
    return new Response(JSON.stringify({ id: 'yt_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const vdir = tmpDir();
  const vv = new MediaVault({ store: openStore({ dataDir: vdir, driver: 'json' }), dir: `${vdir}/media` });
  const put = vv.put({ data: Buffer.from('video'), contentType: 'video/mp4', filename: 'v.mp4' });
  const ytMedia = { ...put.asset, path: `${vv.dir}/${put.asset.file}`, url: null };
  const yt = await drivers.publish({ id: 'c', name: 'yt', type: 'youtube' }, P('my video', { media: [ytMedia] }), { env: { YOUTUBE_ACCESS_TOKEN: 't' }, fetch: ytFetch });
  assert.equal(yt.remoteId, 'yt_1');
  assert.equal(yt.url, 'https://www.youtube.com/watch?v=yt_1');
  assert.equal(ytCalls.length, 2);

  const tk = fakeFetch({ 'open.tiktokapis.com/v2/post/publish/video/init': [200, { data: { publish_id: 'tk_1' } }] });
  const tkMedia = { ...ytMedia, url: 'https://post.example.com/media/asset_1' };
  assert.equal((await drivers.publish({ id: 'c', name: 'tk', type: 'tiktok' }, P('clip', { media: [tkMedia] }), { env: { TIKTOK_ACCESS_TOKEN: 't' }, fetch: tk })).remoteId, 'tk_1');
});

test('RC2.3: every channel type has a driver and a capability entry', () => {
  assert.equal(drivers.TYPES.length, 16);
  for (const t of ['mastodon', 'telegram', 'discord', 'wordpress', 'facebook', 'threads', 'instagram', 'pinterest', 'youtube', 'tiktok']) {
    assert.ok(drivers.DEFAULT_PREFIX[t], `${t} prefix`);
  }
});

// ---------- RC2.4: reconciliation after an unknown outcome ----------
test('RC2.4: a timed-out delivery is marked unknown and reconciled before the retry', async (t) => {
  const fetch = fakeFetch({
    'api/v1/accounts/verify_credentials': [200, { id: 'acct_1' }],
    'api/v1/accounts/acct_1/statuses': [200, [{ id: '999', url: 'https://m.example/@me/999', content: '<p>already there</p>' }]],
    'api/v1/statuses': [200, { id: '555', url: 'https://m.example/@me/555' }],
  });
  const ctx = await startApp({ env: { MASTODON_INSTANCE: 'https://m.example', MASTODON_ACCESS_TOKEN: 't', PUBLISH_TIMEOUT_MS: '0' }, fetch });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'mastodon', name: 'm' });
  const p = await ctx.api('POST', '/api/posts', { content: 'already there', channelIds: [ch.body.id] });
  // A previous attempt timed out after sending.
  ctx.store.update('posts', p.body.id, (d) => { d.deliveries.push({ channelId: ch.body.id, ok: false, unknown: true, error: 'Publishing request timed out after 15000 ms', at: new Date().toISOString() }); return d; });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, true);
  assert.equal(r.body.results[0].reconciled, true);
  assert.equal(r.body.results[0].remoteId, '999', 'the status found on the platform is used instead of posting again');
  assert.ok(!fetch.calls.some((c) => c.url.endsWith('/api/v1/statuses')), 'nothing was posted twice');
});

test('RC2.4: a timeout is recorded with unknown=true so the next attempt reconciles', async (t) => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const ctx = await startApp({ env: { MASTODON_INSTANCE: 'https://m.example', MASTODON_ACCESS_TOKEN: 't', PUBLISH_TIMEOUT_MS: '30' }, fetch: hang });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'mastodon', name: 'm' });
  const p = await ctx.api('POST', '/api/posts', { content: 'slow', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, false);
  assert.equal(r.body.results[0].unknown, true);
  assert.match(r.body.results[0].error, /timed out after 30 ms/);
});
