# Flarebell

Open-source error alerting that runs serverless on Cloudflare. Your app reports an error or
a 5xx response; Flarebell groups it by fingerprint and emails the owning team once per
incident, instead of once per error.

It runs in your own Cloudflare account and is built to fit the Workers Free plan.

**Status:** the MVP is built and tested but has not been deployed live yet. The deploy guide
below is written from the code and the Cloudflare docs and has not been run end to end.

## How it works

```
your Worker ─ middleware ─▶ report() ─▶ Queue ─▶ Incident (Durable Object) ─▶ Queue ─▶ email
```

## Deploy

This puts Flarebell on your own Cloudflare account, at `https://flarebell.example.com`
(use your own hostname). Follow it top to bottom. Run every `pnpm exec wrangler` command
from `apps/core`.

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

You should get `{"ok":true}`. Opening `https://flarebell.example.com/admin/teams` in a
browser should send you to the Access login.

### 7. Expire stored samples after 30 days

Flarebell keeps a sample of some events in the `flarebell-samples` bucket. Add a rule that
deletes them after 30 days:

```bash
pnpm exec wrangler r2 bucket lifecycle add flarebell-samples expire-samples --expire-days 30
```

`pnpm exec wrangler r2 bucket lifecycle list flarebell-samples` shows the rule.

### 8. Create a team, a member and a service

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

Add a member. Flarebell emails them a confirmation link. They don't get alerts until they
open it and press **Confirm my address** on the page; opening the link alone does nothing.
The link works for 7 days. The response has a `confirmation` field: if it says
`"sent": false`, read its `error` (usually the address is not a verified destination, step
4). To send a new link, `PATCH` the member with an empty body `{}`.

```bash
curl -X POST "$FB/teams/$TEAM_ID/members" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"email": "oncall@example.com"}'
```

Register the service. `name` must match the `service` option in the app's middleware.
Events from an unregistered name are dropped. Only the `production` environment alerts
unless you list others in `alertEnvironments`. Set `SERVICE_ID` to the returned `id`:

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

### 9. Connect an app

Follow [`middleware/README.md`](./middleware/README.md). Deploy Flarebell first, as above.
If you add the `FLAREBELL` service binding to an app before the `flarebell` Worker
exists, that app's deploy fails.

### 10. Check that it works

1. Make an app route that returns a 500, for example by throwing an error, and deploy the
   app with the middleware. Its environment must be `production` (the default) or one
   listed in the service's `alertEnvironments`.
2. With the default rule, one error does nothing. Flarebell alerts when the same error
   (same error type and message, on the same route) happens 5 times within 5 minutes. Call
   the route 5 times in a row.
3. To test with a single error, add the `count: 1` rule from step 8 first, then wait a
   minute or two. Services and rules are cached, so changes are not instant.
4. Within a minute you should get an email from `alerts@flarebell.example.com` at every
   confirmed member of the team. If you registered the service just before the test, its
   first errors may still be dropped; wait a minute or two and try again.
5. After 30 minutes without that error, a "resolved" email follows.

No email? Run `pnpm exec wrangler tail --config wrangler.production.toml` and call the
route again. Check, in order, that the service name matches, a member is confirmed, the
recipient is a verified destination address, and the sending domain's DNS records show as
active.

## Development

Needs Node 22.19+ and pnpm.

```bash
pnpm install
pnpm dev         # wrangler dev, with every Cloudflare service simulated locally
pnpm lint
pnpm type-check
pnpm test
```

## Licence

[Apache-2.0](./LICENSE)
