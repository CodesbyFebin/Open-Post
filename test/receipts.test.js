'use strict';
/** RC4 — Proof Ledger: signed delivery receipts and offline verification. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { startApp } = require('./helpers');
const receipts = require('../src/receipts');

const repo = path.join(__dirname, '..');

test('RC4: a published delivery gets a signed receipt that verifies', async (t) => {
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 'sb' });
  const p = await ctx.api('POST', '/api/posts', { content: 'hello ledger', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  const receiptId = r.body.results[0].receiptId;
  assert.match(receiptId, /^rcpt_/);

  const got = await ctx.api('GET', `/api/receipts/${receiptId}`);
  assert.equal(got.status, 200);
  const receipt = got.body;
  assert.equal(receipt.postId, p.body.id);
  assert.equal(receipt.channelId, ch.body.id);
  assert.equal(receipt.sandbox, true);
  assert.equal(receipt.contentSha256, crypto.createHash('sha256').update('hello ledger').digest('hex'));
  assert.equal(receipt.signer.alg, 'ed25519');
  assert.match(receipt.signature.value, /^[A-Za-z0-9+/=]+$/);

  assert.deepEqual((await ctx.api('POST', '/api/receipts/verify', receipt)).body, { valid: true, reason: null });
  assert.equal((await ctx.api('GET', '/api/receipts?postId=' + p.body.id)).body.length, 1);
  const key = await ctx.api('GET', '/api/receipts/key');
  assert.equal(key.body.keyId, receipt.signer.keyId, 'the published key matches the receipt signer');
});

test('RC4: a tampered receipt does not verify', async (t) => {
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 'sb' });
  const p = await ctx.api('POST', '/api/posts', { content: 'tamper me', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  const receipt = (await ctx.api('GET', `/api/receipts/${r.body.results[0].receiptId}`)).body;

  const edited = { ...receipt, contentSha256: '0'.repeat(64) };
  assert.equal((await ctx.api('POST', '/api/receipts/verify', edited)).body.valid, false);
  const swappedKey = { ...receipt, signer: { ...receipt.signer, keyId: 'key_0000000000000000' } };
  assert.equal(receipts.verifyReceipt(swappedKey).valid, false);
  assert.match(receipts.verifyReceipt(swappedKey).reason, /keyId/);
  assert.equal(receipts.verifyReceipt({ ...receipt, signature: null }).valid, false);
  assert.equal(receipts.verifyReceipt({ nonsense: true }).valid, false);
});

test('RC4: a receipt verifies offline with only the public key it carries', async (t) => {
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 'sb' });
  const p = await ctx.api('POST', '/api/posts', { content: 'offline check', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  const receipt = (await ctx.api('GET', `/api/receipts/${r.body.results[0].receiptId}`)).body;

  // Independent check: node:crypto only, no Open Post code.
  const { signature, ...payload } = receipt;
  const publicKey = crypto.createPublicKey({ key: Buffer.from(receipt.signer.publicKey, 'base64'), format: 'der', type: 'spki' });
  const canonical = (v) => (v === null || typeof v !== 'object' ? JSON.stringify(v)
    : Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`);
  assert.equal(crypto.verify(null, Buffer.from(canonical(payload)), publicKey, Buffer.from(signature.value, 'base64')), true);
  assert.equal(receipts.canonical(payload), canonical(payload), 'the server canonicalises the same way');
});

test('RC4: the CLI verifies a receipt file, and rejects an edited one', async (t) => {
  const ctx = await startApp({ env: { SANDBOX_MODE: 'true' } });
  t.after(() => ctx.close());
  const ch = await ctx.api('POST', '/api/channels', { type: 'sandbox', name: 'sb' });
  const p = await ctx.api('POST', '/api/posts', { content: 'cli check', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  const receipt = (await ctx.api('GET', `/api/receipts/${r.body.results[0].receiptId}`)).body;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-receipt-'));
  const file = path.join(dir, 'receipt.json');
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2));
  const out = execFileSync('node', ['cli.js', 'verify', file], { cwd: repo, encoding: 'utf8' });
  assert.match(out, /^valid/);
  assert.match(out, new RegExp(receipt.id));

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, JSON.stringify({ ...receipt, remoteId: 'forged' }));
  const bad = spawnSync('node', ['cli.js', 'verify', badFile], { cwd: repo, encoding: 'utf8' });
  assert.equal(bad.status, 1, 'a tampered receipt exits non-zero');
  assert.match(bad.stdout, /INVALID/);
});

test('RC4: RECEIPT_SIGNING_KEY replaces the generated key, and a webhook receipt records the remote id', async (t) => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const { webhookReceiver } = require('./helpers');
  const hook = await webhookReceiver();
  const ctx = await startApp({ env: { RECEIPT_SIGNING_KEY: pem } });
  t.after(async () => { await ctx.close(); await hook.close(); });
  const ch = await ctx.api('POST', '/api/channels', { type: 'webhook', name: 'h', config: { url: hook.url } });
  const p = await ctx.api('POST', '/api/posts', { content: 'hook me', channelIds: [ch.body.id] });
  const r = await ctx.api('POST', `/api/posts/${p.body.id}/publish-now`);
  const receipt = (await ctx.api('GET', `/api/receipts/${r.body.results[0].receiptId}`)).body;
  assert.equal(receipt.remoteId, 'hook-1');
  assert.equal(receipt.channelType, 'webhook');
  assert.equal(receipts.verifyReceipt(receipt).valid, true);
  const expectedKeyId = receipts.keyIdFor(crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }));
  assert.equal(receipt.signer.keyId, expectedKeyId, 'the receipt is signed with the key from the environment');
});
