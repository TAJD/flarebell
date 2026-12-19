---
title: Connect an app
description: Register an app with Flarebell, send its errors from a Hono Worker or over the HTTP API, and check that it works.
---

Deploy Flarebell first, as described in [Deploy](/flarebell/deploy/). If you add the
`FLAREBELL` service binding to an app before the `flarebell` Worker exists, that app's
deploy fails.

An app is anything that reports its errors to Flarebell. Connecting one has two parts:

1. Register it in Flarebell, with the dashboard form or the [admin API](#use-the-admin-api-instead-of-the-form).
2. Make the app report its errors, with the [Hono middleware](#report-errors-from-a-hono-worker) or the [HTTP API](#send-errors-over-the-http-api). The HTTP API has a ready-made [TypeScript client](#use-the-typescript-client).

Which one fits your app is on [Supported languages](/flarebell/languages/).

## Use the dashboard form

Sign in and open `https://flarebell.example.com/admin/apps/new`. Fill in:

- **App name.** It must match the name the app reports under.
- **Where it runs.** **A Cloudflare Worker in this account**, or **Anywhere else**.
- **Team.** Choose a team, or **A new team**. A new team needs a name and a first email
  address. Flarebell emails that address a confirmation link, and they don't get alerts
  until they open it and press **Confirm my address**. The link works for 7 days.
- **Environment.** Only this environment sends alerts. Errors from other environments are
  recorded but send no email.
- **When to alert.** **On the first error**, or **After 5 of the same error in 5 minutes**.
  [Alerts and rules](/flarebell/alerts/) explains both.

When you press **Connect app**, you get a setup page with the steps for your app, filled in.
Those steps are the same as the ones below.

If the confirmation email doesn't arrive, see
[Troubleshooting](/flarebell/troubleshooting/#the-confirmation-email-never-arrives).

## Report errors from a Hono Worker

The middleware reports unhandled errors and 5xx responses from a Hono app on Cloudflare
Workers. It is one file with no dependencies besides `hono` (4.8 or later). Copy it into
your project; there is no package to install.

1. Copy [`middleware/hono.ts`](https://github.com/TAJD/flarebell/blob/main/middleware/hono.ts)
   into your app, for example to `src/middleware/flarebell.ts`.

2. Add the bindings to your app's `wrangler.toml`. Flarebell must already be deployed in
   the same Cloudflare account, and your app needs a compatibility date of 2024-04-03 or
   later. `service` is the `name` in Flarebell's own `wrangler.toml`, which is `flarebell`.

   ```toml
   [[services]]
   binding = "FLAREBELL"
   service = "flarebell"
   entrypoint = "ReportEntrypoint"

   [version_metadata]
   binding = "CF_VERSION_METADATA"
   ```

3. Register it before your other middleware and routes:

   ```ts
   import { flarebell } from "./middleware/flarebell";

   app.use(flarebell({ service: "my-api" }));
   ```

   `service` must match the name of an app registered in Flarebell. Events from an
   unknown name are dropped, and the name is listed under **Not connected yet** on the
   Apps list.

4. Deploy with a tag to see a readable version in alerts:

   ```bash
   wrangler deploy --tag v1.2.3
   ```

If you deploy the same Worker to several environments, say which one it is. Only
`production` sends alerts by default, and it's also what you get without this option:

```ts
app.use(flarebell<{ Bindings: Env }>({ service: "my-api", environment: (env) => env.ENVIRONMENT }));
```

To alert for other environments, list them when you register the app (the form's
**Environment** field, or `alertEnvironments` in the admin API).

### What the middleware does

- **Reports** any response with status 500 or above, with the error if one was thrown.
  Errors your app turns into a 4xx are not reported.
- **Never gets in the way.** Reports are sent after the response, in `waitUntil`. If
  Flarebell is down or the binding is missing, nothing happens.
- **Scrubs** email addresses and URL query strings before anything leaves your app, and
  never sends headers or bodies. Flarebell scrubs again when it receives the event.
- **Limits traffic** to one report per distinct error every 10 seconds per isolate. Repeats
  are counted and sent as one report when the 10 seconds are up.

It can't report a Worker that is killed for exceeding its CPU or memory limit.

## Send errors over the HTTP API

Use this for an app that doesn't run on Cloudflare Workers with Hono. It needs
[step 8 of Deploy](/flarebell/deploy/#8-optional-let-apps-outside-cloudflare-send-errors).
A TypeScript or JavaScript server copies a [ready-made client](#use-the-typescript-client).
For any other language, [your app does the signing and the requests itself](#use-another-language).

Each app (or each environment of an app) gets an *integration*: a registered sender tied to
one service and environment. The app keeps a private key and proves who it is with it, and
Flarebell hands back a token that lasts one hour. Events sent with that token are always
recorded under the integration's service and environment, whatever they claim.

### Connect the app

Connect the app with the form and choose **Anywhere else**. The setup page shows how to
make the app's key pair, adds the public key, and lists the settings to give the app: the
Flarebell URL, the integration ID, the key ID (`kid`) and the private key. The private key
never goes to Flarebell, a repository, a ticket or a chat. A service has one integration
per environment.

### Use the TypeScript client

`middleware/client.ts` reports errors from any TypeScript or JavaScript server: Node, Bun,
Deno, serverless functions, and Workers that don't use Hono. It is one file with no
dependencies. It uses only `fetch`, Web Crypto and standard globals, and has no `node:`
imports. It has been run on Node 22 and on Cloudflare Workers. Bun and Deno provide the same
standard APIs, but it hasn't been tried there yet.

1. Copy [`middleware/client.ts`](https://github.com/TAJD/flarebell/blob/main/middleware/client.ts)
   into your app, for example to `src/flarebell.ts`. There is no package to install.

2. Give the app the four settings from its setup page, in its environment or secret store:
   `FLAREBELL_URL`, `FLAREBELL_INTEGRATION_ID`, `FLAREBELL_KEY_ID` and
   `FLAREBELL_PRIVATE_KEY`. The private key is the text of `client-private.pem`. If your host
   stores the line breaks as `\n` typed out in two characters, that works too.

3. Create the client once, when the app starts:

   ```ts
   import { createFlarebell } from "./flarebell";

   export const flarebell = createFlarebell({
     url: process.env.FLAREBELL_URL,
     integrationId: process.env.FLAREBELL_INTEGRATION_ID,
     keyId: process.env.FLAREBELL_KEY_ID,
     privateKey: process.env.FLAREBELL_PRIVATE_KEY,
   });
   ```

   If a setting is missing, for example in development, the client reports nothing and logs
   one warning that names the missing settings. It never logs their values. To show a
   readable version in alerts, add `version: { id: "a1b2c3", tag: "v1.2.3" }`.

4. Report an error where you catch it:

   ```ts
   flarebell.report(error, { method: "GET", route: "/orders/:id", path: "/orders/42" });
   ```

   The second argument says what the error was part of:

   | Field | Meaning |
   | --- | --- |
   | `method` | Required. The HTTP method, or a word such as `JOB` for work that isn't a request. |
   | `route` | A template such as `/orders/:id`, or any name for work that isn't a request. |
   | `path` | The path that was requested. Query strings are removed. |
   | `status` | The response status. The default is 500. |
   | `fingerprint` | A name you choose, to group errors your own way. |

   `report` returns nothing, never throws and never waits, whatever you give it. To report a
   5xx response that came without an error, pass `undefined` as the first argument.

5. Wait for the client to finish sending before the process or function can stop:

   ```ts
   await flarebell.flush();
   ```

   `flush` waits until everything the client holds is sent or given up on. It never throws,
   and it waits at most 15 seconds. If Flarebell is busy or down, what is left stays queued
   and goes out later.

#### A Node or Express-style server

Report in the error handler, and flush when the server shuts down:

```ts
import express from "express";
import { flarebell } from "./flarebell";

const app = express();

// your routes go here

app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  flarebell.report(error, { method: req.method, route: req.route?.path, path: req.path });
  next(error);
});

const server = app.listen(3000);

process.on("SIGTERM", async () => {
  server.close();
  await flarebell.flush();
  process.exit(0);
});
```

#### A serverless function

Await `flush` before the function returns. Many platforms freeze a function as soon as it
returns, and an event that isn't sent yet waits for the next call. If your platform has a
`waitUntil`, pass `flarebell.flush()` to it instead.

```ts
import { flarebell } from "./flarebell";

export async function handler(request: Request): Promise<Response> {
  try {
    return await handle(request);
  } catch (error) {
    flarebell.report(error, { method: request.method, path: new URL(request.url).pathname });
    return new Response("Internal Server Error", { status: 500 });
  } finally {
    await flarebell.flush();
  }
}
```

#### A Worker without Hono

A Worker's timers and network calls belong to the request that started them. Pass
`flarebell.flush()` to `ctx.waitUntil` in every request that might report, or the Worker can
stop before the event is sent. The client starts no timers or requests when you create it, so
create it once and reuse it. It keeps its token in memory and shares it between requests.

Store the settings as secrets, for example with `wrangler secret put FLAREBELL_PRIVATE_KEY`.
A Worker that uses Hono, in the same Cloudflare account as Flarebell, should use the
[middleware](#report-errors-from-a-hono-worker) instead. It needs no keys.

```ts
import { createFlarebell, type Flarebell } from "./flarebell";

interface Env {
  FLAREBELL_URL: string;
  FLAREBELL_INTEGRATION_ID: string;
  FLAREBELL_KEY_ID: string;
  FLAREBELL_PRIVATE_KEY: string;
}

let flarebell: Flarebell | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    flarebell ??= createFlarebell({
      url: env.FLAREBELL_URL,
      integrationId: env.FLAREBELL_INTEGRATION_ID,
      keyId: env.FLAREBELL_KEY_ID,
      privateKey: env.FLAREBELL_PRIVATE_KEY,
    });
    try {
      return await handle(request, env);
    } catch (error) {
      flarebell.report(error, { method: request.method, path: new URL(request.url).pathname });
      return new Response("Internal Server Error", { status: 500 });
    } finally {
      ctx.waitUntil(flarebell.flush());
    }
  },
};
```

#### What the client does

- **Groups repeats.** The first of an error goes out at once. Repeats within 10 seconds are
  counted and sent as one event. Errors are grouped by type, message (with numbers and IDs
  removed), top stack frame and route, as the middleware does. A `fingerprint` replaces all
  of that.
- **Scrubs** email addresses and URL query strings before anything leaves your app, and
  never sends headers, bodies or environment variables. Flarebell scrubs again when it
  receives the event. It cuts a message at 2,048 characters and a stack at 4,096.
- **Sends in batches** of up to 100 events and 256 KB, counted in bytes, one request at a
  time. Each request gives up after 5 seconds.
- **Signs in for you.** It keeps the token in memory, renews it 5 minutes before it ends,
  and shares one sign-in between sends that happen at the same time.
- **Follows the answers** in [Limits and answers](#limits-and-answers). It waits for
  `Retry-After` on a 429 (at most 5 minutes). After a 503, a network failure or a timeout,
  it waits 2 seconds, then twice as long each time, up to 5 minutes. It drops a batch that
  Flarebell refuses with a 400, 413 or 415. After a 401 it signs in once more and resends.
  If that fails too, it drops what it holds and stops for 5 minutes, then tries again with
  the next error.
- **Limits its memory.** It holds at most 200 events waiting to be sent and keeps track of at
  most 300 different errors. When it is full, it drops new ones.
- **Stays quiet.** It logs at most one line per kind of problem every 5 minutes, and never a
  key, a token or the text of an error. Its timers don't keep a Node process alive.

### Use another language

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
   type, message, route and, when the stack has `at` lines, its top frame. Flarebell removes
   email addresses and URL query strings again on its side. `service` and `environment` are
   ignored. How much of the stack is kept, and which stacks are shown in emails, is on
   [Supported languages](/flarebell/languages/#stack-traces).

### Limits and answers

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

### Rotate a key or stop an integration

An integration holds up to two keys, so you can rotate without downtime: add the new key on
the setup page, deploy the app with it, then remove the old one with the
[admin API](#use-the-admin-api-instead-of-the-form):

```bash
curl -X DELETE "$FB/services/$SERVICE_ID/integrations/$INTEGRATION_ID/keys/<key id>" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
```

`SERVICE_ID` is in the setup page's address and `INTEGRATION_ID` is in its settings.

Disabling or deleting an integration, or removing its key, stops its tokens within about a
minute. To disable one, `PATCH $FB/services/$SERVICE_ID/integrations/$INTEGRATION_ID` with
`{"enabled": false}`.

## Use the admin API instead of the form

The commands below call the admin API with the service token from
[step 5 of Deploy](/flarebell/deploy/#5-protect-the-admin-api-with-access). Set these first.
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

Optionally add a rule. Without one, a service uses the default rule described in
[Alerts and rules](/flarebell/alerts/#rules). This one alerts on the first error:

```bash
curl -X POST "$FB/services/$SERVICE_ID/rules" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"count": 1}'
```

The rule fields are listed in [Alerts and rules](/flarebell/alerts/#rule-settings).

For an app outside Cloudflare, `POST` `{"environment": "production"}` to
`$FB/services/$SERVICE_ID/integrations`, then `POST` `{"publicKey": "<PEM text>"}` to
`$FB/services/$SERVICE_ID/integrations/<integration id>/keys`.

## Check that it works

1. On the app's setup page, press **Send a test email**. Everyone confirmed on the team
   gets one from `alerts@flarebell.example.com`, and the page lists each address as Sent or
   Failed. This checks the email, not the app. You can send one test a minute. No email?
   See [Troubleshooting](/flarebell/troubleshooting/).
2. Make an app route return a 500 and deploy the app with the middleware or the client. Its environment
   must be `production` (the default) or one listed in the service's `alertEnvironments`.
3. Within a minute or two the app's **Last heard from** time appears on the setup page and
   the Apps list. A Worker shows it once it reports an error. An app outside Cloudflare
   shows it once it asks for a token.
4. With the default rule, alerts need the same error 5 times in 5 minutes, so call the route
   5 times, or choose **On the first error** in the form. Services and rules are cached, so
   changes take a minute or two.
5. After 30 minutes without that error, a "resolved" email follows.

An app that reports under a name nobody registered shows under **Not connected yet** on the
Apps list, with **Add this app**. If **Last heard from** never appears, check that name
first, then run `pnpm exec wrangler tail --config wrangler.production.toml`.
