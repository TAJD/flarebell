---
title: Why Flarebell
description: What you get by hosting your own error alerts on Cloudflare, what you give up, and when to use something else.
---

Flarebell is for people who already run apps on Cloudflare and want to know when one breaks,
without sending their errors to another company. You host it, it runs on Cloudflare, and the
code is open.

## What you get

- **It's yours.** Flarebell runs in your own Cloudflare account. Error messages, stack traces
  and team addresses stay in that account, and there is no Flarebell service to sign up to.
- **No servers.** It is one Cloudflare Worker, with Cloudflare's own database, queues,
  storage and email behind it. You have no machine to patch.
- **No bill from us.** It is built to fit the Workers Free plan. You need a domain on
  Cloudflare, and Cloudflare's own limits and prices apply.
- **Open source.** The code is under
  [Apache-2.0](https://github.com/TAJD/flarebell/blob/main/LICENSE), so you can read it,
  change it and keep running it whatever happens to this project.
- **Few emails.** Errors with the same cause become one alert. You get an email when it opens,
  [reminders](/flarebell/alerts/#reminders) that get further apart while it lasts, and one
  when it ends.

## What you give up

- **You run it.** A coding agent can [deploy it](/flarebell/deploy/), but upgrades are yours to
  do, and nobody is on call for you.
- **No mobile apps.** Errors in [web pages](/flarebell/send-browser/) go through your own server,
  and mobile app errors aren't supported.
- **No source maps.** Stack traces from bundled or minified code show the built file names
  and line numbers.
- **Email only.** There are no chat messages, phone calls or on-call rotas.
- **Alerts, not analysis.** There are no performance traces, log search or charts. Samples of
  errors are [not kept for long](/flarebell/alerts/#how-long-error-details-are-kept).
- **Verified addresses only, on the free plan.** Cloudflare delivers email only to addresses
  you have verified in your account. The Workers Paid plan removes this limit.
- **It shares Cloudflare's fate.** If a Cloudflare outage takes down your app, it can take
  down Flarebell too. Use a separate uptime check from outside Cloudflare if that matters.
- **It's early.** Flarebell is deployed and in use, but expect rough edges and changes.

## Is it for you?

**It fits well** if you are a solo developer or a small team, your apps run on Cloudflare
Workers, and an email is enough to get you to look. Hono apps are the easiest: you
[copy one file](/flarebell/send-hono/) and it reports every unhandled error.

**It can work** if your apps run elsewhere. Other TypeScript and JavaScript servers have a
ready-made file, and any other language can use the HTTP API. You still need a Cloudflare
account and a domain on it. See [Supported languages](/flarebell/languages/).

**Use something else** if you need mobile errors, readable stack traces from
minified code, someone paged at 3am, or a vendor with a support contract.

If it fits, [deploy it](/flarebell/deploy/).
