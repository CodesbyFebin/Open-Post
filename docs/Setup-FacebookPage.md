# Setup: Facebook Page

Posting to a Facebook Page uses a Page access token from the Graph API.

## 1. What you need

- `FACEBOOK_PAGE_ID` — The Page id
- `FACEBOOK_PAGE_ACCESS_TOKEN` — A long-lived Page access token with pages_manage_posts
- `FACEBOOK_CLIENT_ID / FACEBOOK_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `FACEBOOK_PAGE_ID` | `1234567890` | The Page id |
| `FACEBOOK_PAGE_ACCESS_TOKEN` | `EAAB…` | A long-lived Page access token with pages_manage_posts |
| `FACEBOOK_CLIENT_ID / FACEBOOK_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"facebook","name":"Facebook Page"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/facebook/start?channelId=<id>` and approve access at the provider.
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

An image is posted as a photo; the platform fetches it from PUBLIC_URL, so PUBLIC_URL must be reachable from the internet.

**Limits:** 63,206 characters, up to 10 images.
