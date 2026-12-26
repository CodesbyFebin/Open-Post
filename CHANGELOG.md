# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

## [Unreleased] — RC1: production security & durable publishing

### Security
- **Breaking:** `API_TOKEN` is now required. With no token configured the API fails closed with `503` instead of accepting anonymous requests. `ALLOW_ANONYMOUS=true` is the explicit opt-out for a trusted local-only instance (OP-01).
- Webhook targets are checked against loopback, private, link-local/metadata and reserved addresses — on channel save and again at publish time — and webhook redirects are no longer followed. `WEBHOOK_ALLOWED_HOSTS` lists hosts that skip the check (OP-02).
- The bearer-token comparison uses byte length, so a multi-byte token can no longer throw (OP-20).

### Fixed
- Publishing locks are durable leases stored on the post (owner, fence, expiry), not an in-process Set. A second worker gets `409`, and a worker that lost its lease is fenced out (OP-03).
- A post left in `publishing` by a crashed worker is put back in the queue once its lease expires, instead of staying stuck forever (OP-04).
- Each channel's delivery result is saved as soon as that channel finishes, so a crash mid-publish cannot re-post channels that already succeeded (OP-05).
- A partially published X thread resumes from the last tweet that succeeded instead of reposting the whole thread. Progress is checkpointed per tweet and bound to the thread text (OP-06).
- Deleting or editing a post that is being published now returns `409`.

### Added
- `store.update(collection, id, fn)` — an atomic read-modify-write (SQLite `BEGIN IMMEDIATE` transaction) used for leases.
- `PUBLISH_LEASE_MS`, `INSTANCE_ID`, `WEBHOOK_ALLOWED_HOSTS`, `ALLOW_ANONYMOUS` environment variables.
- `test/reliability.test.js` with a regression test for each finding above.

### P1 hardening (OP-07 … OP-19)
- **OP-07:** autopilot slots are reserved atomically (`slots` collection) before a post is generated, and `fillSlots()` cannot interleave with itself — two workers no longer double-book a slot.
- **OP-08:** a sandbox delivery no longer counts as a real one; switching `SANDBOX_MODE` off still publishes to the channel for real.
- **OP-10:** clients may only set `status` to `draft` or `scheduled`. `publishing`, `published`, `partial` and `failed` are server-owned and return `400` from the API.
- **OP-11:** every outbound publish request has a hard timeout (`PUBLISH_TIMEOUT_MS`, default 15 s) and reports `… timed out after N ms`.
- **OP-12:** `/api/*` is rate limited per IP (`RATE_LIMIT_MAX` 300/min, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_DISABLED`); over the limit returns `429` with `Retry-After`. The health check is exempt.
- **OP-13:** `updateChannel` runs the same checks as `createChannel` (name, envPrefix, config shape, `enabled` boolean, webhook URL) and refuses a `type` change.
- **OP-14:** provider error text is redacted before it is stored or returned — secret-looking env values, `Bearer …` tokens, `token=`/`password=` parameters and URL credentials become `[redacted]`. Applies to delivery errors, `lastError`, LLM `fallbackReason` and API error responses.
- **OP-15:** duplicate `channelIds` are dropped on save and de-duplicated again while publishing, so one attempt never publishes twice to the same channel.
- **OP-16:** a malformed `scheduledFor` is a `400`, not a `500` (create and update).
- **OP-17:** `POST /api/autopilot/generate-now` creates an approval-only draft (`status: draft`, `meta.needsApproval: true`) instead of scheduling the post.
- **OP-18:** the JSON store takes an exclusive lock file for writes, reloads the file when another process changed it, and releases the lock afterwards (stale locks expire after 10 s).
- **OP-19:** a 2xx provider response without the expected id/uri (X tweet id, LinkedIn post id, Reddit post id, Bluesky record uri/session) is recorded as a failed delivery, not a success.
- **OP-09** was already covered by the RC1 lease: a post being published cannot be deleted.
- New `test/hardening.test.js` (15 tests).

### RC2.0 — platform capability model
- New `src/platforms.js`: one registry per channel type — `textLimit`, `titleLimit`, `thread`, `media[]`, `maxMedia`, `maxMediaBytes`. Drivers, validation, `/api/config` and the dashboard's counters read from it; the hard-coded 280/3000/300 numbers are gone from the drivers.
- New `validateForChannel(channel, post)`: text length (code points, not UTF-16 units), thread support and per-part length, explicit Reddit title length, media kind/count/size (used once media posts land in RC2.2).
- `POST /api/posts/:id/validate` returns per-channel findings without publishing; `GET /api/config` now carries `platforms`; `GET /api/channels` adds `capabilities` to each channel.
- A publish runs the same checks before any network call — a post that cannot fit a channel fails with a named limit and no request is sent.
- Reddit: an explicit title over the limit is now an error instead of being cut silently; a title derived from the first line is still trimmed.
- `docs/design/oauth-token-store.md`: design note for the RC2.1 token store (encrypted at rest, key from the environment, lease-protected refresh).
- New `test/platforms.test.js` (7 tests).

### RC2.1 — OAuth token store
- `src/tokens.js`: AES-256-GCM encrypted tokens in a `tokens` collection, key from `TOKEN_ENCRYPTION_KEY`, channel id + field bound as additional authenticated data.
- `src/oauth.js`: provider table (Pinterest, Facebook, Threads, Instagram, YouTube, TikTok, Mastodon), PKCE, authorize URL, code exchange, refresh.
- `GET /api/oauth/:type/start` and `GET /api/oauth/:type/callback` (single-use state), `POST /api/channels/:id/disconnect`, `accessTokenFor()` with a lease-protected refresh, `needs_reauth` on a failed refresh. `channelView.credentials` reports `connected`, `expiresAt`, `scopes`, `needsReauth` — never the token.

### RC2.2 — Media Vault
- `POST /api/media` (raw body), `GET /api/media`, `GET /api/media/:id`, `DELETE /api/media/:id`, and the public `GET /media/:id` route for platforms that fetch by URL. Assets are deduplicated by sha256 under `DATA_DIR/media` (`MEDIA_MAX_BYTES`, `PUBLIC_URL`).
- Posts carry `media: [assetId]`; validation checks kind, count and size; `mediaUpload` in the registry says which drivers actually upload.

### RC2.3 — ten new adapters
- `mastodon`, `telegram`, `discord`, `wordpress`, `facebook`, `threads`, `instagram`, `pinterest`, `youtube`, `tiktok` — each with limits in the registry, a `docs/Setup-*.md` page, id validation and a timeout. Mastodon, Telegram, Discord, WordPress upload files; Instagram, Threads, Pinterest, Facebook and TikTok fetch them by URL; YouTube uses a resumable upload.

### RC2.2b — media upload for X and LinkedIn
- X: `POST https://api.x.com/2/media/upload` (multipart, `media_category` `tweet_image`/`tweet_gif`), ids attached to the first tweet only. Works with the OAuth 2.0 user token or OAuth 1.0a.
- LinkedIn: Images API — `initializeUpload` → `PUT` the bytes to the returned `uploadUrl` → post with `shareMediaCategory: IMAGE` and the `urn:li:image:…` URN. `LINKEDIN_VERSION` (default `202606`) sets the `LinkedIn-Version` header.
- The registry now says which media kinds each driver actually uploads (`mediaUploadKinds`); video on X and LinkedIn is refused by validation with a clear message.
- New tests in `test/rc2.test.js` (3).

### RC4 — Proof Ledger (signed delivery receipts)
- `src/receipts.js`: Ed25519 signing key (from `RECEIPT_SIGNING_KEY`, or generated once in `DATA_DIR/keys`), canonical JSON, `verifyReceipt()` that checks the embedded key's fingerprint and the signature.
- Every successful delivery writes a receipt: post, channel, remote id, URL, `contentSha256`, `mediaSha256`, approval revision, delivery time, signer and signature; the delivery record carries `receiptId`.
- `GET /api/receipts`, `GET /api/receipts/:id`, `POST /api/receipts/verify`, `GET /api/receipts/key`.
- `node cli.js verify <receipt.json>` verifies a receipt offline (no store, no server).
- Docs: `docs/Proof-Ledger.md`. Tests: `test/receipts.test.js` (5).

### RC2.4 — reconciliation
- A request that times out after sending is recorded with `unknown: true`; before the retry the driver's `reconcile()` (Mastodon) checks whether the post already exists, and the result is used instead of posting again.
- New `test/rc2.test.js` (12 tests).

## [1.1.0] - 2026-10-21

### Added
- SQLite persistence (built-in `node:sqlite` or `better-sqlite3`) with an atomic JSON-file fallback (`STORE_DRIVER`).
- Real channel drivers: X API v2 with OAuth 1.0a signing or an OAuth 2.0 user token, and threads as reply chains; LinkedIn UGC; Reddit password-grant or token auth; Bluesky AT Protocol with link and hashtag facets; HMAC-signed webhooks.
- Explicit `sandbox` channel type and a global `SANDBOX_MODE`. Sandbox results are labelled and never include fake URLs.
- AI providers: OpenAI (and compatible endpoints), Anthropic, Google Gemini and Ollama, with a deterministic offline heuristic fallback that records why it was used.
- In-process scheduler with per-channel delivery logs, retries with exponential backoff, and partial/failed states.
- Autopilot cadence slot filling over a 1 to 14 day horizon, plus evergreen topic recycling.
- New dashboard served by the API: overview, composer with per-platform overrides and counters, queue, calendar, channels and autopilot.
- Optional `API_TOKEN` bearer auth, `cli.js tick` for cron, and a Docker healthcheck with a non-root user.
- Test suite (`node --test`), ESLint, CI on Node 20, 22 and 24, Docker build check, Dependabot.
- Next.js landing site on GitHub Pages, wiki docs, OpenAPI spec, llms.txt, CITATION.cff and community files.

### Removed
- All seeded demo channels, posts and topics, and the hard-coded analytics (`totalPublished: 142` and others). See [AUDIT.md](AUDIT.md).
- `credentials` stored in the database.
- The localStorage-only `open_post.html`, replaced by the API-backed dashboard in `public/`.
- `node-cron`, `cors` and `dotenv` dependencies.

## [1.0.0] - 2026-10-20

- Initial prototype: Express server, autopilot templates, channel adapters and a standalone HTML app. Publishing was simulated by default.

[1.1.0]: https://github.com/CodesbyFebin/Open-Post/compare/6dceaef...v1.1.0
[1.0.0]: https://github.com/CodesbyFebin/Open-Post/commit/6dceaef
