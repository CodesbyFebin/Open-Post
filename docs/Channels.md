# Channels

A **channel** is one account on one network. Open Post never stores secrets in its database. Each channel has an **env prefix**, and the driver reads `<PREFIX>_<KEY>` from the environment. The Channels screen and `GET /api/channels` show `credentials.ready` and the list of `missing` variable *names*, never their values. Each channel also carries `capabilities` from the platform registry (`src/platforms.js`): its text limit, whether it takes threads, and which media it accepts.

| Type | Default prefix | Setup guide |
| --- | --- | --- |
| `x` (alias `twitter`) | `X` | [Setup: X (Twitter)](Setup-X) |
| `linkedin` | `LINKEDIN` | [Setup: LinkedIn](Setup-LinkedIn) |
| `reddit` | `REDDIT` | [Setup: Reddit](Setup-Reddit) |
| `bluesky` | `BLUESKY` | [Setup: Bluesky](Setup-Bluesky) |
| `webhook` | `WEBHOOK` | [Setup: Webhooks (n8n, Make, Zapier)](Setup-Webhooks) |
| `sandbox` | — | No setup. Records a delivery without any network call |
| `mastodon` | `MASTODON` | [Setup: Mastodon](Setup-Mastodon) |
| `telegram` | `TELEGRAM` | [Setup: Telegram](Setup-Telegram) |
| `discord` | `DISCORD` | [Setup: Discord](Setup-Discord) |
| `wordpress` | `WORDPRESS` | [Setup: WordPress](Setup-WordPress) |
| `facebook` | `FACEBOOK` | [Setup: Facebook Page](Setup-FacebookPage) |
| `threads` | `THREADS` | [Setup: Threads](Setup-Threads) |
| `instagram` | `INSTAGRAM` | [Setup: Instagram](Setup-Instagram) |
| `pinterest` | `PINTEREST` | [Setup: Pinterest](Setup-Pinterest) |
| `youtube` | `YOUTUBE` | [Setup: YouTube](Setup-YouTube) |
| `tiktok` | `TIKTOK` | [Setup: TikTok](Setup-TikTok) |

## OAuth channels

Pinterest, Facebook, Threads, Instagram, YouTube, TikTok and Mastodon can take their token from an
OAuth connect flow instead of an environment variable: create the channel, call
`GET /api/oauth/<type>/start?channelId=<id>`, open the returned URL and approve access. The tokens are
stored encrypted with `TOKEN_ENCRYPTION_KEY` (see `docs/design/oauth-token-store.md`); the API only
reports `credentials.connected`, `expiresAt`, `scopes` and `needsReauth`. `POST /api/channels/:id/disconnect`
removes them.

## Multiple accounts on one network

Create the channel with a custom prefix (uppercase letters, digits and underscores, starting with a letter):

```bash
curl -X POST localhost:3000/api/channels -H 'Content-Type: application/json' \
  -d '{"type":"x","name":"Brand 2 on X","envPrefix":"X_BRAND2"}'
```

Then set `X_BRAND2_API_KEY`, `X_BRAND2_API_SECRET`, `X_BRAND2_ACCESS_TOKEN` and `X_BRAND2_ACCESS_SECRET`, and restart.

## Disabling a channel

**Disable** on the channel card (`PUT /api/channels/:id {"enabled":false}`) keeps the channel but makes deliveries to it fail with "Channel is disabled". Deleting a channel doesn't delete posts; deliveries to it fail with "Channel was deleted".

## Sandbox

- A `sandbox` **channel** always records `{ ok: true, sandbox: true, url: null }`.
- `SANDBOX_MODE=true` routes **every** channel to the sandbox, whatever its type, without checking credentials.
