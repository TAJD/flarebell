# Flarebell

Open-source error alerting that runs serverless on Cloudflare. Your app reports an error or
a 5xx response; Flarebell groups it by fingerprint and emails the owning team once per
incident, instead of once per error.

It runs in your own Cloudflare account and is built to fit the Workers Free plan.

**Status:** early, but running in production.

## How it works

```
your Worker ─ middleware ─▶ report() ─▶ Queue ─▶ Incident (Durable Object) ─▶ Queue ─▶ email
```

## Deploy

This puts Flarebell on your own Cloudflare account, at `https://flarebell.example.com`
(use your own hostname). Follow it top to bottom. Run every `pnpm exec wrangler` command
from `apps/core`.

You can also deploy a [release](https://github.com/TAJD/flarebell/releases) instead of
cloning: each one is a ready-built download with its own short README. Use it in place of
`apps/core` and `pnpm exec`, and follow the rest of this guide.

### 1. What you need

- A domain (zone) on Cloudflare, using Cloudflare DNS. Flarebell gets its own hostname in
  it, such as `flarebell.example.com`. It must be a custom domain: email can't be sent from
  `workers.dev`.
- Node 22.19 or later and pnpm.
- R2 turned on for the account (dashboard: **Storage & databases** > **R2**; it asks you
  to subscribe, and the free monthly allowance is included).
- Cloudflare Email Service (set up in step 4) and a Zero Trust organization (step 5).
- The Workers Free plan is enough. On it, email only reaches addresses you have verified
  in the account (step 4).

```bash
pnpm install
cd apps/core
pnpm exec wrangler login
```

### 2. Make your config file

The repo is public, so keep your hostname, email address and resource IDs out of it.
Copy the template to a file that git ignores, and use that file for every command:

```bash
cp wrangler.toml wrangler.production.toml
```

In `wrangler.production.toml`, add these two lines near the top, below
`compatibility_date` and above the first `[[...]]` table (TOML requires top-level keys to
come first). They serve the Worker on your hostname and turn `workers.dev` off:

```toml
workers_dev = false
routes = [{ pattern = "flarebell.example.com", custom_domain = true }]
```

The hostname must not already have a DNS record. Wrangler creates the record and the
certificate when you deploy.

### 3. Create the resources

Create everything by hand, so that each ID exists before you need it. (Wrangler can also
create KV, R2, D1 and queues on deploy, but the database has to exist before the
migrations in step 6 and the bucket before the expiry rule in step 7.)

```bash
pnpm exec wrangler d1 create flarebell
pnpm exec wrangler kv namespace create flarebell-kv
pnpm exec wrangler r2 bucket create flarebell-samples
pnpm exec wrangler queues create error-events
pnpm exec wrangler queues create error-events-dlq
pnpm exec wrangler queues create notifications
pnpm exec wrangler queues create notifications-dlq
```

If Wrangler offers to add a binding to your config, answer no. Copy the IDs it prints
into `wrangler.production.toml` yourself:

```toml
[[d1_databases]]
binding = "DB"
database_name = "flarebell"
database_id = "<D1 database ID>"
migrations_dir = "migrations"

[[kv_namespaces]]
binding = "KV"
id = "<KV namespace ID>"
```

Leave the R2 bucket, queue and Durable Object sections as they are. The two `-dlq` queues
hold messages that failed every retry; Cloudflare would create them on deploy, but
creating them now does no harm.

### 4. Set up email

1. In the dashboard, go to **Compute** > **Email Service** > **Email Sending** and select
   **Onboard Domain**. Choose the host Flarebell runs on (`flarebell.example.com`).
   Alerts are sent from `alerts@` plus that host, so that is the domain that must be
   onboarded. Cloudflare adds the DNS records for you: MX and SPF on `cf-bounce.<domain>`,
   DKIM on `cf-bounce._domainkey.<domain>`, and a DMARC record
   (`v=DMARC1; p=reject;`) if the domain has none. Check them under **Email Sending** >
   **Settings**; they can take 5 to 15 minutes to appear. If other services send mail from
   the same domain, loosen the DMARC policy to `p=none` first.
2. To send from another address, onboard that address's domain and set `EMAIL_FROM` (step
   5).
3. On the Workers Free plan, Cloudflare only delivers to verified destination addresses.
   Under **Email Service** > **Email Routing** > **Destination Addresses**, add each
   address that will get alerts, and your `OPERATOR_EMAIL`. Each owner must open the
   verification email and select **Verify email address**. Do this before you add team
   members. A recipient that isn't verified makes the send fail with
   `E_RECIPIENT_PLAN_RESTRICTED`. The Workers Paid plan removes the limit.

### 5. Protect the admin API with Access

The admin API lives under `/admin`. Cloudflare Access guards it; the Worker also checks
the Access token itself and answers `503` until `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are
set.

1. Create the admin group. In **Zero Trust** > **Access controls** > **Policies** >
   **Rule groups**, add a group named `flarebell-admins` with an Include rule listing the
   admins' email addresses.
2. If you want to script the API, create a service token: **Access controls** >
   **Service credentials** > **Service Tokens** > **Create Service Token**. Save the
   Client ID and Client Secret now; the secret is shown once.
3. Go to **Access controls** > **Applications** > **Create new application** >
   **Self-hosted and private** > **Add public hostname**. Enter `flarebell.example.com`
   with the path `admin`, which also covers everything under it. Do not protect the whole
   host: `/verify/*`, the page where team members confirm their address, must stay public.
4. Add two policies to the application:
   - Action **Allow**, Include the rule group `flarebell-admins`.
   - Action **Service Auth**, Include the service token (only if you made one).
5. Save. Then reopen the application (**Edit**) and copy the **Application Audience (AUD)
   Tag** from **Additional settings**. That is `ACCESS_AUD`.
6. Your team domain is `<team-name>.cloudflareaccess.com`; the team name is under
   **Zero Trust** > **Settings**. That is `ACCESS_TEAM_DOMAIN`, without `https://`.

### 6. Settings, migrations and deploy

Fill in the `[vars]` section of `wrangler.production.toml`:

| Setting | Value |
| --- | --- |
| `PUBLIC_URL` | `https://flarebell.example.com`. Used in confirmation links and to choose the sender. |
| `OPERATOR_EMAIL` | Your address, such as `you@example.com`. Receives mail when Flarebell itself fails. It must be a verified destination address (step 4). |
| `ACCESS_TEAM_DOMAIN` | `<team-name>.cloudflareaccess.com`. Host only, no `https://`. |
| `ACCESS_AUD` | The AUD tag from step 5. |
| `EMAIL_FROM` | Optional. Leave it `""` to send from `alerts@flarebell.example.com` (the host of `PUBLIC_URL`). |
| `ENVIRONMENT` | A label for this deployment. Set it to `production`. The Worker does not read it yet. |

Then apply the database migrations and deploy, in this order:

```bash
pnpm exec wrangler d1 migrations apply flarebell --remote --config wrangler.production.toml
pnpm exec wrangler deploy --config wrangler.production.toml
```

Check it:

```bash
curl https://flarebell.example.com/health
```

You should get `{"ok":true,"version":"x.y.z"}`. Opening `https://flarebell.example.com/admin/teams` in a
browser should send you to the Access login. After you sign in, open
`https://flarebell.example.com/admin/alerts` to see every alert. There you can acknowledge an
alert to stop its reminder emails, or mark it as resolved.

### 7. Expire stored samples after 30 days

Flarebell keeps a sample of some events in the `flarebell-samples` bucket. Add a rule that
deletes them after 30 days:

```bash
pnpm exec wrangler r2 bucket lifecycle add flarebell-samples expire-samples --expire-days 30
```

`pnpm exec wrangler r2 bucket lifecycle list flarebell-samples` shows the rule.

### 8. Connect an app

Sign in and open `https://flarebell.example.com/admin/apps/new`. Fill in the app's name
(it must match the name the app reports under), where it runs, the team, the environment
and when to alert. A new team needs a name and a first email address. Flarebell emails that
address a confirmation link, and they don't get alerts until they open it and press
**Confirm my address**. The link works for 7 days. When you press **Connect app**, you get
a setup page with the steps for your app, filled in.

**Confirmation email missing?** Check Junk first. Microsoft 365 may also hold it in
quarantine, where it doesn't show in any Outlook folder:

1. The recipient signs in at <https://security.microsoft.com/quarantine>, finds the message
   from `alerts@flarebell.example.com` and selects **Release**, or **Request release** if an
   admin has to approve it ([Microsoft's guide](https://learn.microsoft.com/en-us/defender-office-365/quarantine-end-user)).
2. Before you rely on alerts, ask a Microsoft 365 admin to allow the sending domain
   (`flarebell.example.com`) in the
   [Tenant Allow/Block List](https://learn.microsoft.com/en-us/defender-office-365/tenant-allow-block-list-email-spoof-configure).
   Otherwise alerts can be held in the same way. By default an allow entry expires 45 days
   after it was last used, so check it again if Flarebell has been quiet for a while.

"Delivered" in Cloudflare's email log only means the recipient's mail server accepted the
message, not that it reached the inbox. If the setup page says the email could not be
sent, the app is still connected. Fix the cause (usually the address is not a verified
destination, step 4), then press **Send a new link** beside the address on the setup page.

#### Or use the admin API

The commands below call the admin API with the service token from step 5. Set these first.
Alternatively, sign in through a browser and use any HTTP client that sends your Access
cookie.

```bash
export FB=https://flarebell.example.com/admin
export CF_ACCESS_CLIENT_ID=<Client ID>
export CF_ACCESS_CLIENT_SECRET=<Client Secret>
```

Create a team. The response has an `id`; set `TEAM_ID` to it:

```bash
curl -X POST "$FB/teams" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name": "Platform"}'
```

Add a member. The response has a `confirmation` field: if it says `"sent": false`, read its
`error`. To send a new link, `PATCH` the member with an empty body `{}`.

```bash
curl -X POST "$FB/teams/$TEAM_ID/members" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"email": "oncall@example.com"}'
```

Register the service. `name` must match the `service` option in the app's middleware.
Events from an unregistered name are dropped, and the name is listed under **Not connected
yet** on the Apps list. Only the `production` environment alerts unless you list others in
`alertEnvironments`. Set `SERVICE_ID` to the returned `id`:

```bash
curl -X POST "$FB/services" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"my-api\", \"teamId\": \"$TEAM_ID\"}"
```

Optionally add a rule. Without one, a service uses the default: open an incident after 5
errors in 5 minutes, re-send at most every 30 minutes while it keeps failing, and resolve
it after 30 minutes without an error. A rule changes those numbers. This one alerts on the
first error:

```bash
curl -X POST "$FB/services/$SERVICE_ID/rules" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"count": 1}'
```

The other rule fields are `windowMin`, `cooldownMin`, `resolveAfterMin`, `hourlyCap`,
`enabled` and `routePattern` (a path starting with `/`, optionally ending in `*`; `null`
means every route). Each service can have one rule per `routePattern`.

For an app outside Cloudflare, `POST` `{"environment": "production"}` to
`$FB/services/$SERVICE_ID/integrations`, then `POST` `{"publicKey": "<PEM text>"}` to
`$FB/services/$SERVICE_ID/integrations/<integration id>/keys`.

### 9. Report errors from a Worker

The setup page from step 8 lists the steps with your app's name filled in; they are also in
[`middleware/README.md`](./middleware/README.md). Deploy Flarebell first, as above. If you
add the `FLAREBELL` service binding to an app before the `flarebell` Worker exists, that
app's deploy fails.

### 10. Check that it works

1. On the app's setup page, press **Send a test email**. Everyone confirmed on the team
   gets one from `alerts@flarebell.example.com`, and the page lists each address as Sent or
   Failed. This checks the email, not the app. No email? Check Junk and, on Microsoft 365,
   quarantine (step 8).
2. Make an app route return a 500 and deploy the app with the middleware. Its environment
   must be `production` (the default) or one listed in the service's `alertEnvironments`.
3. Within a minute or two the app's **Last heard from** time appears on the setup page and
   the Apps list. An app outside Cloudflare shows it once it asks for a token.
4. With the default rule, alerts need the same error 5 times in 5 minutes, so call the route
   5 times, or choose **On the first error** in step 8. Services and rules are cached, so
   changes take a minute or two.
5. After 30 minutes without that error, a "resolved" email follows.

An app that reports under a name nobody registered shows under **Not connected yet** on the
Apps list, with **Add this app**. If **Last heard from** never appears, check that name
first, then run `pnpm exec wrangler tail --config wrangler.production.toml`.

### 11. Optional: let apps outside Cloudflare send errors

Skip this if all your apps run on Cloudflare Workers; they use the middleware and need
none of it. Apps elsewhere send errors over HTTPS with short-lived tokens, and Flarebell
signs those tokens with a key only it holds. Make the key and store it as a secret in one
step, so it is never written to disk or printed:

```bash
openssl genpkey -algorithm ed25519 | pnpm exec wrangler secret put TOKEN_SIGNING_KEY --config wrangler.production.toml
```

Run it after the first deploy (step 6). Until the secret is set, `/v1/auth/token` and
`/v1/events` answer `503`. If you replace the key later, tokens issued before are refused,
and apps simply ask for a new one.

## Send errors from an app outside Cloudflare

Needs step 11 of the Deploy guide. Each app (or each environment of an app) gets an
*integration*: a registered sender tied to one service and environment. The app keeps a
private key and proves who it is with it, and Flarebell hands back a token that lasts one
hour. Events sent with that token are always recorded under the integration's service and
environment, whatever they claim.

1. Connect the app with the form (step 8) and choose **Anywhere else**. The setup page
   shows how to make the app's key pair, adds the public key, and lists the settings to
   give the app: the Flarebell URL, the integration ID, the key ID (`kid`) and the private
   key. The private key never goes to Flarebell, a repository, a ticket or a chat. A
   service has one integration per environment. An integration holds up to two keys, so you
   can rotate without downtime: add the new key on the setup page, deploy the app with it,
   then `DELETE $FB/services/$SERVICE_ID/integrations/$INTEGRATION_ID/keys/<key id>` with
   the admin API (step 8). `SERVICE_ID` is in the setup page's address and
   `INTEGRATION_ID` is in its settings.

2. In the app, sign an assertion with the private key. It is a JWT, signed with `EdDSA`,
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

3. Swap the assertion for a token:

   ```bash
   curl -X POST https://flarebell.example.com/v1/auth/token \
     -H "Authorization: Bearer $ASSERTION"
   ```

   The reply is `201` with `{"token": "fbt_...", "expires_at": <unix seconds>, "service": ...,
   "environment": ...}`. Keep the token in memory and ask for a new one a few minutes before
   `expires_at`. Any failure to get a token is `401` with no detail (wrong key, expired or
   reused assertion, disabled integration), or `503` if Flarebell isn't set up for tokens.

4. Send events, up to 100 and 256 KB per request, as `application/json`:

   ```bash
   curl -X POST https://flarebell.example.com/v1/events \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"events": [{
       "method": "JOB",
       "route": "MyApp.Workers.SendDigest",
       "status": 500,
       "fingerprint": "send-digest-failed",
       "error": {
         "name": "RuntimeError",
         "message": "mailer refused the message",
         "stack": "    (my_app 0.1.0) lib/my_app/workers/send_digest.ex:21: MyApp.Workers.SendDigest.perform/1"
       }
     }]}'
   ```

   `method` and `status` are required. The rest is optional: `route` (a template such as
   `/orders/:id`, or any name for work that isn't a request), `path`, `error` (`name`,
   `message`, `stack`), `fingerprint`, `count`, `timestamp` (unix seconds), `version`
   (`id`, `tag`, `timestamp`) and `headers`. Without a `fingerprint`, errors are grouped by
   type, message, top stack frame and route. Flarebell removes email addresses and URL query
   strings again on its side. `service` and `environment` are ignored.

What each answer means, and what to do:

| Status | Meaning | What the app should do |
| --- | --- | --- |
| `202` | The request was read. `{"accepted": n, "dropped": m}` counts the events recorded and the ones left out (invalid, or not recordable). | Don't resend. If `dropped` is more than 0, look at your events: invalid ones are dropped without an error. |
| `400` | Not JSON, not `{"events": [...]}`, or more than 100 events. | Fix the request. Don't retry it as it is. |
| `401` | The token is expired or wrong, the integration is disabled or deleted, or its key was removed. | Ask for a new token once and resend. If that fails too, stop and tell an admin. |
| `413` | Over 256 KB. | Split the batch. |
| `415` | Not `application/json`. | Fix the header. |
| `429` | More than 1,000 events in a minute for this integration. Nothing was recorded. | Wait for the `Retry-After` header (60 seconds) and resend the same batch. |
| `503` | Nothing could be recorded, or Flarebell isn't set up for tokens. | Resend the same batch later, waiting longer after each failure. |

Disabling or deleting an integration, or removing its key, stops its tokens within about a
minute. To disable one, `PATCH $FB/services/$SERVICE_ID/integrations/$INTEGRATION_ID` with
`{"enabled": false}`.

The rate limit is the `INGEST_LIMIT` entry in `wrangler.toml` (1,000 events per 60 seconds,
counted per integration in each Cloudflare location). If your `wrangler.production.toml`
was copied before it existed, add the `[[ratelimits]]` block from `wrangler.toml`.

## Development

Needs Node 22.19+ and pnpm.

```bash
pnpm install
pnpm dev         # wrangler dev, with every Cloudflare service simulated locally
pnpm lint
pnpm type-check
pnpm test
```

## Releases

The version lives in the root `package.json`. To cut a release, run the **Prepare release**
workflow (patch, minor or major) and merge the pull request it opens. The rest is automatic:
the merge tags `vX.Y.Z`, and the tag runs the checks, builds
`flarebell-vX.Y.Z.tar.gz` with its `.sha256`, and publishes a GitHub Release. A version with
a hyphen, such as `0.2.0-rc.1`, is published as a pre-release.

Set this up once: add a GitHub App with Contents and Pull requests write access to the
repository, then save its ID as the variable `APP_ID` and its private key as the secret
`APP_PRIVATE_KEY`. Pull requests and tags made with the default token don't start other
workflows, so the bot makes them. `scripts/build-release.sh <version>` builds the same
download locally.

## Licence

[Apache-2.0](./LICENSE)
