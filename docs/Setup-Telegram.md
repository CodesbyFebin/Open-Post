# Setup: Telegram

A Telegram bot posts into a chat or channel it has been added to.

## 1. What you need

- `TELEGRAM_BOT_TOKEN` — From @BotFather
- `TELEGRAM_CHAT_ID` — The chat or channel id; add the bot to the channel as an admin

## 2. Environment variables

| Variable | Example | Notes |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | `123456:ABC…` | From @BotFather |
| `TELEGRAM_CHAT_ID` | `-1001234567890` | The chat or channel id; add the bot to the channel as an admin |

## 3. Create the channel

```bash
curl -s -X POST http://localhost:3000/api/channels \
  -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"telegram","name":"Telegram"}'
```

With the OAuth connect flow, create the channel first, then open the URL returned by
`GET /api/oauth/telegram/start?channelId=<id>` and approve access at the provider.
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

With an image attached the post goes out as a photo with the text as caption (first 1024 characters).

**Limits:** 4096 characters, one image.
