# Setup: Instagram

Instagram publishes through the Instagram Graph API. Every post needs an image or a video.

## 1. What you need

- `INSTAGRAM_USER_ID` — The Instagram professional account id
- `INSTAGRAM_ACCESS_TOKEN` — Token with instagram_basic and instagram_content_publish
- `INSTAGRAM_CLIENT_ID / INSTAGRAM_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `INSTAGRAM_USER_ID` | `1784…` | The Instagram professional account id |
| `INSTAGRAM_ACCESS_TOKEN` | `IG…` | Token with instagram_basic and instagram_content_publish |
| `INSTAGRAM_CLIENT_ID / INSTAGRAM_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"instagram","name":"Instagram"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/instagram/start?channelId=<id>` and approve access at the provider.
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

Media is fetched by URL, so set PUBLIC_URL and upload the file with POST /api/media first. A text-only post is refused by validation.

**Limits:** 2200 characters, up to 10 media files.
