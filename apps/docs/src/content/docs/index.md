---
title: Error alerts you host yourself, on your own Cloudflare account
description: Flarebell is open-source error alerting that you run on your own Cloudflare account. It fits the Workers Free plan, and your data stays in your account.
template: splash
hero:
  tagline: When your app breaks, Flarebell groups the errors and emails your team. It is open source, fits the Workers Free plan, and your data stays in your account.
  image:
    html: '<img src="/flarebell/alert-email.png" width="1280" height="1022" alt="A new alert email from Flarebell for my-api. A yellow header holds the Flarebell bell and name, and the alert''s title in red. Below it are the error message, how many errors and since when, when and on which version the error was first seen, a red See the alert button, the top of the stack trace, and a last line that says which team it was sent to.">'
  actions:
    - text: Deploy it
      link: /flarebell/deploy/
    - text: See the demo
      link: https://flarebell-demo.tajdickson.workers.dev/
      variant: secondary
    - text: View on GitHub
      link: https://github.com/TAJD/flarebell
      variant: secondary
---

## Let your coding agent install it

Paste this into your coding agent. You sign in to Cloudflare and confirm your email address.

```text wrap
Deploy Flarebell to my Cloudflare account. Clone https://github.com/TAJD/flarebell-deploy-example and follow its AGENTS.md. Before you change anything in my account outside its setup script, tell me what and wait for my yes.
```

### Or run the script yourself

It creates the database, storage and queues in your Cloudflare account, then deploys.

```bash
git clone https://github.com/TAJD/flarebell-deploy-example
cd flarebell-deploy-example
cp settings.example.json settings.json
npm install
npm run setup
```

Fill in `settings.json` before the last line. [Deploy](/flarebell/deploy/) says what goes in it
and what to set up in Cloudflare first.

**Status:** Flarebell is deployed and in use, but early. Expect rough edges and changes.

[Why Flarebell](/flarebell/why/) says what you get, what you give up and when to use something
else.

## Connect your app

In a Hono Worker, copy one file and add one line. It reports every unhandled error and every
5xx response.

```ts
import { flarebell } from "./middleware/flarebell";

app.use(flarebell({ service: "my-api" }));
```

Other TypeScript and JavaScript servers have a ready-made file too, and any other language can
use the HTTP API. See [Connect an app](/flarebell/connect/) and
[Supported languages](/flarebell/languages/).

## See what's failing

Each problem is one alert, however many errors it causes. You get [an email](/flarebell/emails/)
when it starts, reminders while it lasts and one when it's over. The
[alerts page](/flarebell/alerts/) shows them all.

<img class="shot light:sl-hidden" src="/flarebell/dashboard-dark.png" width="2200" height="1380" loading="lazy" alt="Flarebell's alerts page. A yellow header says 3 alerts to review in large red letters, above tabs for alerts to review, acknowledged and resolved. Below it are three alerts, two failing now and one quiet, one of them back again, beside the details of the first one.">
<img class="shot dark:sl-hidden" src="/flarebell/dashboard-light.png" width="2200" height="1380" loading="lazy" alt="Flarebell's alerts page. A yellow header says 3 alerts to review in large red letters, above tabs for alerts to review, acknowledged and resolved. Below it are three alerts, two failing now and one quiet, one of them back again, beside the details of the first one.">

## How it works

<div class="not-content"><svg class="flow wide" viewBox="0 0 980 190" role="img" aria-label="Your app reports an error. In your Cloudflare account, Flarebell puts it on a queue, groups it with others like it into an incident, opens an alert and queues the email. The email goes to the team."><rect class="account" x="204" y="42" width="570" height="140"/><text class="where" x="204" y="28">Flarebell, in your Cloudflare account</text><rect class="box" x="2" y="64" width="150" height="96"/><text class="name" x="77" y="98">Your app</text><text class="sub" x="77" y="122"><tspan x="77" dy="0">reports an error</tspan></text><rect class="box" x="234" y="64" width="150" height="96"/><text class="name" x="309" y="98">Queue</text><text class="sub" x="309" y="122"><tspan x="309" dy="0">holds the</tspan><tspan x="309" dy="18">error</tspan></text><rect class="box" x="414" y="64" width="150" height="96"/><text class="name" x="489" y="98">Incident</text><text class="sub" x="489" y="122"><tspan x="489" dy="0">groups errors,</tspan><tspan x="489" dy="18">opens the alert</tspan></text><rect class="box" x="594" y="64" width="150" height="96"/><text class="name" x="669" y="98">Queue</text><text class="sub" x="669" y="122"><tspan x="669" dy="0">holds the</tspan><tspan x="669" dy="18">email</tspan></text><rect class="box" x="826" y="64" width="150" height="96"/><text class="name" x="901" y="98">Email</text><text class="sub" x="901" y="122"><tspan x="901" dy="0">to the team</tspan></text><path class="line" d="M152 112H224"/><path class="head" d="M222 104L234 112L222 120Z"/><path class="line" d="M384 112H404"/><path class="head" d="M402 104L414 112L402 120Z"/><path class="line" d="M564 112H584"/><path class="head" d="M582 104L594 112L582 120Z"/><path class="line" d="M744 112H816"/><path class="head" d="M814 104L826 112L814 120Z"/></svg><svg class="flow tall" viewBox="0 0 320 648" role="img" aria-label="Your app reports an error. In your Cloudflare account, Flarebell puts it on a queue, groups it with others like it into an incident, opens an alert and queues the email. The email goes to the team."><rect class="account" x="2" y="126" width="316" height="390"/><text class="where" x="160" y="158">Flarebell, in your account</text><rect class="box" x="40" y="2" width="240" height="84"/><text class="name" x="160" y="38">Your app</text><text class="sub" x="160" y="64">reports an error</text><rect class="box" x="40" y="176" width="240" height="84"/><text class="name" x="160" y="212">Queue</text><text class="sub" x="160" y="238">holds the error</text><rect class="box" x="40" y="296" width="240" height="84"/><text class="name" x="160" y="332">Incident</text><text class="sub" x="160" y="358">groups errors, opens the alert</text><rect class="box" x="40" y="416" width="240" height="84"/><text class="name" x="160" y="452">Queue</text><text class="sub" x="160" y="478">holds the email</text><rect class="box" x="40" y="560" width="240" height="84"/><text class="name" x="160" y="596">Email</text><text class="sub" x="160" y="622">to the team</text><path class="line" d="M160 86V116"/><path class="head" d="M152 114L160 126L168 114Z"/><path class="line" d="M160 260V286"/><path class="head" d="M152 284L160 296L168 284Z"/><path class="line" d="M160 380V406"/><path class="head" d="M152 404L160 416L168 404Z"/><path class="line" d="M160 500V550"/><path class="head" d="M152 548L160 560L168 548Z"/></svg></div>

1. Your app reports an error or a 5xx response. A Hono Worker uses the middleware. Other
   TypeScript and JavaScript apps use the client file. Any other app uses the HTTP API.
2. Flarebell removes [some personal data and secrets](/flarebell/personal-data/), then gives
   the error a fingerprint. Errors with the same fingerprint belong to one alert.
3. When the errors reach a rule's limit, the alert opens and Flarebell emails the team's
   confirmed members. By default that is 5 of the same error in 5 minutes.
4. While the error keeps happening, it sends [reminders](/flarebell/alerts/#reminders) that get
   further apart, even after someone acknowledges the alert.
5. After 30 minutes without the error, the alert resolves and Flarebell sends a "resolved"
   email.

One Worker does all of it. It stores its data in Cloudflare D1, KV, R2, Queues and Durable
Objects, sends mail with Cloudflare Email Service, and keeps the admin pages behind
Cloudflare Access. Flarebell keeps a sample of some events, so the alert page can show the
error. See [how long](/flarebell/alerts/#how-long-error-details-are-kept).

## Current limits

- There are two ready-made clients: one for Hono on Cloudflare Workers and one for other
  TypeScript and JavaScript servers. Other languages use the HTTP API.
  [Web pages](/flarebell/send-browser/) report through your own server. Mobile apps aren't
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

## Read next

- [Alert settings](/flarebell/alert-settings/): when it emails you.
- [Use alerts from a tool or agent](/flarebell/agents/): read alerts and take them from a script.
- [Admin API](/flarebell/admin-api/): manage teams, apps and keys with scripts.
- [Troubleshooting](/flarebell/troubleshooting/): emails that don't arrive.
- [Upgrade notes](/flarebell/upgrade-notes/): what's new in each version.
