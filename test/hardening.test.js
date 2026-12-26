'use strict';
/** Regression tests for the P1 findings (OP-07 … OP-19; OP-09 was covered by the RC1 lease tests). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startApp, webhookReceiver, fakeFetch, tmpDir } = require('./helpers');
const { openStore } = require('../src/store');
const { OpenPost } = require('../src/service');
const drivers = require('../src/drivers');
const llm = require('../src/llm');

// ---------- OP-07: concurrent autopilot generation ----------
test('OP-07: two workers filling slots at once cannot double-book a slot', async (t) => {
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 's' });
  await ctx.api('PUT', '/api/autopilot', { enabled: true, channelIds: [ch.body.id], cadence: ['09:00', '18:00'], horizonDays: 3, topics: [{ title: 'Evergreen', evergreen: true }] });
  const worker2 = new OpenPost({ store: ctx.store, env: ctx.env, log: { log() {}, error() {} } });
  const slots = ctx.svc.upcomingSlots(ctx.svc.getAutopilot()).length;
  const [a, b] = await Promise.all([ctx.svc.fillSlots(), worker2.fillSlots()]);
  const times = ctx.store.all('posts').map((p) => p.scheduledFor);
  assert.equal(new Set(times).size, times.length, 'no two posts share a slot');
  assert.equal(a.length + b.length, slots, 'every slot filled exactly once');
  assert.equal((await ctx.api('POST', '/api/autopilot/fill')).body.created.length, 0, 'nothing left to fill');
});

// ---------- OP-08: sandbox successes must not mask real publishing ----------
test('OP-08: a sandbox success does not block the real publish later', async (t) => {
  const hook = await webhookReceiver();
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'h', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'real please', channelIds: [ch.body.id] });
  const sandboxed = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(sandboxed.body.post.status, 'published');
  assert.equal(sandboxed.body.results[0].sandbox, true);
  assert.equal(hook.hits.length, 0);

  // Same data, sandbox switched off: the sandbox delivery must not count as done.
  const live = new OpenPost({ store: ctx.store, env: { ...ctx.env, SANDBOX_MODE: 'false' }, log: { log() {}, error() {} } });
  const r = await live.publishPost(p.body.id);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.results[0].sandbox, false);
  assert.equal(hook.hits.length, 1, 'the real webhook was called');
});

// ---------- OP-10: clients cannot assign internal lifecycle states ----------
test('OP-10: clients cannot assign internal lifecycle states', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 's' });
  for (const status of ['published', 'publishing', 'partial', 'failed']) {
    assert.equal((await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id], status })).status, 400, `create as ${status}`);
  }
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  for (const status of ['published', 'publishing', 'partial', 'failed']) {
    assert.equal((await ctx.api('PUT', `/api/posts/${p.body.id}`, { status })).status, 400, `update to ${status}`);
  }
  assert.equal((await ctx.api('PUT', `/api/posts/${p.body.id}`, { status: 'draft' })).body.status, 'draft');
  assert.equal((await ctx.api('PUT', `/api/posts/${p.body.id}`, { status: 'scheduled' })).body.status, 'scheduled');
});

// ---------- OP-11: outbound requests time out ----------
test('OP-11: an outbound publish request is aborted after PUBLISH_TIMEOUT_MS', async (t) => {
  const hook = await webhookReceiver();
  let aborted = false;
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })); });
  });
  const ctx = await startApp({ env: { PUBLISH_TIMEOUT_MS: '40' }, fetch: hang });
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'slow', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, false);
  assert.match(r.body.results[0].error, /timed out after 40 ms/);
  assert.equal(aborted, true, 'the request was actually aborted');
});

// ---------- OP-12: rate limiting ----------
test('OP-12: the API rate-limits per client and keeps health open', async (t) => {
  const ctx = await startApp({ env: { RATE_LIMIT_MAX: '3', RATE_LIMIT_WINDOW_MS: '60000' } });
  t.after(() => ctx.close());
  for (let i = 0; i < 3; i++) assert.equal((await ctx.api('GET', '/api/posts')).status, 200);
  const limited = await ctx.api('GET', '/api/posts');
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /Too many requests/);
  assert.equal((await ctx.api('GET', '/api/health')).status, 200, 'health is exempt');
});

test('OP-12: RATE_LIMIT_DISABLED=true turns the limiter off', async (t) => {
  const ctx = await startApp({ env: { RATE_LIMIT_MAX: '1', RATE_LIMIT_DISABLED: 'true' } });
  t.after(() => ctx.close());
  for (let i = 0; i < 5; i++) assert.equal((await ctx.api('GET', '/api/posts')).status, 200);
});

// ---------- OP-13: channel updates run the creation-time checks ----------
test('OP-13: channel updates run the same validation as channel creation', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'ok', config: { url: 'https://example.com/hook' } });
  assert.equal(ch.status, 201);
  const url = `/api/channels/${ch.body.id}`;
  assert.equal((await ctx.api('PUT', url, { envPrefix: 'lower case' })).status, 400, 'envPrefix');
  assert.equal((await ctx.api('PUT', url, { name: '   ' })).status, 400, 'blank name');
  assert.equal((await ctx.api('PUT', url, { config: 'https://example.com' })).status, 400, 'config must be an object');
  assert.equal((await ctx.api('PUT', url, { enabled: 'yes' })).status, 400, 'enabled must be a boolean');
  assert.equal((await ctx.api('PUT', url, { type: 'x' })).status, 400, 'type cannot change');
  const renamed = await ctx.api('PUT', url, { name: 'renamed' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, 'renamed');
});

// ---------- OP-14: provider errors are redacted ----------
test('OP-14: secrets echoed by a provider are redacted before they are stored or returned', async (t) => {
  const secret = 'x-token-secret-123';
  const f = async () => new Response(JSON.stringify({ title: 'Unauthorized', detail: `token ${secret} rejected`, header: 'Bearer abcdef123456' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  const ctx = await startApp({ env: { X_OAUTH2_USER_TOKEN: secret }, fetch: f });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  const err = r.body.results[0].error;
  assert.match(err, /X API HTTP 401/);
  assert.match(err, /\[redacted\]/);
  assert.ok(!err.includes(secret), 'the secret is not in the API response');
  assert.ok(!err.includes('abcdef123456'), 'the bearer token is not in the API response');
  const stored = ctx.store.get('posts', p.body.id);
  assert.ok(!JSON.stringify(stored).includes(secret), 'the stored post carries no secret');
  assert.ok(!JSON.stringify(stored).includes('abcdef123456'));
});

test('OP-14: LLM fallback reasons are redacted too', async () => {
  const key = 'sk-live-secret-abcdef123456';
  const f = fakeFetch({ 'api.openai.com': [401, { error: { message: `Incorrect API key provided: ${key}` } }] });
  const g = await llm.generate({ topic: 't', provider: 'openai' }, { env: { OPENAI_API_KEY: key }, fetch: f });
  assert.equal(g.generatedBy, 'heuristic');
  assert.match(g.fallbackReason, /redacted/);
  assert.ok(!g.fallbackReason.includes(key));
});

// ---------- OP-15: duplicate channel ids ----------
test('OP-15: a duplicated channel id publishes once', async (t) => {
  const hook = await webhookReceiver();
  const ctx = await startApp();
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'h', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'once', channelIds: [ch.body.id, ch.body.id] });
  assert.deepEqual(p.body.channelIds, [ch.body.id], 'duplicates are dropped on save');
  await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(hook.hits.length, 1);

  // Even a record that already holds duplicate ids publishes once per attempt.
  ctx.store.update('posts', p.body.id, (doc) => { doc.channelIds = [ch.body.id, ch.body.id]; doc.deliveries = []; doc.status = 'scheduled'; doc.attempts = 0; return doc; });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results.length, 1);
  assert.equal(hook.hits.length, 2);
});

// ---------- OP-16: malformed dates ----------
test('OP-16: malformed scheduling dates are 400s, not 500s', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 's' });
  const bad = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id], scheduledFor: 'tomorrow-ish' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /scheduledFor/);
  assert.equal((await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id], scheduledFor: {} })).status, 400);
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  assert.equal((await ctx.api('PUT', `/api/posts/${p.body.id}`, { scheduledFor: '2026-13-45' })).status, 400);
  assert.equal((await ctx.api('PUT', `/api/posts/${p.body.id}`, { scheduledFor: null })).status, 400);
});

// ---------- OP-17: manual generation is an approval-only draft ----------
test('OP-17: manual autopilot generation creates an approval-only draft', async (t) => {
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 's' });
  await ctx.api('PUT', '/api/autopilot', { enabled: true, channelIds: [ch.body.id], topics: [{ title: 'Draft me' }] });
  const gen = await ctx.api('POST', '/api/autopilot/generate-now');
  assert.equal(gen.status, 201);
  assert.equal(gen.body.post.status, 'draft');
  assert.equal(gen.body.post.meta.needsApproval, true);
  const due = await ctx.svc.dispatchDue(new Date(Date.now() + 86400e3));
  assert.equal(due.length, 0, 'a draft is never dispatched');
  const approved = await ctx.api('PUT', `/api/posts/${gen.body.post.id}`, { status: 'scheduled' });
  assert.equal(approved.body.status, 'scheduled', 'approving it schedules it');
});

// ---------- OP-18: the JSON store is shared safely between processes ----------
test('OP-18: two processes on one JSON store do not lose each other\'s writes', async (t) => {
  const dir = tmpDir();
  const a = openStore({ dataDir: dir, driver: 'json' });
  const b = openStore({ dataDir: dir, driver: 'json' });
  t.after(() => { a.close(); b.close(); });
  a.put('posts', { id: 'p1', content: 'from a' });
  assert.equal(b.get('posts', 'p1').content, 'from a', 'the second handle sees the first write');
  b.put('posts', { id: 'p2', content: 'from b' });
  assert.deepEqual(a.all('posts').map((p) => p.id).sort(), ['p1', 'p2'], 'no lost update');
  assert.equal(a.update('posts', 'p1', (d) => ({ ...d, content: 'a edited' })).content, 'a edited');
  assert.equal(b.get('posts', 'p1').content, 'a edited');
  assert.equal(a.del('posts', 'p2'), true);
  assert.equal(b.get('posts', 'p2'), null);
  assert.equal(fs.existsSync(path.join(dir, 'open-post.json.lock')), false, 'the lock file is released');
});

// ---------- OP-19: a 2xx without an id is not a delivery ----------
test('OP-19: a 2xx provider response without an id is a failed delivery', async () => {
  const p = { id: 'p', content: 'hi', platformOverrides: {} };
  const x = fakeFetch({ 'api.twitter.com/2/tweets': [201, { data: {} }] });
  await assert.rejects(drivers.publish({ id: 'c', name: 'x', type: 'x' }, p, { env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: x }), /no tweet id/);
  const li = fakeFetch({ 'api.linkedin.com/v2/ugcPosts': [201, {}] });
  await assert.rejects(drivers.publish({ id: 'c', name: 'li', type: 'linkedin' }, p, { env: { LINKEDIN_ACCESS_TOKEN: 'a', LINKEDIN_AUTHOR_URN: 'urn:li:person:1' }, fetch: li }), /no post id/);
  const bs = fakeFetch({ createSession: [200, { accessJwt: 'j', did: 'did:1', handle: 'h' }], createRecord: [200, {}] });
  await assert.rejects(drivers.publish({ id: 'c', name: 'b', type: 'bluesky' }, p, { env: { BLUESKY_IDENTIFIER: 'me', BLUESKY_APP_PASSWORD: 'pw' }, fetch: bs }), /no record uri/);
  const rd = fakeFetch({ 'reddit.com/api/v1/access_token': [200, { access_token: 'tk' }], 'oauth.reddit.com/api/submit': [200, { json: { errors: [], data: {} } }] });
  await assert.rejects(drivers.publish({ id: 'c', name: 'r', type: 'reddit', config: { subreddit: 'r/test' } }, p, { env: { REDDIT_ACCESS_TOKEN: 'tk' }, fetch: rd }), /no post id/);
});

test('OP-19: the API records such a response as a failed delivery, not a success', async (t) => {
  const x = fakeFetch({ 'api.twitter.com/2/tweets': [201, { data: {} }] });
  const ctx = await startApp({ env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: x });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const p = await ctx.api('POST', '/api/posts', { content: 'hi', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, false);
  assert.match(r.body.results[0].error, /no tweet id/);
  assert.notEqual(r.body.post.status, 'published');
});
