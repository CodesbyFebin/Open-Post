# Design note — OAuth token store (RC2.1)

**Status:** implemented in RC2.1 — `src/tokens.js` (AES-256-GCM store), `src/oauth.js` (providers, PKCE, exchange, refresh), `GET /api/oauth/:type/start` and `/callback` in `src/app.js`, `accessTokenFor()` in `src/service.js`. Tests: `test/rc2.test.js`.

## The problem

Today every secret lives in an environment variable and the database holds channel metadata only
(`SECURITY.md`, `docs/Channels.md`). OAuth 2.0 platforms — Pinterest, Facebook, Threads, Instagram,
YouTube, TikTok — hand out an access token that expires in about an hour and a refresh token that
lasts months and **rotates on every use**. They cannot be pasted into `.env` once and forgotten, and
the callback has to give the token to the process that will use it.

## Options

| | Option | Verdict |
| --- | --- | --- |
| A | Env-var tokens only (today's model) | Keep as the fallback. Some platforms never issue a long-lived token, so the user would have to paste a fresh one every hour. |
| B | Plaintext tokens in the store | Rejected. The data directory gets backed up and copied; a stolen file would grant posting rights. |
| C | **Encrypted at rest, key in the environment** | **Recommended.** No new infrastructure, keeps the one-process + SQLite default. |
| D | External secret manager (Vault, SSM) | Rejected for the default install (extra service to run). Could be a later optional adapter. |

## Recommendation (C)

A new `tokens` collection, one document per channel:

```json
{
  "id": "ch_ab12…",
  "provider": "pinterest",
  "accessToken":  { "iv": "…", "tag": "…", "value": "…" },
  "refreshToken": { "iv": "…", "tag": "…", "value": "…" },
  "scopes": ["boards:read", "pins:write"],
  "tokenExpiresAt": "2026-12-26T10:00:00.000Z",
  "status": "ok",
  "keyId": "k1",
  "updatedAt": "…"
}
```

- **Cipher:** AES-256-GCM from `node:crypto`. Random 12-byte IV per write, auth tag stored next to the
  ciphertext, and the channel id plus the field name as additional authenticated data — a ciphertext
  copied onto another channel does not decrypt.
- **Key:** `TOKEN_ENCRYPTION_KEY` in the environment (32 bytes, hex or base64). `keyId` allows a
  rotation: read with the old key, re-encrypt on the next write. Without the key, OAuth channels
  cannot be used; env-token channels are unaffected and the server warns at boot.
- **Never returned:** the API keeps exposing only what it exposes today — `credentials.ready`,
  `expiresAt`, `scopes`, `needsReauth`. No token, encrypted or not, goes into an API response.
- **Redaction:** the existing `src/redact.js` also masks the plaintext of stored tokens if a provider
  ever echoes one back in an error.

## Flows

**Connect.** `GET /api/oauth/:type/start` (behind the bearer token) builds the provider's authorize
URL with PKCE (`S256`) and a signed, single-use `state` that carries the channel id and expires in
10 minutes. `GET /api/oauth/:type/callback?code&state` verifies the state, exchanges the code, encrypts
and stores the tokens, then redirects to the dashboard. The callback is the one route a browser
reaches without the bearer header, so the signed state is what authorises it.

**Refresh.** Before a publish, if the access token expires within 60 seconds the driver refreshes it.
The refresh runs under a short lease claimed with `store.update('tokens', channelId, …)` — providers
invalidate the old refresh token, so two concurrent publishes must not both spend it.

**Revoke.** Disconnecting a channel calls the provider's revoke endpoint where one exists and deletes
the token document. Deleting the channel does the same.

**Health.** When a refresh fails with `invalid_grant`, the document is marked `status: "needs_reauth"`
and deliveries to that channel fail with "Reconnect this channel" instead of retrying forever.

## Limits of this design

- It protects tokens **at rest** (a copied database, a backup, a leaked log). It does not protect
  against someone who has both the database and `TOKEN_ENCRYPTION_KEY`.
- The JSON store is single-writer under a lock file; SQLite runs the claim inside a transaction.
- Key rotation needs a moment where both keys are readable; the `keyId` field makes that explicit.

## Open questions for the maintainer

1. Is storing encrypted tokens in the database acceptable, given the current "secrets only in env
   vars" rule in `SECURITY.md`?
2. Should `TOKEN_ENCRYPTION_KEY` be required only when an OAuth channel exists (recommended), or
   always?
3. First OAuth platform to build against: Pinterest or Mastodon — whichever has the simplest app
   review, so W2 is not blocked by a platform queue.
