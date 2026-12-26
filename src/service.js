'use strict';
const crypto = require('crypto');
const drivers = require('./drivers');
const llm = require('./llm');
const { validateWebhookUrlSync } = require('./net-guard');
const { redact } = require('./redact');
const platforms = require('./platforms');
const oauth = require('./oauth');
const tokens = require('./tokens');
const { MediaVault } = require('./media');
const receipts = require('./receipts');
const path = require('path');

const STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'partial', 'failed'];
// The lifecycle states an API client may set. `publishing`, `published`, `partial` and `failed`
// are owned by the service and cannot be assigned from outside (OP-10).
const CLIENT_STATUSES = ['draft', 'scheduled'];
const now = () => new Date().toISOString();
const id = (p) => `${p}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/** Webhook URLs are validated on save as well as on publish (see src/net-guard.js). */
function assertWebhookUrl(url, env) {
  try { validateWebhookUrlSync(url, env); } catch (err) { throw new HttpError(400, err.message); }
}

/** Parse a date into ISO, or throw a 400 — never the RangeError a bad date would throw (OP-16). */
function toIsoDate(value, field = 'scheduledFor') {
  const ok = typeof value === 'string' || typeof value === 'number' || value instanceof Date;
  const d = ok ? new Date(value) : new Date(NaN);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${field} must be an ISO 8601 date`);
  return d.toISOString();
}

const DEFAULT_AUTOPILOT = {
  id: 'autopilot', enabled: false, persona: 'indie_hacker', provider: null,
  cadence: ['09:00', '13:00', '17:30'], horizonDays: 2, channelIds: [], topics: [], recycleEvergreen: true,
};

class OpenPost {
  constructor({ store, env = process.env, fetch = globalThis.fetch, log = console, maxAttempts } = {}) {
    this.store = store; this.env = env; this.fetch = fetch; this.log = log;
    this.maxAttempts = Number(maxAttempts || env.MAX_PUBLISH_ATTEMPTS || 3);
    this.inFlight = new Set();
    // Publishing locks are leases stored on the post itself, so they survive a restart.
    this.instanceId = env.INSTANCE_ID || `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.leaseMs = Number(env.PUBLISH_LEASE_MS || 5 * 60000);
    this._filling = false; // in-process guard so two fillSlots() calls cannot interleave (OP-07)
    this._signer = null;   // loaded on first receipt (Proof Ledger, RC4)
    this.vault = new MediaVault({
      store, dir: path.join(store.dir || path.join(process.cwd(), 'data'), 'media'),
      maxBytes: Number(env.MEDIA_MAX_BYTES || 25 * 1024 * 1024), publicUrl: env.PUBLIC_URL || '',
    });
  }

  // ---------- Proof Ledger (RC4) ----------
  receiptKey() {
    if (!this._signer) this._signer = receipts.loadOrCreateKey({ env: this.env, dir: path.join(this.store.dir || path.join(process.cwd(), 'data'), 'keys') });
    return this._signer;
  }
  /** Public half of the signing key, for anyone verifying receipts offline. */
  receiptKeyInfo() { const k = this.receiptKey(); return { alg: 'ed25519', keyId: k.keyId, publicKey: k.publicKey, publicKeyPem: k.publicKeyPem }; }
  /** Sign one delivery: what was sent, where it landed, and the hash of the exact text and media. */
  issueReceipt(post, channel, delivery) {
    const signer = this.receiptKey();
    const text = platforms.textFor(post, channel.type).text;
    const contentSha256 = crypto.createHash('sha256').update(text).digest('hex');
    const mediaSha256 = this.resolveMedia(post).map((m) => m.sha256);
    const core = {
      version: 1,
      postId: post.id, channelId: channel.id, channelType: channel.type,
      remoteId: delivery.remoteId || null, url: delivery.url || null,
      contentSha256, mediaSha256,
      approval: { contentRevision: post.updatedAt || null, contentSha256, approvedAt: post.approvedAt || null },
      deliveredAt: delivery.at, sandbox: !!delivery.sandbox, reconciled: !!delivery.reconciled,
      signer: { alg: 'ed25519', keyId: signer.keyId, publicKey: signer.publicKey },
    };
    const id = `rcpt_${crypto.createHash('sha256').update(receipts.canonical(core)).digest('hex').slice(0, 16)}`;
    const payload = { id, ...core };
    const receipt = { ...payload, signature: { alg: 'ed25519', keyId: signer.keyId, value: receipts.sign(payload, signer.privateKey), signedAt: now() } };
    this.store.put('receipts', receipt);
    return receipt;
  }
  listReceipts({ postId, channelId } = {}) {
    return this.store.all('receipts')
      .filter((r) => (!postId || r.postId === postId) && (!channelId || r.channelId === channelId))
      .sort((a, b) => (a.deliveredAt || '').localeCompare(b.deliveredAt || ''));
  }
  getReceipt(rid) { const r = this.store.get('receipts', rid); if (!r) throw new HttpError(404, 'Receipt not found'); return r; }
  verifyReceipt(receipt) { return receipts.verifyReceipt(receipt); }

  // ---------- media (RC2.2) ----------
  /** Resolve the asset ids on a post into what validation and the drivers need. */
  resolveMedia(post) {
    return (post.media || []).map((id) => this.store.get('assets', id)).filter(Boolean)
      .map((a) => ({ ...a, path: path.join(this.vault.dir, a.file), url: this.vault.url(a) }));
  }
  uploadMedia({ data, contentType, filename }) { return this.vault.put({ data, contentType, filename }); }
  listMedia() { return this.vault.list().map((a) => ({ ...a, url: this.vault.url(a) })); }
  getMedia(id) { return { ...this.vault.get(id), url: this.vault.url(this.vault.get(id)) }; }
  deleteMedia(id) { return this.vault.remove(id); }

  // ---------- OAuth (RC2.1) ----------
  oauthRedirectUri(type) {
    const base = String(this.env.PUBLIC_URL || '').replace(/\/+$/, '');
    if (!base) throw new HttpError(400, 'Set PUBLIC_URL (e.g. https://post.example.com) so the OAuth callback can be built');
    return `${base}/api/oauth/${type}/callback`;
  }
  /** Start a connect flow: returns the provider URL to open, and a single-use state. */
  oauthStart(type, { channelId, redirectUri } = {}) {
    const t = drivers.normalizeType(type);
    const provider = oauth.providerFor(t, this.env);
    if (!provider) throw new HttpError(400, `OAuth is not configured for channel type ${type}`);
    if (!provider.clientId || !provider.clientSecret) throw new HttpError(400, `Set ${t.toUpperCase()}_CLIENT_ID and ${t.toUpperCase()}_CLIENT_SECRET first`);
    const ch = this.getChannel(channelId);
    if (drivers.normalizeType(ch.type) !== t) throw new HttpError(400, 'channelId is not a channel of this type');
    const redirect = redirectUri || this.oauthRedirectUri(t);
    const pkce = oauth.newPkce();
    const state = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 10 * 60000).toISOString();
    this.store.put('oauth', { id: state, type: t, channelId: ch.id, verifier: pkce.verifier, redirectUri: redirect, expiresAt, createdAt: now() });
    return { url: oauth.authorizeUrl(provider, { redirectUri: redirect, state, codeChallenge: pkce.challenge }), state, expiresAt };
  }
  /** The provider redirects here. The signed-in single-use state is what authorises the exchange. */
  async oauthCallback(type, { code, state } = {}) {
    const t = drivers.normalizeType(type);
    const pending = state ? this.store.get('oauth', String(state)) : null;
    if (!pending || pending.type !== t || Date.parse(pending.expiresAt) < Date.now()) throw new HttpError(400, 'Unknown or expired OAuth state');
    this.store.del('oauth', pending.id);
    if (!code) throw new HttpError(400, 'Missing ?code');
    const provider = oauth.providerFor(t, this.env);
    const granted = await oauth.exchangeCode(provider, { code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier, fetch: this.fetch });
    tokens.saveTokens(this.store, pending.channelId, t, granted, this.env);
    const ch = this.getChannel(pending.channelId);
    ch.oauth = { connectedAt: now(), scopes: granted.scopes };
    ch.updatedAt = now(); this.store.put('channels', ch);
    return { channelId: ch.id, connected: true, expiresAt: granted.expiresAt, scopes: granted.scopes };
  }
  disconnectChannel(cid) {
    const ch = this.getChannel(cid);
    const had = this.store.del('tokens', cid);
    ch.oauth = null; ch.updatedAt = now(); this.store.put('channels', ch);
    return { channelId: cid, disconnected: had };
  }
  /** A usable access token for an OAuth channel; refreshes it under a lease when it is about to expire. */
  async accessTokenFor(channel) {
    const doc = this.store.get('tokens', channel.id);
    if (!doc) return null;
    if (doc.status === 'needs_reauth') throw new Error('Reconnect this channel: the token expired and could not be refreshed');
    if (!doc.tokenExpiresAt || Date.parse(doc.tokenExpiresAt) - Date.now() > 60000) {
      return tokens.readTokens(this.store, channel.id, this.env).accessToken;
    }
    // Providers rotate the refresh token, so only one refresh may run at a time.
    const claimed = this.store.update('tokens', channel.id, (d) => {
      if (!d) return null;
      if (d.refreshing && Date.parse(d.refreshing.expiresAt) > Date.now()) return null;
      d.refreshing = { owner: this.instanceId, expiresAt: new Date(Date.now() + 60000).toISOString() };
      return d;
    });
    if (!claimed) throw new Error('A token refresh is already running for this channel — try again shortly');
    try {
      const current = tokens.readTokens(this.store, channel.id, this.env);
      const provider = oauth.providerFor(current.provider, this.env);
      const next = await oauth.refreshTokens(provider, { refreshToken: current.refreshToken, fetch: this.fetch });
      tokens.saveTokens(this.store, channel.id, current.provider, next, this.env);
      return next.accessToken;
    } catch (err) {
      this.store.update('tokens', channel.id, (d) => { if (!d) return null; d.refreshing = null; d.status = 'needs_reauth'; return d; });
      throw new Error(`Could not refresh the ${channel.type} token: ${redact(err.message, this.env)}`, { cause: err });
    }
  }

  get sandbox() { return String(this.env.SANDBOX_MODE || '').toLowerCase() === 'true'; }

  // ---------- channels ----------
  channelView(c) {
    const credentials = drivers.credentialStatus(c, this.env);
    const view = { ...c, credentials, capabilities: platforms.capabilities(c.type) };
    const token = tokens.publicView(this.store.get('tokens', c.id));
    if (token) view.credentials = { ...credentials, ...token, ready: !token.needsReauth };
    return view;
  }
  listChannels() { return this.store.all('channels').sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((c) => this.channelView(c)); }
  getChannel(cid) { const c = this.store.get('channels', cid); if (!c) throw new HttpError(404, 'Channel not found'); return c; }
  /** Every channel check lives here so create and update cannot drift apart (OP-13). */
  validateChannel(c) {
    if (!c.name || typeof c.name !== 'string' || !c.name.trim()) throw new HttpError(400, 'name is required');
    if (!drivers.TYPES.includes(drivers.normalizeType(c.type))) throw new HttpError(400, `type must be one of: ${drivers.TYPES.join(', ')}`);
    if (c.envPrefix && !/^[A-Z][A-Z0-9_]*$/.test(c.envPrefix)) throw new HttpError(400, 'envPrefix must match ^[A-Z][A-Z0-9_]*$');
    if (!c.config || typeof c.config !== 'object' || Array.isArray(c.config)) throw new HttpError(400, 'config must be an object');
    if (typeof c.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
    if (typeof c.handle !== 'string') throw new HttpError(400, 'handle must be a string');
    if (drivers.normalizeType(c.type) === 'webhook' && c.config.url) assertWebhookUrl(c.config.url, this.env);
  }
  createChannel(b = {}) {
    const type = drivers.normalizeType(b.type);
    if (!drivers.TYPES.includes(type)) throw new HttpError(400, `type must be one of: ${drivers.TYPES.join(', ')}`);
    if (!b.name || typeof b.name !== 'string') throw new HttpError(400, 'name is required');
    if (b.credentials) throw new HttpError(400, 'Secrets are never stored. Set env vars and use envPrefix instead.');
    const c = {
      id: id('ch'), type, name: b.name.trim(), handle: typeof b.handle === 'string' ? b.handle : '',
      envPrefix: b.envPrefix || drivers.DEFAULT_PREFIX[type], config: b.config || {}, enabled: b.enabled !== false,
      createdAt: now(), updatedAt: now(),
    };
    this.validateChannel(c);
    this.store.put('channels', c); return this.channelView(c);
  }
  updateChannel(cid, b = {}) {
    const c = this.getChannel(cid);
    if (b.credentials) throw new HttpError(400, 'Secrets are never stored. Use env vars.');
    if ('type' in b && drivers.normalizeType(b.type) !== c.type) throw new HttpError(400, 'type cannot be changed');
    for (const k of ['name', 'handle', 'envPrefix', 'config', 'enabled']) if (k in b) c[k] = b[k];
    if (typeof c.name === 'string') c.name = c.name.trim();
    this.validateChannel(c);
    c.updatedAt = now(); this.store.put('channels', c); return this.channelView(c);
  }
  deleteChannel(cid) { if (!this.store.del('channels', cid)) throw new HttpError(404, 'Channel not found'); return { deleted: cid }; }

  // ---------- posts ----------
  listPosts({ status, channelId, from, to } = {}) {
    return this.store.all('posts')
      .filter((p) => (!status || p.status === status) && (!channelId || p.channelIds.includes(channelId))
        && (!from || p.scheduledFor >= from) && (!to || p.scheduledFor <= to))
      .sort((a, b) => (a.scheduledFor || '').localeCompare(b.scheduledFor || ''));
  }
  getPost(pid) { const p = this.store.get('posts', pid); if (!p) throw new HttpError(404, 'Post not found'); return p; }
  validatePost(p) {
    if (!p.content || typeof p.content !== 'string' || !p.content.trim()) throw new HttpError(400, 'content is required');
    if (!Array.isArray(p.channelIds)) throw new HttpError(400, 'channelIds must be an array');
    for (const cid of p.channelIds) if (!this.store.get('channels', cid)) throw new HttpError(400, `Unknown channel: ${cid}`);
    if (!Array.isArray(p.media)) throw new HttpError(400, 'media must be an array of asset ids');
    for (const aid of p.media) if (!this.store.get('assets', aid)) throw new HttpError(400, `Unknown media asset: ${aid}`);
    if (!STATUSES.includes(p.status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
    if (p.status === 'scheduled') {
      if (!p.channelIds.length) throw new HttpError(400, 'A scheduled post needs at least one channel');
      if (Number.isNaN(Date.parse(p.scheduledFor))) throw new HttpError(400, 'scheduledFor must be an ISO date');
    }
  }
  createPost(b = {}) {
    const status = b.status || 'scheduled';
    if (!CLIENT_STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${CLIENT_STATUSES.join(', ')}`);
    const rawIds = b.channelIds || b.targetChannelIds || [];
    const p = {
      id: id('post'), content: b.content, platformOverrides: b.platformOverrides || {},
      channelIds: Array.isArray(rawIds) ? [...new Set(rawIds)] : rawIds, // one target per channel (OP-15)
      scheduledFor: b.scheduledFor ? toIsoDate(b.scheduledFor) : now(),
      status, tags: b.tags || [], media: Array.isArray(b.media) ? [...new Set(b.media)] : [], source: b.source || 'manual', evergreen: !!b.evergreen,
      attempts: 0, deliveries: [], lastError: null, meta: b.meta || {}, createdAt: now(), updatedAt: now(), publishedAt: null,
    };
    this.validatePost(p); this.store.put('posts', p); return p;
  }
  updatePost(pid, b = {}) {
    const p = this.getPost(pid);
    if (this.inFlight.has(pid) || this.leaseActive(p)) throw new HttpError(409, 'Post is currently publishing');
    if ('status' in b && !CLIENT_STATUSES.includes(b.status)) throw new HttpError(400, `status can only be set to ${CLIENT_STATUSES.join(' or ')}`);
    if ('scheduledFor' in b) p.scheduledFor = toIsoDate(b.scheduledFor);
    for (const k of ['content', 'platformOverrides', 'channelIds', 'status', 'tags', 'evergreen']) if (k in b) p[k] = b[k];
    if (Array.isArray(b.media)) p.media = [...new Set(b.media)];
    if (Array.isArray(p.channelIds)) p.channelIds = [...new Set(p.channelIds)];
    if (b.status === 'scheduled') { p.attempts = 0; p.lastError = null; }
    p.updatedAt = now(); this.validatePost(p); this.store.put('posts', p); return p;
  }
  deletePost(pid) {
    const p = this.getPost(pid);
    if (this.inFlight.has(pid) || this.leaseActive(p)) throw new HttpError(409, 'Post is currently publishing');
    this.store.del('posts', pid); return { deleted: pid };
  }

  /**
   * Per-channel checks for a post without publishing anything (W5).
   * `POST /api/posts/:id/validate` answers from here; the dashboard can block a bad post
   * before it is scheduled.
   */
  preflightPost(pid) {
    const post = this.getPost(pid);
    const channels = [...new Set(post.channelIds)].map((cid) => {
      const ch = this.store.get('channels', cid);
      if (!ch) return { channelId: cid, channelType: null, ok: false, errors: ['Channel was deleted'] };
      const errors = platforms.validateForChannel(ch, { ...post, media: this.resolveMedia(post) });
      if (ch.enabled === false) errors.push(`${ch.name} is disabled`);
      return { channelId: cid, channelType: ch.type, ok: errors.length === 0, errors };
    });
    return { postId: post.id, ok: channels.every((c) => c.ok), channels };
  }

  // ---------- publishing lease (durable lock) ----------
  leaseActive(p, at = Date.now()) { return !!(p && p.lease && Date.parse(p.lease.expiresAt) > at); }
  leaseHeldByOther(p) { return this.leaseActive(p) && p.lease.owner !== this.instanceId; }

  /**
   * Claim the publish lease atomically. A lease left behind by a dead worker expires after
   * PUBLISH_LEASE_MS; taking it over bumps the fence so the old worker's writes are rejected.
   */
  claimLease(pid) {
    const nowMs = Date.now();
    const owner = this.instanceId;
    const claimed = this.store.update('posts', pid, (p) => {
      if (!p) return null;
      if (p.lease && Date.parse(p.lease.expiresAt) > nowMs && p.lease.owner !== owner) return null;
      p.lease = { owner, fence: ((p.lease && p.lease.fence) || 0) + 1, expiresAt: new Date(nowMs + this.leaseMs).toISOString() };
      return p;
    });
    if (claimed) return claimed;
    if (!this.store.get('posts', pid)) throw new HttpError(404, 'Post not found');
    throw new HttpError(409, 'Post is currently publishing');
  }

  /** Write to the post only while this worker still holds the lease with `fence`; renews the lease. */
  commitLease(pid, fence, mutate) {
    return this.store.update('posts', pid, (p) => {
      if (!p || !p.lease || p.lease.fence !== fence || p.lease.owner !== this.instanceId) return null;
      mutate(p);
      if (p.lease) p.lease.expiresAt = new Date(Date.now() + this.leaseMs).toISOString(); // a mutate may release the lease
      p.updatedAt = now();
      return p;
    });
  }

  /**
   * Channels already delivered under the current sandbox setting. A sandbox success never counts
   * as a real delivery, so switching SANDBOX_MODE off still publishes for real (OP-08).
   */
  deliveredChannels(post) {
    const done = new Set();
    for (const d of post.deliveries || []) {
      if (!d.ok) continue;
      const ch = this.store.get('channels', d.channelId);
      const sandboxed = ch ? (this.sandbox || drivers.normalizeType(ch.type) === 'sandbox') : !!d.sandbox;
      if (!!d.sandbox === sandboxed) done.add(d.channelId);
    }
    return done;
  }

  /** Dispatch a post to every target channel that has not already succeeded. */
  async publishPost(pid) {
    if (this.inFlight.has(pid)) throw new HttpError(409, 'Post is already publishing');
    this.inFlight.add(pid);
    try {
      const existing = this.getPost(pid);
      if (!existing.channelIds.length) throw new HttpError(400, 'Post has no channels');
      const claimed = this.claimLease(pid);
      const fence = claimed.lease.fence;
      let post = this.commitLease(pid, fence, (p) => { p.status = 'publishing'; p.attempts += 1; });
      if (!post) throw new HttpError(409, 'Publish lease was lost');
      const done = this.deliveredChannels(post);
      const results = [];
      for (const cid of new Set(post.channelIds)) {
        if (done.has(cid)) continue;
        const ch = this.store.get('channels', cid);
        const at = now();
        if (!ch) { results.push({ channelId: cid, ok: false, error: 'Channel was deleted', at }); continue; }
        if (ch.enabled === false) { results.push({ channelId: cid, ok: false, error: 'Channel is disabled', at }); continue; }
        const progress = (post.progress && post.progress[cid]) || null;
        let result;
        try {
          const sendPost = { ...post, media: this.resolveMedia(post) };
          // Per-platform checks first: a post that cannot fit this channel never reaches the network (W5).
          const problems = platforms.validateForChannel(ch, sendPost);
          if (problems.length) throw new Error(problems.join(' | '));
          const accessToken = this.store.get('tokens', cid) ? await this.accessTokenFor(ch) : null;
          // A previous attempt timed out after sending: ask the platform before sending again (RC2.4).
          const last = [...post.deliveries].reverse().find((d) => d.channelId === cid);
          const found = last && last.unknown ? await drivers.reconcile(ch, sendPost, { env: this.env, fetch: this.fetch, accessToken }) : null;
          if (found) {
            result = { channelId: cid, channelType: ch.type, ok: true, sandbox: false, remoteId: found.remoteId || null, remoteIds: null, url: found.url || null, reconciled: true, at };
            result.receiptId = this.issueReceipt(post, ch, result).id;
            results.push(result);
            const saved = this.commitLease(pid, fence, (p) => { p.deliveries.push(result); if (p.progress) delete p.progress[cid]; });
            if (!saved) throw new HttpError(409, 'Publish lease was lost');
            post = saved;
            continue;
          }
          const r = await drivers.publish(ch, sendPost, {
            env: this.env, fetch: this.fetch, sandbox: this.sandbox, progress, accessToken,
            // Checkpoint each irreversible step (e.g. one tweet of a thread) as soon as it happens.
            onProgress: async (partial) => {
              const saved = this.commitLease(pid, fence, (p) => { p.progress = { ...(p.progress || {}), [cid]: partial }; });
              if (!saved) throw new HttpError(409, 'Publish lease was lost');
              post = saved;
            },
          });
          result = { channelId: cid, channelType: ch.type, ok: true, sandbox: !!r.sandbox, remoteId: r.remoteId || null, remoteIds: r.remoteIds || null, url: r.url || null, at };
        } catch (err) {
          result = { channelId: cid, channelType: ch.type, ok: false, error: redact(err.message, this.env), at };
          if (/timed out after/.test(err.message)) result.unknown = true; // the request may have reached the platform
        }
        if (result.ok) {
          try { result.receiptId = this.issueReceipt(post, ch, result).id; } catch (err) { this.log.error(`[receipts] ${post.id}: ${err.message}`); }
        }
        results.push(result);
        // Persist the outcome of this channel straight away, so a crash before the next channel
        // cannot cause an already-published target to be published again.
        const saved = this.commitLease(pid, fence, (p) => {
          p.deliveries.push(result);
          if (result.ok && p.progress) delete p.progress[cid]; // keep the checkpoint after a failure so the retry resumes
        });
        if (!saved) throw new HttpError(409, 'Publish lease was lost');
        post = saved;
      }
      const finalized = this.commitLease(pid, fence, (p) => {
        const okSet = this.deliveredChannels(p);
        const allOk = p.channelIds.every((c) => okSet.has(c));
        const failures = results.filter((r) => !r.ok);
        p.lastError = failures.length ? failures.map((f) => `${f.channelId}: ${f.error}`).join(' | ') : null;
        if (allOk) { p.status = 'published'; p.publishedAt = now(); }
        else if (p.attempts < this.maxAttempts) {
          p.status = 'scheduled';
          p.scheduledFor = new Date(Date.now() + 60000 * 2 ** (p.attempts - 1)).toISOString(); // 1m, 2m, 4m...
        } else p.status = okSet.size ? 'partial' : 'failed';
        p.lease = null;
      });
      if (!finalized) throw new HttpError(409, 'Publish lease was lost before results were saved');
      return { post: finalized, results };
    } finally { this.inFlight.delete(pid); }
  }

  /**
   * Put posts left in `publishing` by a crashed worker back in the queue. A post whose lease is
   * still live (another worker is on it) is left alone until the lease expires.
   */
  recoverStale(at = new Date()) {
    const nowMs = at.getTime();
    const recovered = [];
    for (const p of this.store.all('posts')) {
      if (p.status !== 'publishing') continue;
      if (p.lease && Date.parse(p.lease.expiresAt) > nowMs && p.lease.owner !== this.instanceId) continue;
      const out = this.store.update('posts', p.id, (doc) => {
        if (!doc || doc.status !== 'publishing') return null;
        if (doc.lease && Date.parse(doc.lease.expiresAt) > nowMs && doc.lease.owner !== this.instanceId) return null;
        const okSet = this.deliveredChannels(doc);
        const allOk = doc.channelIds.every((c) => okSet.has(c));
        doc.lease = null;
        if (allOk) { doc.status = 'published'; doc.publishedAt = now(); }
        else if (doc.attempts < this.maxAttempts) { doc.status = 'scheduled'; doc.scheduledFor = new Date(nowMs).toISOString(); }
        else doc.status = okSet.size ? 'partial' : 'failed';
        doc.updatedAt = now();
        return doc;
      });
      if (out) recovered.push(out.id);
    }
    return recovered;
  }

  async dispatchDue(at = new Date()) {
    this.recoverStale(at);
    const due = this.store.all('posts').filter((p) => p.status === 'scheduled' && new Date(p.scheduledFor) <= at && !this.inFlight.has(p.id) && !this.leaseHeldByOther(p));
    const out = [];
    for (const p of due) {
      try { out.push(await this.publishPost(p.id)); } catch (err) { this.log.error(`[scheduler] ${p.id}: ${err.message}`); }
    }
    return out;
  }

  // ---------- autopilot ----------
  getAutopilot() { return { ...DEFAULT_AUTOPILOT, ...(this.store.get('settings', 'autopilot') || {}) }; }
  updateAutopilot(b = {}) {
    const a = this.getAutopilot();
    for (const k of ['enabled', 'persona', 'provider', 'cadence', 'horizonDays', 'channelIds', 'recycleEvergreen']) if (k in b) a[k] = b[k];
    if ('topics' in b) {
      if (!Array.isArray(b.topics)) throw new HttpError(400, 'topics must be an array');
      a.topics = b.topics.map((t) => (typeof t === 'string' ? { title: t } : t)).filter((t) => t && t.title).map((t) => ({
        id: t.id || id('topic'), title: String(t.title), pillar: t.pillar || 'General', evergreen: !!t.evergreen, usedCount: t.usedCount || 0, lastUsedAt: t.lastUsedAt || null,
      }));
    }
    if (!Array.isArray(a.cadence) || !a.cadence.every((s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s))) throw new HttpError(400, 'cadence must be an array of HH:MM strings');
    if (!(a.persona in llm.PERSONAS)) throw new HttpError(400, `persona must be one of ${Object.keys(llm.PERSONAS).join(', ')}`);
    for (const cid of a.channelIds) if (!this.store.get('channels', cid)) throw new HttpError(400, `Unknown channel: ${cid}`);
    a.horizonDays = Math.max(1, Math.min(14, Number(a.horizonDays) || 1));
    this.store.put('settings', a); return a;
  }
  nextTopic(a) {
    const eligible = a.topics.filter((t) => t.usedCount === 0 || (t.evergreen && a.recycleEvergreen));
    if (!eligible.length) return null;
    return eligible.slice().sort((x, y) => x.usedCount - y.usedCount || (x.lastUsedAt || '').localeCompare(y.lastUsedAt || ''))[0];
  }
  async generate({ topic, pillar, persona, provider }) {
    return llm.generate({ topic, pillar, persona, provider }, { env: this.env, fetch: this.fetch });
  }
  async generateNow({ scheduledFor, topicId, draft = false } = {}) {
    const a = this.getAutopilot();
    const t = topicId ? a.topics.find((x) => x.id === topicId) : this.nextTopic(a);
    if (!t) throw new HttpError(400, 'No eligible topics. Add topics (or mark some evergreen) first.');
    if (!a.channelIds.length) throw new HttpError(400, 'Autopilot has no target channels.');
    const g = await this.generate({ topic: t.title, pillar: t.pillar, persona: a.persona, provider: a.provider || undefined });
    t.usedCount += 1; t.lastUsedAt = now(); this.store.put('settings', a);
    return this.createPost({
      content: g.content, platformOverrides: g.platformOverrides, channelIds: a.channelIds, tags: g.tags, source: 'autopilot', evergreen: t.evergreen,
      scheduledFor: scheduledFor || new Date(Date.now() + 30 * 60000).toISOString(),
      status: draft ? 'draft' : 'scheduled', // a manual generate-now is an approval-only draft (OP-17)
      meta: { topicId: t.id, topic: t.title, generatedBy: g.generatedBy, fallbackReason: g.fallbackReason || null, needsApproval: draft },
    });
  }
  upcomingSlots(a, from = new Date()) {
    const slots = [];
    for (let d = 0; d < a.horizonDays; d++) {
      for (const hm of a.cadence) {
        const [h, m] = hm.split(':').map(Number);
        const s = new Date(from); s.setDate(s.getDate() + d); s.setHours(h, m, 0, 0);
        if (s > from) slots.push(s.toISOString());
      }
    }
    return slots.sort();
  }
  /** Fill empty cadence slots within the horizon. Returns created posts. */
  async fillSlots(from = new Date()) {
    if (this._filling) return [];
    this._filling = true;
    try {
      const a = this.getAutopilot();
      if (!a.channelIds.length) return [];
      const taken = new Set(this.store.all('posts').filter((p) => p.source === 'autopilot').map((p) => p.scheduledFor));
      for (const s of this.store.all('slots')) taken.add(s.id);
      const created = [];
      for (const slot of this.upcomingSlots(a, from)) {
        if (taken.has(slot)) continue;
        if (!this.nextTopic(this.getAutopilot())) break;
        // Reserve the slot atomically: two workers, or two overlapping calls, cannot both fill it (OP-07).
        // A reservation with no postId is a generation that crashed; it goes stale after 10 minutes.
        const claim = this.store.update('slots', slot, (doc) => {
          if (doc && (doc.postId || Date.parse(doc.claimedAt) > Date.now() - 10 * 60000)) return null;
          return { id: slot, claimedAt: now(), postId: null };
        });
        if (!claim) continue;
        try {
          const post = await this.generateNow({ scheduledFor: slot });
          this.store.update('slots', slot, (doc) => (doc ? { ...doc, postId: post.id } : doc));
          created.push(post);
        } catch (err) {
          this.store.del('slots', slot); // release the reservation so the slot can be filled later
          throw err;
        }
      }
      return created;
    } finally { this._filling = false; }
  }

  analytics() {
    const posts = this.store.all('posts');
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const p of posts) byStatus[p.status] = (byStatus[p.status] || 0) + 1;
    const byChannel = {};
    const daily = {};
    for (const p of posts) for (const d of p.deliveries || []) {
      const c = (byChannel[d.channelId] = byChannel[d.channelId] || { ok: 0, failed: 0, sandbox: 0 });
      if (d.ok) { c.ok += 1; if (d.sandbox) c.sandbox += 1; const day = d.at.slice(0, 10); daily[day] = (daily[day] || 0) + 1; } else c.failed += 1;
    }
    return { totalPosts: posts.length, byStatus, byChannel, deliveriesPerDay: daily, autopilotPosts: posts.filter((p) => p.source === 'autopilot').length };
  }
}

module.exports = { OpenPost, HttpError, STATUSES };
