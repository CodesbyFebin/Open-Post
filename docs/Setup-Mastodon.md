# Setup: Mastodon

Mastodon is open source and federated: every account lives on an instance, and the API is per instance.

## 1. What you need

- `MASTODON_INSTANCE` — Your instance, no trailing slash
- `MASTODON_ACCESS_TOKEN` — From Preferences → Development → New application (scopes read, write)
- `MASTODON_CLIENT_ID / MASTODON_CLIENT_SECRET` — Only for the OAuth connect flow

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `MASTODON_INSTANCE` | `https://mastodon.social` | Your instance, no trailing slash |
| `MASTODON_ACCESS_TOKEN` | `…` | From Preferences → Development → New application (scopes read, write) |
| `MASTODON_CLIENT_ID / MASTODON_CLIENT_SECRET` | `—` | Only for the OAuth connect flow |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"mastodon","name":"Mastodon"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/mastodon/start?channelId=<id>` and approve access at the provider.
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

Threads are posted as replies (split with a line containing ---). Images and videos go through the media endpoint first. A retry sends the same Idempotency-Key, so Mastodon will not create the status twice.

**Limits:** 500 characters per part, up to 4 media files, 16 MB each.
