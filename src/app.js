'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { HttpError } = require('./service');
const drivers = require('./drivers');
const llm = require('./llm');
const { redact } = require('./redact');
const platforms = require('./platforms');
const pkg = require('../package.json');

/** Small in-memory per-IP request limiter — no extra dependency (OP-12). */
function rateLimiter({ max, windowMs }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    let e = hits.get(key);
    if (!e || e.resetAt <= now) { e = { count: 0, resetAt: now + windowMs }; hits.set(key, e); }
    e.count += 1;
    res.set('RateLimit-Limit', String(max));
    res.set('RateLimit-Remaining', String(Math.max(0, max - e.count)));
    if (e.count > max) {
      res.set('Retry-After', String(Math.ceil((e.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests — slow down' });
    }
    if (hits.size > 1000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    return next();
  };
}

function createApp(svc, { env = process.env } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    if (env.CORS_ORIGIN) { res.set('Access-Control-Allow-Origin', env.CORS_ORIGIN); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization'); res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS'); }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  const a = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).then((out) => { if (!res.headersSent) res.json(out); }).catch(next);

  app.get('/api/health', (req, res) => res.json({ status: 'ok', app: 'open-post', version: pkg.version, store: svc.store.kind, sandboxMode: svc.sandbox, uptimeSeconds: Math.round(process.uptime()) }));

  // Public, unauthenticated media: platforms (Instagram, Pinterest, …) fetch assets by URL.
  // The id is the file's sha256 prefix, so it cannot be guessed without already having the file.
  app.get('/media/:id', (req, res, next) => {
    try {
      const asset = svc.vault.get(req.params.id);
      res.set('Content-Type', asset.contentType);
      res.set('Cache-Control', 'public, max-age=300');
      res.send(svc.vault.read(asset.id));
    } catch (err) { next(err); }
  });

  // OAuth callback: a browser lands here without the bearer header — the single-use state is the check.
  app.get('/api/oauth/:type/callback', (req, res, next) => {
    Promise.resolve(svc.oauthCallback(req.params.type, { code: req.query.code, state: req.query.state }))
      .then((out) => res.json(out)).catch(next);
  });

  // Rate limit every /api route except the health check (RATE_LIMIT_MAX per minute per IP).
  const rlMax = Number(env.RATE_LIMIT_MAX === undefined ? 300 : env.RATE_LIMIT_MAX);
  if (!(String(env.RATE_LIMIT_DISABLED || '').toLowerCase() === 'true') && rlMax > 0) {
    const limiter = rateLimiter({ max: rlMax, windowMs: Number(env.RATE_LIMIT_WINDOW_MS || 60000) });
    app.use('/api', (req, res, next) => (req.path === '/health' ? next() : limiter(req, res, next)));
  }

  // Required bearer-token auth for everything except /api/health. With no API_TOKEN configured
  // the API fails closed (503) instead of letting anyone publish; ALLOW_ANONYMOUS=true is the
  // explicit opt-out for a trusted local-only instance.
  app.use('/api', (req, res, next) => {
    const token = env.API_TOKEN;
    if (!token) {
      if (String(env.ALLOW_ANONYMOUS || '').toLowerCase() === 'true') return next();
      return res.status(503).json({ error: 'API authentication is not configured. Set API_TOKEN (see docs/Configuration.md), or set ALLOW_ANONYMOUS=true for a trusted local-only instance.' });
    }
    const got = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(got); const b = Buffer.from(token);
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    return ok ? next() : res.status(401).json({ error: 'Unauthorized: set Authorization: Bearer <API_TOKEN>' });
  });

  app.get('/api/config', (req, res) => res.json({
    version: pkg.version, store: svc.store.kind, sandboxMode: svc.sandbox, aiProvider: (env.AI_PROVIDER || 'heuristic'),
    channelTypes: drivers.TYPES, defaultEnvPrefix: drivers.DEFAULT_PREFIX, personas: llm.PERSONAS, authRequired: !!env.API_TOKEN,
    platforms: platforms.describe(),
  }));

  app.get('/api/channels', a(() => svc.listChannels()));
  app.post('/api/channels/:id/disconnect', a((req) => svc.disconnectChannel(req.params.id)));
  app.get('/api/oauth/:type/start', a((req) => svc.oauthStart(req.params.type, { channelId: req.query.channelId, redirectUri: req.query.redirectUri })));
  app.post('/api/channels', a((req, res) => { res.status(201); return svc.createChannel(req.body); }));
  app.get('/api/channels/:id', a((req) => svc.channelView(svc.getChannel(req.params.id))));
  app.put('/api/channels/:id', a((req) => svc.updateChannel(req.params.id, req.body)));
  app.delete('/api/channels/:id', a((req) => svc.deleteChannel(req.params.id)));

  app.get('/api/posts', a((req) => svc.listPosts(req.query)));
  app.post('/api/posts', a((req, res) => { res.status(201); return svc.createPost(req.body); }));
  app.get('/api/posts/:id', a((req) => svc.getPost(req.params.id)));
  app.put('/api/posts/:id', a((req) => svc.updatePost(req.params.id, req.body)));
  app.delete('/api/posts/:id', a((req) => svc.deletePost(req.params.id)));
  app.post('/api/posts/:id/publish-now', a((req) => svc.publishPost(req.params.id)));
  app.post('/api/posts/:id/validate', a((req) => svc.preflightPost(req.params.id)));

  app.get('/api/autopilot', a(() => svc.getAutopilot()));
  app.put('/api/autopilot', a((req) => svc.updateAutopilot(req.body)));
  // Manual generation produces an approval-only draft; it is never scheduled straight to a channel (OP-17).
  app.post('/api/autopilot/generate-now', a(async (req, res) => { res.status(201); return { post: await svc.generateNow({ ...(req.body || {}), draft: true }) }; }));
  app.post('/api/autopilot/fill', a(async () => ({ created: await svc.fillSlots() })));
  app.post('/api/generate', a(async (req) => {
    if (!req.body || !req.body.topic) throw new HttpError(400, 'topic is required');
    return svc.generate(req.body);
  }));
  app.get('/api/analytics', a(() => svc.analytics()));

  // Media vault (RC2.2): upload is a raw binary body with a Content-Type, plus an optional ?filename=
  const rawMedia = express.raw({ type: () => true, limit: Number(env.MEDIA_MAX_BYTES || 25 * 1024 * 1024) });
  app.get('/api/media', a(() => svc.listMedia()));
  app.post('/api/media', rawMedia, a((req, res) => {
    res.status(201);
    return svc.uploadMedia({ data: req.body, contentType: req.get('content-type'), filename: req.query.filename ? String(req.query.filename) : null });
  }));
  app.get('/api/media/:id', a((req, res) => {
    const asset = svc.vault.get(req.params.id);
    res.set('Content-Type', asset.contentType);
    res.send(svc.vault.read(asset.id));
  }));
  app.delete('/api/media/:id', a((req) => svc.deleteMedia(req.params.id)));

  // Proof Ledger (RC4): signed receipts for real deliveries, and offline verification
  app.get('/api/receipts', a((req) => svc.listReceipts({ postId: req.query.postId, channelId: req.query.channelId })));
  app.get('/api/receipts/key', a(() => svc.receiptKeyInfo()));
  app.get('/api/receipts/:id', a((req) => svc.getReceipt(req.params.id)));
  app.post('/api/receipts/verify', a((req) => svc.verifyReceipt(req.body)));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

  app.use((err, req, res, next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) console.error(err);
    const message = redact(err.message, env);
    res.status(status).json({ error: status >= 500 && env.NODE_ENV === 'production' ? 'Internal error' : message });
  });
  return app;
}

module.exports = { createApp };
