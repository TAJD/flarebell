---
title: Deploy
description: Put Flarebell on your own Cloudflare account with one script or step by step, and how to upgrade or go back.
---

This puts Flarebell on your own Cloudflare account, at `https://flarebell.example.com` (use
your own hostname). A coding agent can do it for you, you can run the deploy script yourself, or
you can do each step by hand.

When it works, go to [Connect an app](/flarebell/connect/).

## Deploy with an agent

Paste this into your coding agent:

```text wrap
Deploy Flarebell to my Cloudflare account. Clone https://github.com/TAJD/flarebell-deploy-example and follow its AGENTS.md. Before you change anything in my account outside its setup script, tell me what and wait for my yes.
```

You need a domain on Cloudflare. The agent asks you for a hostname and an email address, and
runs the script below. Two things always need a person:

- Signing in to Cloudflare and GitHub.
- Opening the verification email that Cloudflare sends to each address that will get alerts.

The agent can also create the Access application, turn on email sending and add the addresses,
if it has a Cloudflare connection (such as Cloudflare's MCP server) that may change those
settings. A `wrangler login` alone can't create the Access application. Without that access, the
agent tells you what to do in the dashboard.

## Deploy with the script

The [flarebell-deploy-example](https://github.com/TAJD/flarebell-deploy-example) repository
holds one script. It downloads a numbered release, creates the Cloudflare resources, applies
the database migrations and deploys. It creates only what is missing, so you can run it again.

What you'll do:

1. Check you have a domain on Cloudflare using Cloudflare DNS, R2 turned on, Node 22 or
   later, the [GitHub CLI](https://cli.github.com/) signed in, and a Cloudflare login
   (`npx wrangler login`).
2. In the Cloudflare dashboard, do the three things the script doesn't: create the Access
   application for `/admin` ([step 5](#5-protect-the-admin-api-with-access)), verify the
   addresses that will get alerts, and turn on email sending for your domain
   ([step 4](#4-set-up-email)).
3. Copy `settings.example.json` to `settings.json` and fill in your hostname, the sender
   address, your own address, and the Access team domain and AUD tag.
4. Run the script.
5. Its last section checks the email setup and your Access settings, and says what is
   missing. Fix it and run the script again.
6. [Put the rest behind Access](#10-put-the-rest-behind-access), so that nothing is open to the
   internet.

```bash
git clone https://github.com/TAJD/flarebell-deploy-example
cd flarebell-deploy-example
cp settings.example.json settings.json
npm install
npm run setup
```

The repository's README explains each setting, and how to upgrade and remove Flarebell.

## Deploy by hand

The rest of this page does by hand what the script does, one step at a time. Follow it top
to bottom. Run every `pnpm exec wrangler` command from `apps/core`.

## Get the code

You can clone the repository, or deploy a ready-built download.

- **Clone.** Clone [the repository](https://github.com/TAJD/flarebell) and follow the steps
  below as written.
- **Download.** Each [release](https://github.com/TAJD/flarebell/releases) has a ready-built
  `flarebell-vX.Y.Z.tar.gz` and a `.sha256` file to check it with. Unpack it and use the
  folder in place of `apps/core`. Use `npx wrangler@4` in place of `pnpm exec wrangler`, and
  skip `pnpm install`. You need Node and a Cloudflare account, but not the source code or a
  build. Follow the rest of this page, except that you skip step 2 and the settings in
  step 6: [Deploy from the download](#deploy-from-the-download) replaces them.

## 1. What you need

- A domain (zone) on Cloudflare, using Cloudflare DNS. Flarebell gets its own hostname in
  it, such as `flarebell.example.com`. It must be a custom domain: email can't be sent from
  `workers.dev`.
- Node 22.19 or later and pnpm.
- R2 turned on for the account (dashboard: **Storage & databases** > **R2**; it asks you
  to subscribe, and the free monthly allowance is included).
- Cloudflare Email Service (set up in [step 4](#4-set-up-email)) and a Zero Trust
  organization ([step 5](#5-protect-the-admin-api-with-access)).
- The Workers Free plan is enough. On it, email only reaches addresses you have verified
  in the account ([step 4](#4-set-up-email)).

```bash
pnpm install
cd apps/core
pnpm exec wrangler login
```

## 2. Make your config file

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

## 3. Create the resources

Create everything by hand, so that each ID exists before you need it. (Wrangler can also
create KV, R2, D1 and queues on deploy, but the database has to exist before the
migrations in [step 6](#6-settings-migrations-and-deploy) and the bucket before the expiry
rule in [step 7](#7-expire-stored-samples-after-30-days).)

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

Leave the R2 bucket, queue, `[triggers]` and Durable Object sections as they are. The
schedule in `[triggers]` sends alert emails that failed earlier, and uses one of the 5
scheduled triggers Workers Free allows an account. The two `-dlq` queues
hold messages that failed every retry; Cloudflare would create them on deploy, but
creating them now does no harm.

## 4. Set up email

1. In the dashboard, go to **Compute** > **Email Service** > **Email Sending** and select
   **Onboard Domain**. Choose the host Flarebell runs on (`flarebell.example.com`).
   Alerts are sent from `alerts@` plus that host, so that is the domain that must be
   onboarded. Cloudflare adds the DNS records for you: MX and SPF on `cf-bounce.<domain>`,
   DKIM on `cf-bounce._domainkey.<domain>`, and a DMARC record
   (`v=DMARC1; p=reject;`) if the domain has none. Check them under **Email Sending** >
   **Settings**; they can take 5 to 15 minutes to appear. If other services send mail from
   the same domain, loosen the DMARC policy to `p=none` first.
2. To send from another address, onboard that address's domain and set `EMAIL_FROM`
   ([step 6](#6-settings-migrations-and-deploy)).
3. On the Workers Free plan, Cloudflare only delivers to verified destination addresses.
   Under **Email Service** > **Email Routing** > **Destination Addresses**, add each
   address that will get alerts, and your `OPERATOR_EMAIL`. Each owner must open the
   verification email and select **Verify email address**. Do this before you add team
   members. A recipient that isn't verified makes the send fail with
   `E_RECIPIENT_PLAN_RESTRICTED`. The Workers Paid plan removes the limit.

## 5. Protect the admin API with Access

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
   with the path `admin`, which also covers everything under it. The other addresses
   come later, in [step 10](#10-put-the-rest-behind-access).
4. Add two policies to the application:
   - Action **Allow**, Include the rule group `flarebell-admins`.
   - Action **Service Auth**, Include the service token (only if you made one).
5. Save. Then reopen the application (**Edit**) and copy the **Application Audience (AUD)
   Tag** from **Additional settings**. That is `ACCESS_AUD`.
6. Your team domain is `<team-name>.cloudflareaccess.com`; the team name is under
   **Zero Trust** > **Settings**. That is `ACCESS_TEAM_DOMAIN`, without `https://`.

To let in a group from Microsoft Entra ID instead of listing addresses, see
[Give your team access](/flarebell/team-access/).

To let a tool or a coding agent use the API under `/api` through Access too, give it an
application and a service token of its own:
[Put the API behind Access](/flarebell/agents/#put-the-api-behind-access). Never give it the
token above.

## 6. Settings, migrations and deploy

Fill in the `[vars]` section of `wrangler.production.toml`:

| Setting | Value |
| --- | --- |
| `PUBLIC_URL` | `https://flarebell.example.com`. Used in confirmation links and to choose the sender. |
| `OPERATOR_EMAIL` | Your address, such as `you@example.com`. Receives mail when Flarebell itself fails, and when an alert reaches nobody. It must be a verified destination address ([step 4](#4-set-up-email)). |
| `ACCESS_TEAM_DOMAIN` | `<team-name>.cloudflareaccess.com`. Host only, no `https://`. |
| `ACCESS_AUD` | The AUD tag from [step 5](#5-protect-the-admin-api-with-access). |
| `EMAIL_FROM` | Optional. Leave it `""` to send from `alerts@flarebell.example.com` (the host of `PUBLIC_URL`). |
| `ENVIRONMENT` | A label for this deployment. Set it to `production`. The Worker does not read it yet. |
| `INCIDENT_RETENTION_DAYS`, `AUDIT_RETENTION_DAYS` | Optional. [How long alerts and the audit log are kept](/flarebell/alerts/#how-long-alerts-are-kept). Older records are permanently deleted. |

Then apply the database migrations and deploy, in this order:

```bash
pnpm exec wrangler d1 migrations apply flarebell --remote --config wrangler.production.toml
pnpm exec wrangler deploy --config wrangler.production.toml
```

Check it:

```bash
curl https://flarebell.example.com/health
```

You should get `{"ok":true,"version":"x.y.z"}`. Opening
`https://flarebell.example.com/admin/teams` in a browser should send you to the Access login.
After you sign in, open `https://flarebell.example.com/admin/alerts` to see every alert.
What you can do there is in [Review alerts](/flarebell/alerts/).

## 7. Expire stored samples after 30 days

Flarebell keeps a sample of some events in the `flarebell-samples` bucket. Add a rule that
deletes them after 30 days:

```bash
pnpm exec wrangler r2 bucket lifecycle add flarebell-samples expire-samples --expire-days 30
```

`pnpm exec wrangler r2 bucket lifecycle list flarebell-samples` shows the rule.

The rule doesn't delete the sample of an alert that is still open, because Flarebell saves that
sample again every 7 days, which starts the 30 days again. See
[How long error details are kept](/flarebell/alerts/#how-long-error-details-are-kept).

## 8. Optional: let apps outside Cloudflare send errors

Skip this if all your apps are Cloudflare Workers that use Hono; they use the middleware and
need none of it. Any other app sends errors over HTTPS with short-lived tokens, and Flarebell
signs those tokens with a key only it holds. Make the key and store it as a secret in one
step, so it is never written to disk or printed:

```bash
openssl genpkey -algorithm ed25519 | pnpm exec wrangler secret put TOKEN_SIGNING_KEY --config wrangler.production.toml
```

Run it after the first deploy ([step 6](#6-settings-migrations-and-deploy)). Until the
secret is set, `/v1/auth/token` and `/v1/events` answer `503`. If you replace the key
later, tokens issued before are refused, and apps simply ask for a new one.

Then see [Send errors over the HTTP API](/flarebell/connect/#send-errors-over-the-http-api).

If an app's reports get `403`, Cloudflare's bot protection is probably challenging them. See
[Troubleshooting](/flarebell/troubleshooting/#an-app-outside-cloudflare-gets-403).

## 9. Optional: send alerts to Projektor

An alert can be filed as a ticket in Projektor, with a button on the alert's page, for a
coding agent to pick up. It needs `PROJEKTOR_MCP_URL` and the secret `PROJEKTOR_TOKEN`. See
[Send alerts to an agent](/flarebell/send-to-agent/) to set it up.

## 10. Put the rest behind Access

So far Access guards only `/admin`. Anyone can still reach `/health`, the page that confirms an
address (`/verify`), and `/v1` and `/api`, although those need a valid link or key. This step puts
the whole Worker behind Access, so that a request without a sign-in or a service token never
reaches Flarebell. Do it on a Flarebell you already run, too. It needs no deploy.

Keep the `/admin` application from [step 5](#5-protect-the-admin-api-with-access) as it is. Access
uses the most specific rule for each address, so that application still decides who gets into
`/admin`, and `ACCESS_AUD` stays the same.

**Do these in order, or errors stop arriving:**

1. **Apps outside Cloudflare send a service token.** Skip this if you have none. Apps that use the
   `FLAREBELL` service binding aren't affected by Access.
   1. In **Zero Trust** > **Access controls** > **Service credentials** > **Service Tokens**,
      create a token for reporting errors. Don't reuse the one that opens `/admin`.
   2. Give it to each app, as described for [TypeScript](/flarebell/send-typescript/#behind-cloudflare-access)
      or [another language](/flarebell/send-other/#behind-cloudflare-access), and deploy the app.
      Until `/v1` is closed, the token changes nothing.
2. **Give `/v1` its own rule.** In **Access controls** > **Applications**, create a self-hosted
   application for `flarebell.example.com` with the path `v1`. Add one policy: action **Service
   Auth**, Include **Service Token**, and name the token. Leave **401 Response for Service Auth
   policies** off: the TypeScript client keeps its errors after Access's usual `403`, but
   drops them after a `401`.
3. **Check that errors still arrive.** Make each app report one, and look for it on the alerts
   page.
4. **Give `/api` its own rule**, if a tool or an agent uses it:
   [Put the API behind Access](/flarebell/agents/#put-the-api-behind-access).
5. **Protect the Worker.** In **Workers & Pages**, open the `flarebell` Worker and its **Access**
   tab, and select **Protect this Worker behind Access** and **All traffic**
   ([Cloudflare's guide](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)).
   Allow your admins **and everyone who gets alerts**: the page that confirms an address now needs
   a sign-in, so someone who can't sign in can't confirm. They don't need to be let into `/admin`
   for that.

Then check it from a terminal:

```bash
curl -sI https://flarebell.example.com/health
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://flarebell.example.com/v1/events
```

The first answers `302`, with a `location` on your `cloudflareaccess.com` team domain. The second
answers `403`. If you skipped the `/v1` rule, it answers `302` too.

An uptime check on `/health` needs a service token as well, let in by a **Service Auth** policy on
the Worker's application.

**The service token expires**, after a year unless you choose otherwise. From then on, Access
refuses every error the app sends, and Flarebell can't warn you, because nothing reaches it. Put the
date in a calendar and [renew the token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#renew-service-tokens)
before then, which changes neither its ID nor its secret. Or choose a duration that doesn't expire.

**Check your other Access applications.** A policy that includes **Any Access Service Token** lets
this token in too, whatever the application. Name the tokens in each policy instead.

## Deploy from the download

The download carries its own settings, so you keep only your own values, in a small file
outside the download folder. Once you have done steps 1, 3, 4 and 5, write
`flarebell-values.json` with every key below. The values here are made up:

```json
{
  "accountId": "0123456789abcdef0123456789abcdef",
  "hostname": "flarebell.example.com",
  "databaseId": "00000000-0000-0000-0000-000000000000",
  "kvId": "0123456789abcdef0123456789abcdef",
  "emailFrom": "",
  "operatorEmail": "you@example.com",
  "accessTeamDomain": "your-team.cloudflareaccess.com",
  "accessAud": "the-aud-tag-from-step-5"
}
```

All keys are required and must be strings. Only `emailFrom` and `operatorEmail` may be
empty. `emailFrom` is explained under [step 6](#6-settings-migrations-and-deploy), and
`operatorEmail` should be a verified address. `databaseId` and `kvId` are the IDs printed in
[step 3](#3-create-the-resources).

Two optional keys, `incidentRetentionDays` and `auditRetentionDays`, set
[how long records are kept](/flarebell/alerts/#how-long-alerts-are-kept), as strings such as
`"730"`.

Another optional key is `name`, for a second copy of Flarebell, such as a test or staging
install, in an account that already runs one. It defaults to `flarebell`. Use 1 to 40
lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen.
With any other name, `configure.mjs` uses it for the Worker and the D1 database, and as a
prefix for the rest: `<name>-samples` for the R2 bucket, and `<name>-error-events`,
`<name>-notifications` and their `-dlq` queues. Those resources must exist before you deploy,
created by hand as in [step 3](#3-create-the-resources) or by a setup script. Use the same
name in the `d1 migrations apply` command below.

From the unpacked folder, make the config, apply the migrations and deploy:

```bash
node configure.mjs ../flarebell-values.json
npx wrangler@4 d1 migrations apply flarebell --remote --config wrangler.json
npx wrangler@4 deploy --config wrangler.json
```

`configure.mjs` names every problem with the values file and writes nothing until they are
fixed. Then continue with the check in step 6.

Optionally, also check that the live schedule and queue settings match what you just
deployed. Without the schedule, missed alerts are never sent, and a deploy does not warn you:

```bash
node check-live.mjs
```

It makes two read-only requests to the Cloudflare API, prints one line for each difference
and exits non-zero if there is any. It needs an API token in `CLOUDFLARE_API_TOKEN`. If you
signed in with `wrangler login` you have no such token, so skip this step; it is mainly for
automated deploys. Create a token with the account permission **Workers Scripts Read**,
which both endpoints accept ([Get Cron Triggers](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/schedules/methods/get/)
and [List Queues](https://developers.cloudflare.com/api/resources/queues/methods/list/) in
Cloudflare's API reference).

## Upgrade or go back

If you deployed with the script, change the tag in its `flarebell.version` file and run
`npm run setup` again. It applies the migrations before it deploys.

Otherwise, to upgrade, get the version you want, then apply the migrations and deploy again, in the
same order as [step 6](#6-settings-migrations-and-deploy):

1. Get the version. From a clone, check out the release tag or pull `main`, then run
   `pnpm install`. From a download, unpack the new one, run
   `node configure.mjs ../flarebell-values.json` in its folder, and use `--config wrangler.json`
   in the commands below. If you still use a `wrangler.production.toml`, copy it into the new
   folder instead.
2. Apply the migrations, then deploy:

   ```bash
   pnpm exec wrangler d1 migrations apply flarebell --remote --config wrangler.production.toml
   pnpm exec wrangler deploy --config wrangler.production.toml
   ```

   With a download, use `npx wrangler@4` in place of `pnpm exec wrangler`.
3. With a download, you can then run `node check-live.mjs` to confirm the live schedule and
   queue settings match. It is optional and needs `CLOUDFLARE_API_TOKEN`; see
   [Deploy from the download](#deploy-from-the-download).

To go back to an earlier version, deploy its code or its download. Migrations are not
undone when you go back.

When you upgrade to a version after v0.3.0, old records start to be deleted: by default,
alerts that are over and were last seen and resolved more than 180 days ago, and audit log
entries over 365 days old. An alert resolved before this upgrade goes by when it was last
seen. To keep them for longer, set
[the retention settings](/flarebell/alerts/#how-long-alerts-are-kept) **before** you deploy.
In your `wrangler.production.toml`, add them under `[vars]`. In a values file, add
`incidentRetentionDays` and `auditRetentionDays`.

When you upgrade to v0.2.0, copy these from `wrangler.toml` into your
`wrangler.production.toml`: the `[triggers]` block, `max_retries = 30` on both
`[[queues.consumers]]`, and `max_batch_size = 1` on the `notifications` consumer, which keeps
a burst of alerts within the Workers Free database limit. Without the schedule, missed alerts
are never sent, and later emails about the same alert, including "resolved", are held back
for up to 7 days.

```toml
[triggers]
crons = ["*/5 * * * *"]
```

If your `wrangler.production.toml` was copied before a `[[ratelimits]]` block existed in
`wrangler.toml`, add that block. `INGEST_LIMIT` sets the
[limit on events from apps outside Cloudflare](/flarebell/send-other/#limits-and-answers), and
`API_LIMIT` the limit on each API key's requests, which has no limit without it.

## Run a public demo

The download can also deploy a demo: the alert pages with made-up alerts, open to everyone and
read-only. It sends no email, takes no errors and has no other pages.

**Never point it at a real Flarebell's database.** Its setting, `PUBLIC_READ_ONLY`, removes the
sign-in, so anyone could read your alerts.

**Use a separate Cloudflare account.** On the Workers Free plan, everything in an account shares
its [daily limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits),
so a busy demo could stop a real Flarebell in the same account.

1. In that account, turn on R2, then create the database and the bucket:

   ```bash
   npx wrangler@4 d1 create flarebell-demo
   npx wrangler@4 r2 bucket create flarebell-demo-samples
   ```

2. Write `demo-values.json` outside the download folder. `hostname` is `flarebell-demo.` followed
   by the account's `workers.dev` subdomain:

   ```json
   {
     "accountId": "0123456789abcdef0123456789abcdef",
     "hostname": "flarebell-demo.your-subdomain.workers.dev",
     "databaseId": "00000000-0000-0000-0000-000000000000"
   }
   ```

3. From the unpacked folder, deploy it and add the alerts:

   ```bash
   node demo.mjs ../demo-values.json
   npx wrangler@4 d1 migrations apply flarebell-demo --remote --config wrangler.json
   npx wrangler@4 deploy --config wrangler.json
   npx wrangler@4 r2 bulk put flarebell-demo-samples --remote --config wrangler.json --filename demo/objects.json
   npx wrangler@4 d1 execute flarebell-demo --remote --config wrangler.json --file demo/alerts.sql
   ```

The alerts' times are set when `demo.mjs` runs, so after half an hour nothing is "failing now".
To keep it looking alive, run `demo.mjs` and the last two commands on a schedule. They replace the
demo's own alerts and nothing else. To upgrade, run all five commands from the new download.
