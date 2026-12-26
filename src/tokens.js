'use strict';
/**
 * Encrypted OAuth token store (RC2.1).
 *
 * Tokens live in the `tokens` collection, one document per channel, encrypted with
 * AES-256-GCM. The key comes from TOKEN_ENCRYPTION_KEY (32 bytes, hex or base64) and
 * never leaves the environment. The channel id plus the field name is bound in as
 * additional authenticated data, so a ciphertext copied onto another channel does not
 * decrypt. See docs/design/oauth-token-store.md.
 */
const crypto = require('crypto');

const KEY_ID = 'k1';

/** The 32-byte key from the environment, or null when TOKEN_ENCRYPTION_KEY is not set. */
function keyFromEnv(env = process.env) {
  const raw = String(env.TOKEN_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)');
  return buf;
}

function encrypt(plain, key, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(aad)));
  const value = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]).toString('base64');
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), value };
}

function decrypt(blob, key, aad) {
  if (!blob || typeof blob.value !== 'string') return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
  decipher.setAAD(Buffer.from(String(aad)));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(blob.value, 'base64')), decipher.final()]).toString('utf8');
}

/** Store a token document for one channel. `tokens` is what the provider returned. */
function saveTokens(store, channelId, provider, tokens, env) {
  const key = keyFromEnv(env);
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is not set — OAuth channels cannot be connected until it is');
  const doc = {
    id: channelId, provider, keyId: KEY_ID,
    accessToken: encrypt(tokens.accessToken, key, `${channelId}:accessToken`),
    refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken, key, `${channelId}:refreshToken`) : null,
    scopes: tokens.scopes || [],
    tokenExpiresAt: tokens.expiresAt || null,
    status: 'ok',
    updatedAt: new Date().toISOString(),
  };
  return store.put('tokens', doc);
}

/** The decrypted tokens for a channel, or null when it has none. */
function readTokens(store, channelId, env) {
  const doc = store.get('tokens', channelId);
  if (!doc) return null;
  const key = keyFromEnv(env);
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is not set — cannot read the stored token for this channel');
  return {
    ...doc,
    accessToken: decrypt(doc.accessToken, key, `${channelId}:accessToken`),
    refreshToken: doc.refreshToken ? decrypt(doc.refreshToken, key, `${channelId}:refreshToken`) : null,
  };
}

/** What the API is allowed to show about a channel's token — never the token itself. */
function publicView(doc) {
  if (!doc) return null;
  return { connected: true, via: 'oauth', expiresAt: doc.tokenExpiresAt || null, scopes: doc.scopes || [], needsReauth: doc.status === 'needs_reauth' };
}

module.exports = { keyFromEnv, encrypt, decrypt, saveTokens, readTokens, publicView };
