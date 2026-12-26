'use strict';
/** Regression tests for the RC1 P0 findings (OP-01 … OP-06). */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startApp, webhookReceiver } = require('./helpers');
const { OpenPost } = require('../src/service');

// ---------- OP-01: API authentication is not optional ----------
test('OP-01: the API fails closed when API_TOKEN is not configured', async (t) => {
  const ctx = await startApp({ env: { API_TOKEN: '' } });
  t.after(() => ctx.close());
  assert.equal((await ctx.api('GET', '/api/health', null, { Authorization: '' })).status, 200, 'health stays public');
  const list = await ctx.api('GET', '/api/posts', null, { Authorization: '' });
  assert.equal(list.status, 503);
  assert.match(list.body.error, /API_TOKEN/);
  const pub = await ctx.api('POST', '/api/posts', { content: 'hi', channelIds: [] }, { Authorization: '' });
  assert.equal(pub.status, 503, 'no anonymous publishing');
});

test('OP-01: ALLOW_ANONYMOUS=true is the explicit opt-out', async (t) => {
  const ctx = await startApp({ env: { API_TOKEN: '', ALLOW_ANONYMOUS: 'true' } });
  t.after(() => ctx.close());
  assert.equal((await ctx.api('GET', '/api/posts', null, { Authorization: '' })).status, 200);
});

test('OP-20: a multi-byte token is compared by byte length, not character length', async (t) => {
  const ctx = await startApp({ env: { API_TOKEN: 'tök' } });
  t.after(() => ctx.close());
  assert.equal((await ctx.api('GET', '/api/posts', null, { Authorization: 'Bearer tök' })).status, 200);
  assert.equal((await ctx.api('GET', '/api/posts', null, { Authorization: 'Bearer tok' })).status, 401);
});

// ---------- OP-02: SSRF protection for webhook targets ----------
test('OP-02: webhook URLs to private, loopback or metadata addresses are refused on save', async (t) => {
  const ctx = await startApp({ env: { WEBHOOK_ALLOWED_HOSTS: '' } });
  t.after(() => ctx.close());
  for (const url of [
    'http://127.0.0.1:9/hook', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/h',
    'http://192.168.1.10/h', 'http://localhost:3000/h', 'http://[::1]:8080/h',
    'http://[::ffff:127.0.0.1]/h', 'file:///etc/passwd', 'http://user:pw@example.com/h',
  ]) {
    const r = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'bad', config: { url } });
    assert.equal(r.status, 400, url);
  }
  const ok = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'ok', config: { url: 'https://example.com/hook' } });
  assert.equal(ok.status, 201);
  const upd = await ctx.api('PUT', `/api/channels/${ok.body.id}`, { config: { url: 'http://169.254.169.254/' } });
  assert.equal(upd.status, 400, 'an update cannot smuggle a private URL in');
});

test('OP-02: a webhook URL from the environment is checked again at publish time', async (t) => {
  let called = 0;
  const ctx = await startApp({ env: { WEBHOOK_ALLOWED_HOSTS: '', WEBHOOK_URL: 'http://169.254.169.254/latest/meta-data' }, fetch: async () => { called += 1; return new Response('{}'); } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'env-hook' });
  assert.equal(ch.status, 201);
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, false);
  assert.match(r.body.results[0].error, /private, loopback or reserved/);
  assert.equal(called, 0, 'the request was never sent');
});

test('OP-02: a webhook redirect is not followed', async (t) => {
  const hook = await webhookReceiver(302);
  const ctx = await startApp();
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'redirector', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, false);
  assert.match(r.body.results[0].error, /redirect/);
  assert.equal(hook.hits.length, 1, 'the Location target was never requested');
});

// ---------- OP-03: the publishing lock is durable, not in-process only ----------
test('OP-03: a held lease blocks a second worker, and a stale worker is fenced out', async (t) => {
  const hook = await webhookReceiver();
  const ctx = await startApp({ driver: 'json' });
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'h', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'lease me', channelIds: [ch.body.id] });
  const worker2 = new OpenPost({ store: ctx.store, env: ctx.env, log: { log() {}, error() {} } });

  const claimed = ctx.svc.claimLease(p.body.id);
  const fence = claimed.lease.fence;
  assert.ok(fence >= 1);
  assert.equal(ctx.store.get('posts', p.body.id).lease.owner, ctx.svc.instanceId, 'the lease is stored on the post');

  await assert.rejects(() => worker2.publishPost(p.body.id), /currently publishing/);
  assert.equal(hook.hits.length, 0, 'the second worker published nothing');

  // A lease that has expired can be taken over — with a higher fence.
  ctx.store.update('posts', p.body.id, (doc) => { doc.lease.expiresAt = new Date(Date.now() - 1000).toISOString(); return doc; });
  const taken = worker2.claimLease(p.body.id);
  assert.equal(taken.lease.fence, fence + 1);
  assert.equal(ctx.svc.commitLease(p.body.id, fence, (doc) => { doc.content = 'stale write'; }), null, 'the old worker is fenced out');
  assert.equal(ctx.store.get('posts', p.body.id).content, 'lease me');
});

test('OP-03: a locked post cannot be edited or deleted', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 's' });
  const p = await ctx.api('POST', '/api/posts', { content: 'x', channelIds: [ch.body.id] });
  ctx.svc.claimLease(p.body.id);
  assert.equal((await ctx.api('PUT', `/api/posts/${p.body.id}`, { content: 'changed' })).status, 409);
  assert.equal((await ctx.api('DELETE', `/api/posts/${p.body.id}`)).status, 409);
});

// ---------- OP-04: a crash mid-publish does not strand a post in `publishing` ----------
test('OP-04: a post left in publishing by a dead worker is recovered and published', async (t) => {
  const hook = await webhookReceiver();
  const ctx = await startApp();
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'h', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'stuck', channelIds: [ch.body.id], scheduledFor: new Date(Date.now() + 3600e3).toISOString() });

  // A live worker's lease is respected: nothing is recovered while it is still valid.
  ctx.store.update('posts', p.body.id, (doc) => { doc.status = 'publishing'; doc.attempts = 1; doc.lease = { owner: 'other-worker', fence: 1, expiresAt: new Date(Date.now() + 60000).toISOString() }; return doc; });
  assert.deepEqual(ctx.svc.recoverStale(), []);
  assert.equal(ctx.store.get('posts', p.body.id).status, 'publishing');

  // Once that lease has expired the post is put back in the queue and published.
  ctx.store.update('posts', p.body.id, (doc) => { doc.lease.expiresAt = new Date(Date.now() - 1000).toISOString(); return doc; });
  const out = await ctx.svc.dispatchDue(new Date(Date.now() + 50));
  assert.equal(out.length, 1);
  assert.equal(out[0].post.status, 'published');
  assert.equal(hook.hits.length, 1);
});

// ---------- OP-05: delivery results are saved per channel, as they happen ----------
test('OP-05: the first channel result is already persisted while the second is in flight', async (t) => {
  const hook = await webhookReceiver();
  const seen = [];
  let pid = null;
  const second = http.createServer((req, res) => {
    req.resume(); req.on('end', () => {
      const doc = ctx.store.get('posts', pid);
      seen.push(doc.deliveries.filter((d) => d.ok).map((d) => d.channelId));
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"second"}');
    });
  });
  await new Promise((r) => second.listen(0, '127.0.0.1', r));
  const ctx = await startApp();
  t.after(async () => { await ctx.close(); await hook.close(); await new Promise((r) => second.close(r)); });

  const ch1 = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'one', config: { url: hook.url } });
  const ch2 = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'two', config: { url: `http://127.0.0.1:${second.address().port}/h` } });
  const p = await ctx.api('POST', '/api/posts', { content: 'two targets', channelIds: [ch1.body.id, ch2.body.id] });
  pid = p.body.id;
  const r = await ctx.api('POST', `/api/posts/${pid}/publish-now`);
  assert.equal(r.body.post.status, 'published');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], [ch1.body.id], 'channel one was saved before channel two was attempted');
});

// ---------- OP-06: a half-published X thread resumes instead of reposting ----------
test('OP-06: a partially published X thread resumes without reposting its first tweets', async (t) => {
  const bodies = [];
  let calls = 0;
  const f = async (url, init) => {
    calls += 1;
    bodies.push(JSON.parse(init.body));
    if (calls === 2) return new Response(JSON.stringify({ title: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ data: { id: `t${calls}` } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };
  const ctx = await startApp({ env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: f });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const p = await ctx.api('POST', '/api/posts', { content: 'one\n---\ntwo\n---\nthree', channelIds: [ch.body.id] });

  const first = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(first.body.results[0].ok, false);
  assert.equal(calls, 2, 'tweet one was posted, tweet two failed');
  const mid = await ctx.api('GET', `/api/posts/${p.body.id}`);
  assert.deepEqual(mid.body.progress[ch.body.id].remoteIds, ['t1']);
  assert.equal(mid.body.status, 'scheduled', 'queued for retry');

  const second = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(second.body.results[0].ok, true);
  assert.equal(calls, 4, 'the retry sent only tweets two and three');
  assert.equal(bodies[2].text, 'two');
  assert.equal(bodies[2].reply.in_reply_to_tweet_id, 't1', 'the retry replies to the tweet posted before the failure');
  assert.deepEqual(second.body.post.deliveries.at(-1).remoteIds, ['t1', 't3', 't4']);
  assert.deepEqual(second.body.post.progress, {}, 'progress is cleared after success');
  assert.equal(second.body.post.status, 'published');
});

test('OP-06: saved progress is ignored when the thread text changed', async (t) => {
  const bodies = [];
  const f = async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ data: { id: `t${bodies.length}` } }), { status: 201 }); };
  const ctx = await startApp({ env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: f });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const p = await ctx.api('POST', '/api/posts', { content: 'old one\n---\nold two', channelIds: [ch.body.id] });
  ctx.store.update('posts', p.body.id, (doc) => {
    doc.progress = { [ch.body.id]: { contentHash: 'stale-hash', parts: 2, remoteIds: ['old-tweet'] } };
    return doc;
  });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(r.body.results[0].ok, true);
  assert.equal(bodies.length, 2, 'the stale progress was not reused: both parts were posted');
  assert.equal(bodies[0].reply, undefined);
});
