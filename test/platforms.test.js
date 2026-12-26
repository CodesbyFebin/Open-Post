'use strict';
/** RC2.0 — the platform capability registry and per-channel preflight validation (W1 + W5). */
const test = require('node:test');
const assert = require('node:assert/strict');
const platforms = require('../src/platforms');
const drivers = require('../src/drivers');
const { startApp } = require('./helpers');

const post = (content, overrides = {}, extra = {}) => ({ id: 'p1', content, platformOverrides: overrides, ...extra });

test('RC2.0: every channel type has a capability entry, and no driver is left out', () => {
  for (const t of drivers.TYPES) {
    const caps = platforms.capabilities(t);
    assert.ok(caps, `${t} has capabilities`);
    assert.ok(caps.label, `${t} has a label`);
    assert.ok(Array.isArray(caps.media), `${t} lists media kinds`);
  }
  assert.deepEqual(Object.keys(platforms.describe()).sort(), [...drivers.TYPES].sort());
  assert.equal(platforms.capabilities('twitter').type, 'x', 'twitter is an alias for x');
  assert.equal(platforms.capabilities('nope'), null);
});

test('RC2.0: limits are read from the registry, not hard-coded in the drivers', () => {
  const caps = platforms.capabilities('x');
  const over = 'a'.repeat(caps.textLimit + 1);
  assert.match(platforms.validateForChannel({ type: 'x' }, post(over)).join(' '), new RegExp(`limit is ${caps.textLimit}`));
  assert.deepEqual(platforms.validateForChannel({ type: 'x' }, post('a'.repeat(caps.textLimit))), [], 'exactly at the limit is fine');
  // The driver enforces the same number on its own.
  return assert.rejects(
    drivers.publish({ id: 'c', name: 'x', type: 'x' }, post(over), { env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: async () => { throw new Error('must not be called'); } }),
    new RegExp(`${caps.textLimit}`),
  );
});

test('RC2.0: validation counts characters as people do, not UTF-16 units', () => {
  const emoji = '🙂'.repeat(280);
  assert.equal(emoji.length, 560, 'two UTF-16 units each');
  assert.deepEqual(platforms.validateForChannel({ type: 'bluesky' }, post(emoji)), [], '280 emoji fit Bluesky (UTF-16 counting would say 560)');
  assert.deepEqual(platforms.validateForChannel({ type: 'x' }, post(emoji)), [], '280 emoji fit X');
  assert.match(platforms.validateForChannel({ type: 'bluesky' }, post('🙂'.repeat(301))).join(' '), /limit is 300/);
});

test('RC2.0: thread, title and media rules per platform', () => {
  const xThread = post('a'.repeat(10), { x: { thread: ['fine', 'b'.repeat(281)] } });
  assert.match(platforms.validateForChannel({ type: 'x' }, xThread).join(' '), /thread part 2 is 281 characters; the limit is 280/);
  assert.deepEqual(platforms.validateForChannel({ type: 'x' }, post('one\n---\ntwo\n---\nthree')), [], 'a --- thread is fine on X');

  const liThread = post('hello', { linkedin: { thread: ['one', 'two'] } });
  assert.match(platforms.validateForChannel({ type: 'linkedin' }, liThread).join(' '), /does not support threads/);

  assert.match(platforms.validateForChannel({ type: 'reddit' }, post('body', { reddit: { title: 't'.repeat(301) } })).join(' '), /Reddit title is 301 characters; the limit is 300/);
  assert.deepEqual(platforms.validateForChannel({ type: 'reddit' }, post('a long single line with no title field')), [], 'a derived title is trimmed, not rejected');

  assert.match(platforms.validateForChannel({ type: 'x' }, post('hi', {}, { media: [{ kind: 'image', bytes: 1 }, { kind: 'image', bytes: 1 }, { kind: 'image', bytes: 1 }, { kind: 'image', bytes: 1 }, { kind: 'image', bytes: 1 }] })).join(' '), /allows 4 media/);
  assert.match(platforms.validateForChannel({ type: 'webhook' }, post('hi', {}, { media: [{ kind: 'image', bytes: 1 }] })).join(' '), /does not accept image/);
  assert.match(platforms.validateForChannel({ type: 'x' }, post('hi', {}, { media: [{ kind: 'image', bytes: 6 * 1024 * 1024 }] })).join(' '), /the limit is 5242880/);
  assert.deepEqual(platforms.validateForChannel({ type: 'sandbox' }, post('anything at all')), [], 'sandbox has no limits');
  assert.match(platforms.validateForChannel({ type: 'nope' }, post('hi')).join(' '), /Unsupported channel type/);
  assert.match(platforms.validateForChannel({ type: 'x' }, post('   ')).join(' '), /content is empty/);
});

test('RC2.0: POST /api/posts/:id/validate reports per-channel findings', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const x = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const li = await ctx.api('POST', '/api/channels', { type: 'linkedin', name: 'li' });
  assert.equal(x.body.capabilities.textLimit, 280, 'channel view carries its capabilities');

  const bad = await ctx.api('POST', '/api/posts', { content: 'a'.repeat(400), channelIds: [x.body.id, li.body.id] });
  const res = await ctx.api('POST', `/api/posts/${bad.body.id}/validate`);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  const byType = Object.fromEntries(res.body.channels.map((c) => [c.channelType, c]));
  assert.equal(byType.x.ok, false);
  assert.match(byType.x.errors.join(' '), /X post is 400 characters; the limit is 280/);
  assert.equal(byType.linkedin.ok, true, '400 characters is fine on LinkedIn');

  const good = await ctx.api('POST', '/api/posts', { content: 'fits everywhere', channelIds: [x.body.id, li.body.id] });
  assert.equal((await ctx.api('POST', `/api/posts/${good.body.id}/validate`)).body.ok, true);
  assert.equal((await ctx.api('POST', '/api/posts/post_nope/validate')).status, 404);
});

test('RC2.0: a post that cannot fit a channel never reaches the network', async (t) => {
  let called = 0;
  const ctx = await startApp({ env: { X_OAUTH2_USER_TOKEN: 'u' }, fetch: async () => { called += 1; return new Response('{}'); } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'x', name: 'x' });
  const p = await ctx.api('POST', '/api/posts', { content: 'a'.repeat(281), channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  assert.equal(called, 0, 'no request was sent');
  assert.equal(r.body.results[0].ok, false);
  assert.match(r.body.results[0].error, /X post is 281 characters; the limit is 280/);
  assert.notEqual(r.body.post.status, 'published');
});

test('RC2.0: /api/config publishes the platform registry for the dashboard', async (t) => {
  const ctx = await startApp();
  t.after(() => ctx.close());
  const cfg = await ctx.api('GET', '/api/config');
  assert.equal(cfg.body.platforms.x.textLimit, 280);
  assert.equal(cfg.body.platforms.x.thread, true);
  assert.equal(cfg.body.platforms.linkedin.thread, false);
  assert.equal(cfg.body.platforms.reddit.titleLimit, 300);
  assert.equal(cfg.body.platforms.webhook.textLimit, null);
});
