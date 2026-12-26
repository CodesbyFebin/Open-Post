# Setup: YouTube

YouTube takes a video file and uploads it with a resumable upload.

## 1. What you need

- `YOUTUBE_ACCESS_TOKEN` — Token with the youtube.upload scope
- `YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `YOUTUBE_ACCESS_TOKEN` | `ya29…` | Token with the youtube.upload scope |
| `YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"youtube","name":"YouTube"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/youtube/start?channelId=<id>` and approve access at the provider.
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

Upload a video with POST /api/media (video/mp4) and attach it to the post. The first line of the content becomes the title.

**Limits:** Title 100 characters, description 5000, one video.
