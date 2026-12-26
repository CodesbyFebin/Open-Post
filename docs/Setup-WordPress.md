# Setup: WordPress

WordPress sites with the REST API enabled accept application passwords.

## 1. What you need

- `WORDPRESS_URL` — Site URL, no trailing slash
- `WORDPRESS_USERNAME` — Your WordPress user
- `WORDPRESS_APP_PASSWORD` — Users → Profile → Application Passwords

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `WORDPRESS_URL` | `https://blog.example.com` | Site URL, no trailing slash |
| `WORDPRESS_USERNAME` | `admin` | Your WordPress user |
| `WORDPRESS_APP_PASSWORD` | `xxxx xxxx xxxx` | Users → Profile → Application Passwords |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"wordpress","name":"WordPress"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/wordpress/start?channelId=<id>` and approve access at the provider.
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

The first line of the content (or platformOverrides.wordpress.title) becomes the post title. An image becomes the featured media.

**Limits:** Title 200 characters, body unlimited, one image.
