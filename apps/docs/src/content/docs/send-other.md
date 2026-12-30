---
title: From another language
description: Sign an assertion, get a token and send events to the HTTP API from any language.
---

[Connect the app](/flarebell/connect/#send-errors-over-the-http-api) first, and choose
**Another language**.

Do these steps in your own code.

1. In the app, sign an assertion with the private key. It is a JWT, signed with `EdDSA`,
   with the key ID in the header and these claims:

   | Header or claim | Value |
   | --- | --- |
   | `alg` | `EdDSA` |
   | `kid` | The key ID from the setup page. |
   | `iss` | The integration ID. |
   | `aud` | `flarebell` |
   | `iat` | The current time, in seconds. |
   | `exp` | `iat` plus at most 600 (10 minutes). |
   | `jti` | A new random string (up to 100 characters) for every assertion. Each can be used once. |

2. Swap the assertion for a token:

   ```bash
   curl -X POST https://flarebell.example.com/v1/auth/token \
     -H "Authorization: Bearer $ASSERTION"
   ```

   The reply is `201` with `{"token": "fbt_...", "expires_at": <unix seconds>, "service": ...,
   "environment": ...}`. Keep the token in memory and ask for a new one a few minutes before
   `expires_at`. Any failure to get a token is `401` with no detail (wrong key, expired or
   reused assertion, disabled integration), or `503` if Flarebell isn't set up for tokens.

3. Send events, up to 100 and 256 KB per request, as `application/json`:

   ```bash
   curl -X POST https://flarebell.example.com/v1/events \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"events": [{
       "errorKind": "job",
       "route": "MyApp.Workers.SendDigest",
       "fingerprint": "send-digest-failed",
       "error": {
         "name": "RuntimeError",
         "message": "mailer refused the message",
         "stack": "    (my_app 0.1.0) lib/my_app/workers/send_digest.ex:21: MyApp.Workers.SendDigest.perform/1"
       }
     }]}'
   ```

   `errorKind` says what failed. It is one of these, and an alert's title names it:

   | `errorKind` | Title, with the route `X` | Required |
   | --- | --- | --- |
   | `request` (the default) | `KeyError in GET X` | `method`, `status` |
   | `page` | `KeyError in page X` | `error` |
   | `job` | `KeyError in job X` | `error` |
   | `process` | `KeyError in process X` | `error` |
   | `log` | `KeyError logged by X` | `error` |
   | `browser` | `KeyError in the browser on X` | `error` |

   The rest is optional: `route` (a template such as `/orders/:id`, or a name such as a job's),
   `path`, `error` (`name`, `message`, `stack`), `fingerprint`, `count`, `timestamp` (unix seconds), `version`
   (`id`, `tag`, `timestamp`) and `headers`. Without a `fingerprint`, errors are grouped by
   type, message, route and, when the stack has `at` lines, its top frame. The kind doesn't
   group errors: an alert takes the latest one. `browser` is the exception, and is
   [grouped by the function's name](/flarebell/send-browser/#how-browser-errors-are-grouped). Flarebell removes
   [some personal data and secrets](/flarebell/personal-data/) on its side. `service` and `environment` are
   ignored. How much of the stack is kept, and which stacks are shown in emails, is on
   [Supported languages](/flarebell/languages/#stack-traces).

   `timestamp` is when the error happened. Leave it out to use the time it arrives. A late
   error still counts: an alert opens if enough errors happened within one rule period. A time
   in the future, or more than 7 days old, is taken to be a wrong clock and replaced by the
   time it arrived. Errors dated before an alert was resolved don't reopen it, so an app with a
   slow clock can miss a "back again" email until its clock passes that time.

## Behind Cloudflare Access

If Flarebell's `/v1` is [behind Access](/flarebell/deploy/#10-put-the-rest-behind-access), send the
service token's two headers with **both** requests, as well as `Authorization`:

```bash
curl -X POST https://flarebell.example.com/v1/auth/token \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $ASSERTION"
```

Access answers a missing, wrong or expired token with `403` and an HTML page. Keep the events and
try again later. Don't follow redirects, which would carry the token with them.

## Send a version

Add `version` to each event, so that an alert can show it and say when an error is
[new in a version](/flarebell/alerts/#new-in-a-version). The commit you built from makes a good
`id`:

```json
"version": { "id": "4f9c2e1", "tag": "v1.2.3", "timestamp": "2027-01-05T09:30:00Z" }
```

- `id` names the version, in up to 100 characters. Send the same one from every copy of a
  version, and a different one for each version.
- `tag` is a readable name, shown instead of the `id`. It's optional.
- `timestamp` is when the version was made, such as the commit's time, in ISO 8601. It's
  optional. Flarebell uses it to tell which of two versions is older.

## Limits and answers

What each answer to `POST /v1/events` means, and what to do. The TypeScript client does this
for you.

| Status | Meaning | What the app should do |
| --- | --- | --- |
| `202` | The request was read. `{"accepted": n, "dropped": m}` counts the events recorded and the ones left out (invalid, or not recordable). | Don't resend. If `dropped` is more than 0, look at your events: invalid ones are dropped without an error. |
| `400` | Not JSON, not `{"events": [...]}`, or more than 100 events. | Fix the request. Don't retry it as it is. |
| `401` | The token is expired or wrong, the integration is disabled or deleted, or its key was removed. | Ask for a new token once and resend. If that fails too, stop and tell an admin. |
| `413` | Over 256 KB. | Split the batch. |
| `415` | Not `application/json`. | Fix the header. |
| `429` | More than 1,000 events in a minute for this integration. Nothing was recorded. | Wait for the `Retry-After` header (60 seconds) and resend the same batch. |
| `503` | Nothing could be recorded, or Flarebell isn't set up for tokens. | Resend the same batch later, waiting longer after each failure. |

The rate limit is the `INGEST_LIMIT` entry in `wrangler.toml` (1,000 events per 60 seconds,
counted per integration in each Cloudflare location).
