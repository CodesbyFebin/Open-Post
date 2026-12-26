'use strict';
/**
 * Media Vault (RC2.2): uploaded assets on disk under DATA_DIR/media, one record per
 * distinct file (deduplicated by sha256), addressed by a content id.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };

function kindFor(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (ct === 'image/gif') return 'gif';
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/')) return 'video';
  return null;
}

function httpError(status, message) { const err = new Error(message); err.status = status; return err; }

class MediaVault {
  constructor({ store, dir, maxBytes = 25 * 1024 * 1024, publicUrl = '' }) {
    this.store = store;
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.publicUrl = String(publicUrl || '').replace(/\/+$/, '');
  }

  /** Store a file. The same bytes twice give back the same asset (deduplicated). */
  put({ data, contentType, filename }) {
    const kind = kindFor(contentType);
    if (!kind) throw httpError(400, 'Unsupported media type: send an image/* or video/* Content-Type');
    if (!data || !data.length) throw httpError(400, 'Empty upload');
    if (data.length > this.maxBytes) throw httpError(413, `File is ${data.length} bytes; the limit is ${this.maxBytes}`);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    const id = `asset_${sha256.slice(0, 16)}`;
    const existing = this.store.get('assets', id);
    if (existing) return { asset: existing, deduped: true };
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, id + (EXT[String(contentType).split(';')[0].trim()] || ''));
    fs.writeFileSync(file, data);
    const asset = { id, sha256, kind, bytes: data.length, contentType: String(contentType).split(';')[0].trim(), filename: filename || null, file: path.basename(file), createdAt: new Date().toISOString() };
    this.store.put('assets', asset);
    return { asset, deduped: false };
  }

  list() { return this.store.all('assets').sort((a, b) => a.createdAt.localeCompare(b.createdAt)); }
  get(id) { const a = this.store.get('assets', id); if (!a) throw httpError(404, 'Asset not found'); return a; }
  read(id) { const a = this.get(id); return fs.readFileSync(path.join(this.dir, a.file)); }
  remove(id) { const a = this.get(id); try { fs.unlinkSync(path.join(this.dir, a.file)); } catch (_) { /* already gone */ } this.store.del('assets', id); return { deleted: id }; }

  /** The URL a platform can fetch, when PUBLIC_URL is configured (Instagram, Pinterest, …). */
  url(asset) { return this.publicUrl && asset ? `${this.publicUrl}/media/${asset.id}` : null; }
}

module.exports = { MediaVault, kindFor, EXT };
