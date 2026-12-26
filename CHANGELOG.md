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
