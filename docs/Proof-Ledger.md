# Proof Ledger — signed delivery receipts

Every successful delivery writes a **receipt**: a small JSON document that records what was
published, where it landed, the hash of the exact content, and an **Ed25519 signature** over all
of it. The public key travels inside the receipt, so a receipt can be checked without this server.

## What a receipt contains

```json
{
  "id": "rcpt_3f1c9a0d2b7e4a11",
  "version": 1,
  "postId": "post_ab12…",
  "channelId": "ch_7c9…",
  "channelType": "x",
  "remoteId": "1850…",
  "url": "https://x.com/i/status/1850…",
  "contentSha256": "4e1b…",
  "mediaSha256": ["a90c…"],
  "approval": { "contentRevision": "2026-12-26T09:14:02.000Z", "contentSha256": "4e1b…", "approvedAt": null },
  "deliveredAt": "2026-12-26T09:15:41.000Z",
  "sandbox": false,
  "reconciled": false,
  "signer": { "alg": "ed25519", "keyId": "key_5b2f…", "publicKey": "<base64 SPKI>" },
  "signature": { "alg": "ed25519", "keyId": "key_5b2f…", "value": "<base64>", "signedAt": "…" }
}
```

- `contentSha256` is the SHA-256 of the text that was actually sent for that platform (after
  `platformOverrides`), not of the raw post body.
- `mediaSha256` lists the hashes of the attached assets.
- `signature.value` signs the canonical JSON of the receipt **without** the `signature` field:
  keys sorted, no whitespace.

## Verify a receipt

**With the CLI** (no server, no store, no network):

```bash
curl -s "$B/api/receipts/rcpt_…" -H "Authorization: Bearer $API_TOKEN" > receipt.json
node cli.js verify receipt.json
# valid  rcpt_3f1c9a0d2b7e4a11  x  remote=1850…  delivered=2026-12-26T09:15:41.000Z
```

**Through the API:**

```bash
curl -s -X POST "$B/api/receipts/verify" -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' --data @receipt.json
# {"valid":true,"reason":null}
```

**Anywhere else:** the receipt carries the public key (`signer.publicKey`, base64 SPKI). Verify the
Ed25519 signature over the canonical JSON yourself and check that `keyId` equals
`key_<first 16 hex of sha256(publicKey)>`.

## The signing key

- `RECEIPT_SIGNING_KEY` in the environment — PKCS#8 PEM, or base64 PKCS#8 DER — is used when set.
- Otherwise a key is generated on first use and written to `DATA_DIR/keys/receipt-signing-key.pem`
  with mode `0600`.
- `GET /api/receipts/key` returns the public key and its `keyId`.
- Rotating the key changes `keyId`; old receipts still verify, because each receipt carries the key
  that signed it.

## What it proves, and what it does not

A valid signature proves the **integrity and origin** of the recorded evidence: this server, holding
this key, recorded this content hash as delivered to this channel at this time, and nothing in the
receipt has been changed since.

It does **not** prove that the platform still hosts the post, or that the remote id is still live.
That needs a separate lookup against the platform. Treat a receipt as evidence of what Open Post
did, not as a guarantee about the platform's current state.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/receipts?postId=&channelId=` | List receipts |
| `GET` | `/api/receipts/:id` | One receipt (the file you verify) |
| `POST` | `/api/receipts/verify` | Verify a receipt JSON |
| `GET` | `/api/receipts/key` | The public signing key and its id |

Delivery records in `POST /api/posts/:id/publish-now` and in the post's `deliveries[]` carry
`receiptId` when a receipt was written.
