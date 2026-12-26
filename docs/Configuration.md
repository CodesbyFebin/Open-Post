# Configuration

Everything is configured with environment variables, usually through `.env`. See [`.env.example`](https://github.com/CodesbyFebin/Open-Post/blob/main/.env.example).

## Server

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a reverse proxy |
| `DATA_DIR` | `./data` | Where `open-post.db` / `open-post.json` live |
| `STORE_DRIVER` | `auto` | `auto`, `sqlite` or `json` |
| `TZ` | system | Time zone used for cadence slots, e.g. `Asia/Kolkata` |
| `API_TOKEN` | — | **Required.** `/api/*` (except `/api/health`) needs `Authorization: Bearer <token>`. With no token the API answers `503` and refuses every request. The dashboard asks for it. |
| `ALLOW_ANONYMOUS` | `false` | `true` runs the API without a token. Only for a trusted, local-only instance. |
| `CORS_ORIGIN` | — | Allow one browser origin to call the API |
| `RATE_LIMIT_MAX` | `300` | Requests per IP per window on `/api/*` (the health check is exempt); over the limit returns `429` with `Retry-After` |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Length of the rate-limit window |
| `RATE_LIMIT_DISABLED` | `false` | `true` turns the rate limiter off |

## Per-platform credentials

Each channel reads `<PREFIX>_<KEY>` from the environment (see [Channels](Channels) and the `Setup-*` pages). OAuth connect flows also read `<TYPE>_CLIENT_ID` and `<TYPE>_CLIENT_SECRET`, e.g. `PINTEREST_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `MASTODON_INSTANCE`.
| `NODE_ENV` | — | `production` hides internal error messages |

## Publishing

| Variable | Default | Description |
| --- | --- | --- |
| `SANDBOX_MODE` | `false` | `true` sends every channel to the sandbox driver. Nothing leaves the machine. |
| `SCHEDULER_INTERVAL_MS` | `30000` | How often due posts are checked |
| `SCHEDULER_DISABLED` | `false` | Turn off the in-process scheduler (use `cli.js tick` instead) |
| `MAX_PUBLISH_ATTEMPTS` | `3` | Attempts before a post becomes `failed` / `partial`. Backoff is 1, 2, 4 … minutes |
| `PUBLISH_LEASE_MS` | `300000` | How long a publishing lease lasts before another worker may take the post over. A post interrupted by a crash resumes after this time |
| `INSTANCE_ID` | random | Name this worker in publish leases (useful when running several workers) |
| `PUBLIC_URL` | — | Public base URL of this server (e.g. `https://post.example.com`). Needed for OAuth callbacks and for platforms that fetch media by URL |
| `MEDIA_MAX_BYTES` | `26214400` | Largest media upload (25 MB) |
| `TOKEN_ENCRYPTION_KEY` | — | 32 bytes (64 hex or base64). Encrypts OAuth tokens at rest; required only for OAuth channels |
| `RECEIPT_SIGNING_KEY` | — | Ed25519 private key for Proof Ledger receipts (PKCS#8 PEM or base64 DER). Unset: a key is generated once in `DATA_DIR/keys` |
| `PUBLISH_TIMEOUT_MS` | `15000` | Hard timeout on every outbound publish request (`0` turns it off) |
| `WEBHOOK_ALLOWED_HOSTS` | — | Comma-separated hostnames that may skip the webhook SSRF guard, e.g. `127.0.0.1` for a local receiver. Webhooks to loopback, private and metadata addresses are refused by default |

## AI

| Variable | Description |
| --- | --- |
| `AI_PROVIDER` | `heuristic` (default), `openai`, `anthropic`, `gemini`, `ollama` |
| `AI_MODEL` | Override the model. Defaults: `gpt-4o-mini`, `claude-3-5-haiku-latest`, `gemini-1.5-flash`, `llama3.1` |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | OpenAI or any compatible endpoint (e.g. a local gateway) |
| `ANTHROPIC_API_KEY` | Anthropic |
| `GEMINI_API_KEY` | Google AI Studio key |
| `OLLAMA_URL` | Default `http://localhost:11434` |
| `AI_API_KEY` | Generic fallback key used by whichever provider is selected |

## Channel credentials

Each channel has an **env prefix** (default `X`, `LINKEDIN`, `REDDIT`, `BLUESKY`, `WEBHOOK`). The driver reads `<PREFIX>_<KEY>`. To run a second X account, create a channel with prefix `X_BRAND2` and set `X_BRAND2_API_KEY`, `X_BRAND2_API_SECRET` and so on. See [Channels](Channels) for each network's keys.
