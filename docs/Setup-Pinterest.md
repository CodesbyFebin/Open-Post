# Setup: Pinterest

A Pinterest pin is a board, a title, a description and an image.

## 1. What you need

- `PINTEREST_ACCESS_TOKEN` — Token with pins:write and boards:read
- `PINTEREST_BOARD_ID` — The board to pin to
- `PINTEREST_CLIENT_ID / PINTEREST_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `PINTEREST_ACCESS_TOKEN` | `pina_…` | Token with pins:write and boards:read |
| `PINTEREST_BOARD_ID` | `1234567890` | The board to pin to |
| `PINTEREST_CLIENT_ID / PINTEREST_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"pinterest","name":"Pinterest"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/pinterest/start?channelId=<id>` and approve access at the provider.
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

The image is fetched by URL from PUBLIC_URL, so PUBLIC_URL must be reachable.

**Limits:** Title 100 characters, description 500, one image.
