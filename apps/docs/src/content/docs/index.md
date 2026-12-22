---
title: Error alerts you host yourself, on your own Cloudflare account
description: Flarebell is open-source error alerting that you run on your own Cloudflare account. It fits the Workers Free plan, and your data stays in your account.
---

- **Open source**, under [Apache-2.0](https://github.com/TAJD/flarebell/blob/main/LICENSE).
- **Built to fit the Workers Free plan.**
- **Your data stays in your account.** There is no Flarebell service to sign up to.

Flarebell is error alerting that runs serverless on Cloudflare. Your app reports an error or a
5xx response. Flarebell groups it by fingerprint and emails the owning team once per incident,
instead of once per error.

[Why Flarebell](/flarebell/why/) says what you get, what you give up and when to use something
else.

**Status:** it is deployed and in use, but early. Expect rough edges and changes.

## Get to your first alert

1. Deploy Flarebell to your Cloudflare account. The short way is the
   [one-script deploy](https://github.com/TAJD/flarebell-deploy-example), which a coding agent
   can run for you. Expect about an hour, including Cloudflare's Access setup and email verification.
   [Deploy](/flarebell/deploy/) covers it, and the steps by hand.
2. [Connect an app](/flarebell/connect/) and check that it works.
3. Read [Alert settings](/flarebell/alert-settings/) to set when it emails you.

[Supported languages](/flarebell/languages/) says what can report errors.
[Troubleshooting](/flarebell/troubleshooting/) covers emails that don't arrive.

## What an alert email looks like

Each alert is an email with a yellow header, the problem as its heading, the error message,
the counts, a **See the alert** button and the top of the stack:

![A new alert email from Flarebell for my-api. A yellow header holds the alert's title in red. Below it are the error message, how many errors and since when, when and on which version the error was first seen, a red See the alert button, and the top of the stack trace.](/flarebell/alert-email.png)

The plain-text version reads like this:

```text
Subject: my-api: TypeError in GET /orders/:id

TypeError in GET /orders/:id
New in my-api

Cannot read properties of undefined (reading 'total')

5 errors since 09:41 UTC on 15 Jan 2026.
First seen 09:41 UTC on 15 Jan 2026 on version v1.2.3 (0f4c9a1e-3b7d-4c52-9a1e-6d2f8b0c7e11).

See the alert: https://flarebell.example.com/admin/alerts/<alert id>

TypeError: Cannot read properties of undefined (reading 'total')
  at calculateTotal (src/orders.ts:42:18)
  at handler (src/orders.ts:17:9)
```

Later emails say the alert is still failing, back again, or resolved. They are described in
[The emails](/flarebell/emails/).

## How it works

```text
your Worker ─ middleware ─▶ report() ─▶ Queue ─▶ Incident (Durable Object) ─▶ Queue ─▶ email
```

1. Your app reports an error or a 5xx response. A Hono Worker uses the middleware. Other
   TypeScript and JavaScript apps use the client file. Any other app uses the HTTP API.
2. Flarebell removes email addresses and URL query strings, then gives the error a
   fingerprint. Errors with the same fingerprint belong to one alert.
3. When the errors reach a rule's limit, the alert opens and Flarebell emails the team's
   confirmed members. By default that is 5 of the same error in 5 minutes.
4. While the error keeps happening, it sends [reminders](/flarebell/alerts/#reminders) that get
   further apart, even after someone acknowledges the alert.
5. After 30 minutes without the error, the alert resolves and Flarebell sends a "resolved"
   email.

One Worker does all of it. It stores its data in Cloudflare D1, KV, R2, Queues and Durable
Objects, sends mail with Cloudflare Email Service, and keeps the admin pages behind
Cloudflare Access. Flarebell keeps a sample of some events for 30 days, so the alert page can
show the error.

## Current limits

- There are two ready-made clients: one for Hono on Cloudflare Workers and one for other
  TypeScript and JavaScript servers. Other languages use the HTTP API. Browser errors aren't
  supported. See [Supported languages](/flarebell/languages/).
- Flarebell keeps 4 KB of a stack trace and doesn't map bundled or minified code back to
  source files.
- Alerts go by email only.
- The ready-made clients can't report a Worker that is killed for exceeding its CPU or memory limit.
- On the Workers Free plan, email only reaches addresses you have verified in your Cloudflare
  account.
- Apps outside Cloudflare can send up to 1,000 events a minute, 100 events and 256 KB per
  request.
- Each person gets at most 20 alert emails an hour by default. The rest come as one summary.
