'use strict';
/**
 * Proof Ledger (RC4): a signed receipt for every real delivery.
 *
 * A receipt records what was published, where, with which content hash, and signs it with
 * Ed25519. The public key travels inside the receipt, so a receipt can be verified offline —
 * by this server, by `node cli.js verify <file>`, or by any Ed25519 implementation.
 *
 * A signature proves the integrity and origin of the recorded evidence. It does not prove the
 * platform still hosts the post; that would be a separate lookup.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** Deterministic JSON: sorted keys, no whitespace — the exact bytes that get signed. */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

const keyIdFor = (spkiDer) => `key_${crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 16)}`;

/**
 * The signing key: RECEIPT_SIGNING_KEY (PKCS#8 PEM or a base64 PKCS#8 DER), or a key file
 * generated once under DATA_DIR/keys with 0600 permissions.
 */
function loadOrCreateKey({ env = process.env, dir }) {
  let privateKey;
  if (env.RECEIPT_SIGNING_KEY) {
    const raw = String(env.RECEIPT_SIGNING_KEY).replace(/\\n/g, '\n');
    privateKey = raw.includes('BEGIN')
      ? crypto.createPrivateKey(raw)
      : crypto.createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
  } else {
    const file = path.join(dir, 'receipt-signing-key.pem');
    if (fs.existsSync(file)) privateKey = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
    else {
      const pair = crypto.generateKeyPairSync('ed25519');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      privateKey = pair.privateKey;
    }
  }
  const publicKey = crypto.createPublicKey(privateKey);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey,
    keyId: keyIdFor(spki),
    publicKey: spki.toString('base64'),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

/** Sign a receipt payload (everything except the `signature` field). */
function sign(payload, privateKey) {
  return crypto.sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64');
}

/** Verify a receipt on its own: fingerprint the embedded key, then check the signature. */
function verifyReceipt(receipt) {
  try {
    if (!receipt || typeof receipt !== 'object') return { valid: false, reason: 'not a receipt object' };
    const { signature, ...payload } = receipt;
    if (!signature || !signature.value || !payload.signer || !payload.signer.publicKey) return { valid: false, reason: 'missing signature or signer' };
    const spki = Buffer.from(payload.signer.publicKey, 'base64');
    if (keyIdFor(spki) !== payload.signer.keyId) return { valid: false, reason: 'keyId does not match the embedded public key' };
    const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const ok = crypto.verify(null, Buffer.from(canonical(payload)), publicKey, Buffer.from(signature.value, 'base64'));
    return ok ? { valid: true, reason: null } : { valid: false, reason: 'signature does not match the receipt content' };
  } catch (err) {
    return { valid: false, reason: `could not verify: ${err.message}` };
  }
}

module.exports = { canonical, loadOrCreateKey, sign, verifyReceipt, keyIdFor };
