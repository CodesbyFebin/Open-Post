# Setup: Discord

Discord publishing uses a channel webhook — no bot user is needed.

## 1. What you need

- `DISCORD_WEBHOOK_URL` — Channel settings → Integrations → Webhooks → Copy URL (or put it in the channel config.url)

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `DISCORD_WEBHOOK_URL` | `https://discord.com/api/webhooks/…` | Channel settings → Integrations → Webhooks → Copy URL (or put it in the channel config.url) |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"discord","name":"Discord"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/discord/start?channelId=<id>` and approve access at the provider.
The callback stores the tokens encrypted (`TOKEN_ENCRYPTION_KEY`); see
[OAuth token store](https://github.com/CodesbyFebin/Open-Post/blob/main/docs/design/oauth-token-store.md).

## 4. Test it

```bash
curl -s -X POST http://localhost:3000/api/posts -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"content":"Hello from Open Post","channelIds":["ch_…"]}'
curl -s -X POST http://localhost:3000/api/posts/post_…/validate -H "Authorization: Bearer $API_TOKEN"
curl -s -X POST http://localhost:3000/api/posts/post_…/publish-now -H "Authorization: Bearer $API_TOKEN"
```

`validate` answers from the platform registry before anything is sent.

## Notes

The webhook URL is checked by the same SSRF guard as any webhook: private and loopback addresses are refused unless listed in WEBHOOK_ALLOWED_HOSTS.

**Limits:** 2000 characters, one attachment.
