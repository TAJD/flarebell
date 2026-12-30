---
title: Connect an app
description: Register an app with Flarebell, choose how it sends its errors, and check that it works.
---

Deploy Flarebell first, as described in [Deploy](/flarebell/deploy/). If you add the
`FLAREBELL` service binding to an app before the `flarebell` Worker exists, that app's
deploy fails.

An app is anything that reports its errors to Flarebell. Connecting one has two parts:

1. Register it in Flarebell, with the dashboard form, or from a script with the [admin API](/flarebell/admin-api/).
2. Make the app report its errors, with the [Hono middleware](/flarebell/send-hono/) or the [HTTP API](#send-errors-over-the-http-api). The HTTP API has a ready-made [TypeScript client](/flarebell/send-typescript/).

Which one fits your app is on [Supported languages](/flarebell/languages/). Once it is connected,
you can also report the errors [in its web pages](/flarebell/send-browser/).

## Use the dashboard form

Sign in and open `https://flarebell.example.com/admin/apps/new`. Fill in:

- **App name.** The app must report under this same name. Capitals don't matter: `My-API` and `my-api`
  are the same app. Anything else does, so `my-api`, `my_api` and `my api` are three different apps.
- **What kind of app is it?** This decides which steps the setup page shows:
  - **A Cloudflare Worker that uses Hono**, in the same Cloudflare account as Flarebell. It needs no
    keys.
  - **Any other JavaScript or TypeScript server.** Node, Bun, Deno, serverless functions, or a Worker
    without Hono. It signs in with a key.
  - **Another language.** It also signs in with a key, and your own code sends the errors.

  The form says so if Flarebell can't accept keys yet, because
  [step 8 of Deploy](/flarebell/deploy/#8-optional-let-apps-outside-cloudflare-send-errors) hasn't
  been done.
- **Team.** Choose a team, or **A new team**. A new team needs a name and a first email
  address. Flarebell emails that address a confirmation link, and they don't get alerts
  until they open it and press **Confirm my address**. The link works for 7 days.
  Confirming late doesn't mean missing open alerts: they get one email listing them. Someone who
  has [confirmed for another team](#who-has-to-confirm) doesn't confirm again.
- **Environment.** Only this environment sends alerts. Errors from other environments are
  recorded but send no email.
- **When to alert.** **On the first error**, or **After 5 of the same error in 5 minutes**.
  [Alert settings](/flarebell/alert-settings/) explains both.

To add more people to a team, or remove someone, see [Change who gets alerts](#change-who-gets-alerts).

When you press **Connect app**, you get a setup page with the steps for your app, filled in.
Those steps are the same as the ones in these docs.

To email a whole group, or link to Flarebell from your app, see
[Give your team access](/flarebell/team-access/).

If the confirmation email doesn't arrive, see
[Troubleshooting](/flarebell/troubleshooting/#the-confirmation-email-never-arrives).

## Change who gets alerts

A team gets the alerts of all its apps. Open **Teams** in the dashboard's menu, or follow the team's
name on an app's page. The team's page starts with who gets alerts for which apps. There you can:

- **Add someone.** They may [have to confirm](#who-has-to-confirm) before they get alerts. To reach a
  whole group, add its shared address.
- **Send a new link** to someone who hasn't confirmed.
- **Remove someone.** Flarebell first says which apps that affects, and warns you if nobody would be
  left to get their alerts.
- **Rename** the team, or delete it once it has no apps. Deleting it also deletes its webhooks.

To change someone's address, add the new one, wait until the page says that it gets alerts, then
remove the old one. That way no alert is missed.

From a script, use the [admin API](/flarebell/admin-api/).

### Who has to confirm

- **An address that isn't confirmed on any team** gets a link, which works for 7 days, and no alerts
  until the person confirms. If several teams have added them, confirming once covers them all.
- **An address that is confirmed on another team** gets alerts from the new team at once. One email
  says which team they were added to, its apps, and any alerts already open.
- **Someone removed from every team** has to confirm again if you add them back.

## Change or remove an app

On the app's page, open **Settings for this app**. When the app alerts has
[its own page](/flarebell/alert-settings/#in-the-dashboard). Everything else you chose on the form is
under **Change settings**:

- **App name.** A Hono Worker reports under the name in its own code. Change `service` there too and
  deploy. Until you do, Flarebell drops its errors and lists the old name under **Not connected yet**.
  An app that signs in with a key needs no change: its errors arrive under the new name.
- **What kind of app is it?** Changing from Hono to one of the others gives the app new steps to
  follow, starting with a key. Changing to Hono deletes the app's keys, so it can't report until the
  Worker is deployed with the [middleware](/flarebell/send-hono/).
- **Team.** The new team gets the app's alerts from then on, including reminders about open ones.
- **Environments.** You can list several, with commas between them. If an app has one key and you
  replace the environment it reports as, its errors arrive under the first one you list.

**Remove this app** asks you to confirm, then deletes the app with its alerts, their history, its alert
settings and its keys. It can't be undone. The app sends no more emails or webhooks, and its team
stays. The stored details of its errors go within 30 days, by the
[storage rule](/flarebell/deploy/#7-expire-stored-samples-after-30-days) you added when you deployed.

Take Flarebell out of the app's code too. If it keeps reporting, Flarebell drops its errors and lists
it under **Not connected yet**.

## Report errors from a Hono Worker

Copy one file into your app: [From a Hono Worker](/flarebell/send-hono/).

## Send errors over the HTTP API

Use this for any app except a Cloudflare Worker that uses Hono. It needs
[step 8 of Deploy](/flarebell/deploy/#8-optional-let-apps-outside-cloudflare-send-errors).
A TypeScript or JavaScript server copies a [ready-made client](/flarebell/send-typescript/).
For any other language, [your app does the signing and the requests itself](/flarebell/send-other/).

Each app (or each environment of an app) gets an *integration*: a registered sender tied to
one service and environment. The app keeps a private key and proves who it is with it, and
Flarebell hands back a token that lasts one hour. Events sent with that token are always
recorded under the integration's service and environment, whatever they claim.

### Connect the app

Connect the app with the form, and choose **Any other JavaScript or TypeScript server** or
**Another language**. The setup page shows how to
make the app's key pair, adds the public key, and lists the settings to give the app: the
Flarebell URL, the integration ID, the key ID (`kid`) and the private key. The private key
never goes to Flarebell, a repository, a ticket or a chat. A service has one integration
per environment.

If `/v1` is [behind Access](/flarebell/deploy/#10-put-the-rest-behind-access), also give the app the
Client ID and Client Secret of your service token for reporting errors. The setup page doesn't list
these.

### Use the TypeScript client

Copy one file into your app: [From a TypeScript or JavaScript server](/flarebell/send-typescript/).

### Use another language

Sign and send the requests yourself: [From another language](/flarebell/send-other/). To change a key or stop an app, see [Rotate a key or stop an integration](/flarebell/admin-api/#rotate-a-key-or-stop-an-integration).

## Use the admin API instead of the form

Register teams and apps with scripts: [Admin API](/flarebell/admin-api/).

## Check that it works

The app's page in Flarebell has a checklist of three steps. It says which are done, what to do next and
how many are left:

1. **Add Flarebell to your app.** Done once Flarebell has heard from the app: when a Hono Worker
   reports an error, or when an app with a key asks for a token.
2. **Get someone to confirm their address.** After that, **Send a test email** there checks that
   emails arrive. It doesn't check the app.
3. **Check that an error gets through.** The page has a line of code that fails on purpose. Run it,
   then press **Check again**. A new app's
   [first error](/flarebell/alert-settings/#a-new-apps-first-error) sends an alert at once,
   whatever the rule. If an error arrived but sent no alert, the page says why.

When all three are done, the page says the app is connected. Take the failing code out again. The alert
resolves itself after 30 minutes without that error, and a "resolved" email follows.

An app that reports under a name nobody registered shows under **Not connected yet** on the
Apps list, with **Add this app**. If the first step never becomes done, check that name
first, then run `pnpm exec wrangler tail --config wrangler.production.toml`.
