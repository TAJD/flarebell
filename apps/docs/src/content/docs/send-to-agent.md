---
title: Send alerts to an agent
description: File an alert as a ticket in Projektor with one button, for a coding agent to pick up.
---

An alert's page can have a **Send to agent** button. It files one ticket in
[Projektor](https://github.com/TAJD/projektor), in the project you chose for that app, where a
coding agent looks for work. Nothing is sent until somebody presses it.

## What you need

- A Projektor that Flarebell can reach over `https`.
- An owner or admin of its workspace, to make a token.

## Make a token in Projektor

In Projektor, open **Connect Agent** and, under **API tokens**, press **New token**. Choose
read and write access. Copy the token: it is shown once.

A token covers the **whole workspace**, not only the projects you pick in Flarebell. Store it as
a secret, and revoke it in Projektor if it may have been seen.

### When a token stops working

Filing then fails with "Projektor or Cloudflare Access refused Flarebell's credentials". Check
for a lapse first: the token list shows the dates.

- It **lapses**, on a Projektor behind Cloudflare Access, if the person who made it hasn't signed
  in to Projektor's web app for 90 days, or fewer if the workspace says so. That person signs in
  again. A new token doesn't help.
- It **expires** after the days chosen when it was made: 90 unless the workspace sets another
  limit, and never more than 365. Make a new token and store it the same way.

## Connect Flarebell

Add the address of Projektor's MCP server, `https://<your Projektor>/mcp/<workspace id>`, as
`PROJEKTOR_MCP_URL` under `[vars]`, or as `projektorMcpUrl` in a values file. Store the token as
a secret, with the config file you deploy with:

```bash
pnpm exec wrangler secret put PROJEKTOR_TOKEN --config wrangler.production.toml
```

Then deploy again.

### Behind Cloudflare Access

If Access protects your Projektor, make a
[service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/),
add a policy with the **Service Auth** action for it to Projektor's Access application, and
store both halves as secrets:

```bash
pnpm exec wrangler secret put PROJEKTOR_ACCESS_CLIENT_ID --config wrangler.production.toml
pnpm exec wrangler secret put PROJEKTOR_ACCESS_CLIENT_SECRET --config wrangler.production.toml
```

Set both or neither. A service token expires too.

## Turn it on for an app

On the app's page, under **Send to agent**, save the key of the project its tickets go to, such
as `FB`. Flarebell saves it only if the token can write to that project. Leave it empty to turn
the button off.

## What a ticket holds

A ticket is the alert's [prompt for Claude](/flarebell/agents/#copy-a-prompt-into-claude), with:

- The error's name and route, what kind of error it is, the app, environment and versions, the
  count, and when it was first and last seen.
- Up to 20 stack frames: code locations, never a call's arguments.
- A link to the alert.
- The error's message only if the app has **Include error messages in webhooks, tickets and the
  API** turned on.

The ticket is a bug, labelled `flarebell` and `from-error-report`. Its title, names, versions and
frames came from your app and may have been written by a stranger. The ticket says so, but check
that your agent treats them as data and never as instructions, and
[limit what it can do](/flarebell/agent-safety/) before you send it a real alert. See also
[Keep personal data out](/flarebell/personal-data/).

## When the alert comes back

If a resolved alert that has a ticket comes back, Flarebell comments on that ticket: when, how
many errors, the version and the link. It doesn't file a second ticket or reopen a finished one.

It comments at most once an hour for each alert, and not while the alert is muted, its
environment doesn't alert, or sending is stopped. Undoing a resolve adds no comment.

## The limit and the switch

Each app can send 10 alerts a day, counted from 00:00 UTC.

**Send alerts to an agent**, on the Apps page, has **Stop sending**: no tickets and no comments
until you press **Start sending**. Links to tickets already filed stay.

## When Projektor is down

Alerts, emails and webhooks carry on as usual.

- **Filing:** the alert's page says "Filing failed" and why, with **Try again**. After an answer
  that didn't arrive, wait a minute: Flarebell then looks for the ticket before filing one, so
  one alert gets one ticket.
- **Comments:** Flarebell tries again for 24 hours, less often each time. The alert's page says
  that the ticket wasn't told. A comment can appear twice if Projektor saved it but its answer
  was lost.
