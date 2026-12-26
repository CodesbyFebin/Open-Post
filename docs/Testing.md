# Testing

```bash
npm test          # node --test test/*.test.js
npm run lint      # eslint (flat config in eslint.config.js)
```

CI (`.github/workflows/ci.yml`) runs lint and the tests on Node 20, 22 and 24. It also boots the server in sandbox mode and requests `/api/health` and `/`, builds and health-checks the Docker image, and builds the site.

## Suites

| File | Covers |
| --- | --- |
| `test/api.test.js` | Full REST flow on both the `auto` (SQLite) and `json` stores. Checks the empty initial state (no seed data), validation, that stored secrets are rejected, webhook delivery to a **real local HTTP server** with HMAC verification, retry and backoff state, filters, analytics, and that the dashboard is served. Also checks `API_TOKEN` auth and that `SANDBOX_MODE` never touches the network |
| `test/drivers.test.js` | OAuth 1.0a header format and determinism, X threads as a reply chain plus the 280 limit, LinkedIn UGC body, the Reddit token exchange and submit form, Bluesky session/record/facet byte offsets, and that `credentialStatus` never leaks values |
| `test/reliability.test.js` | RC1 P0 regressions: API fails closed without `API_TOKEN` (503) and the `ALLOW_ANONYMOUS` opt-out, multi-byte token compare, webhook SSRF guard on save and on publish, webhook redirects not followed, publish lease blocks a second worker and fences a stale one, locked posts cannot be edited or deleted, crash recovery from `publishing`, per-channel result persistence, and X thread resume without reposting |
| `test/hardening.test.js` | P1 regressions: concurrent slot filling cannot double-book, sandbox successes do not block a real publish, clients cannot set internal post states, publish request timeouts, rate limiting, channel-update validation, secret redaction in provider errors and LLM fallback reasons, duplicate channel ids, malformed dates as 400s, generate-now as a draft, the JSON store across two handles, and 2xx responses without an id treated as failures |
| `test/receipts.test.js` | Proof Ledger: a delivery gets a signed receipt, verification through the API and offline with node:crypto alone, tampering is detected, the CLI verifier accepts a good file and exits non-zero on an edited one, `RECEIPT_SIGNING_KEY` replaces the generated key |
| `test/rc2.test.js` | RC2.1–RC2.4: token encryption and channel binding, the OAuth start/callback flow, refresh under a lease and `needs_reauth`, media upload dedupe and serving, per-platform media validation, the ten new adapters against a fake API, and reconciliation after a timeout |
| `test/platforms.test.js` | RC2.0: every channel type has a capability entry, limits come from the registry (driver and validator agree), characters are counted as code points, thread/title/media rules per platform, `POST /api/posts/:id/validate`, a post that cannot fit never reaches the network, and `/api/config` serves the registry |
| `test/autopilot.test.js` | Heuristic determinism and limits; OpenAI, Anthropic, Gemini and Ollama parsing; provider failure falling back with a reason; generate-now, slot filling, no double booking, evergreen recycling and scheduler dispatch |

## Helpers (`test/helpers.js`)

- `startApp({ env, driver, fetch })` starts the real Express app on a random port with a temporary data directory and the test defaults `API_TOKEN=test-token` + `WEBHOOK_ALLOWED_HOSTS=127.0.0.1`, and returns `{ api(method, url, body, headers), svc, env, close }`. `api()` sends the bearer token unless you pass your own `Authorization` header.
- `fakeFetch({ 'url-substring': [status, json] | fn })` records every call in `.calls`.
- `webhookReceiver()` is a real `http` server that records requests.

## Writing tests

- Never call real social or LLM APIs. Inject `fetch`.
- Pass `env` explicitly instead of mutating `process.env`.
- Run a single file with `node --test test/drivers.test.js`.
