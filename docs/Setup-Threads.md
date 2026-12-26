# Setup: Threads

Threads uses the Threads API with a Threads user id and token.

## 1. What you need

- `THREADS_USER_ID` — Your Threads user id
- `THREADS_ACCESS_TOKEN` — Access token with threads_basic and threads_content_publish
- `THREADS_CLIENT_ID / THREADS_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `THREADS_USER_ID` | `1234567890` | Your Threads user id |
| `THREADS_ACCESS_TOKEN` | `TH…` | Access token with threads_basic and threads_content_publish |
| `THREADS_CLIENT_ID / THREADS_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"threads","name":"Threads"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/threads/start?channelId=<id>` and approve access at the provider.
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

Publishing is two calls: create a container, then publish it. Threads are posted as replies. Images are fetched by URL from PUBLIC_URL.

**Limits:** 500 characters per part, up to 20 images.
