# Setup: TikTok

TikTok publishes a video by URL (PULL_FROM_URL).

## 1. What you need

- `TIKTOK_ACCESS_TOKEN` — Token with the video.publish scope
- `TIKTOK_CLIENT_ID / TIKTOK_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `TIKTOK_ACCESS_TOKEN` | `act.…` | Token with the video.publish scope |
| `TIKTOK_CLIENT_ID / TIKTOK_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"tiktok","name":"TikTok"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/tiktok/start?channelId=<id>` and approve access at the provider.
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

The video is pulled from PUBLIC_URL, so the media route must be reachable from the internet. TikTok answers with a publish id; the video is processed after the call returns.

**Limits:** 2200 characters, one video.
