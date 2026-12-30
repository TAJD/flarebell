---
title: Upgrade notes
description: What's new in each version, and what you must do when you upgrade.
---

Read the section for every version between yours and the one you're moving to, then follow
[Upgrade or go back](/flarebell/deploy/#upgrade-or-go-back).

## Next version

**What you must do:** the usual upgrade.

**What's new:**

- The download can also deploy [a public demo](/flarebell/deploy/#run-a-public-demo) with made-up
  alerts. Nothing changes for an ordinary Flarebell.

## v0.6.0

**What you must do:** the usual upgrade, which includes database migrations. If you deploy
with your own `wrangler.production.toml`, also add this to it, which limits each API key to 60
requests a minute. Without it the API still works, with no limit.

```toml
[[ratelimits]]
name = "API_LIMIT"
namespace_id = "1002"

  [ratelimits.simple]
  limit = 60
  period = 60
```

**What's new:**

- A banner says when [Flarebell itself has a problem](/flarebell/alerts/#when-email-or-the-database-fails),
  such as not being able to send email, and a new **Status** page shows how it is doing.
- While Flarebell itself has a problem, the operator gets
  [one email when it starts and one when it's over](/flarebell/alerts/#what-the-operator-is-emailed),
  instead of the same email again and again.
- An alert's page has buttons to copy the error, and to copy a
  [prompt for Claude](/flarebell/agents/#copy-a-prompt-into-claude) that says what happened and
  how to investigate it.
- The Deploy guide now shows how to [put all of Flarebell behind Access](/flarebell/deploy/#10-put-the-rest-behind-access),
  not only `/admin`. The TypeScript client can send the service token this needs: copy
  `client.ts` again to get it.
- A new **Teams** page shows [who gets alerts](/flarebell/connect/#change-who-gets-alerts), and is where
  you add and remove people. It says when a confirmation link has expired.
- Someone who has confirmed for one team
  [doesn't confirm again for another](/flarebell/connect/#who-has-to-confirm). Anyone already waiting
  when you upgrade still has to press the button in their email.
- The last line of every alert email says [why you got it](/flarebell/alerts/#why-you-got-an-email),
  and links to where you change who gets these alerts.
- The connect form asks [what kind of app it is](/flarebell/connect/#use-the-dashboard-form), so a
  Worker that doesn't use Hono now gets steps that work for it.
- App names that differ only in capitals are now
  [the same app](/flarebell/connect/#use-the-dashboard-form), so errors reported as `my-api` reach an
  app registered as `My-API`. If you already have both, they stay separate: each keeps the errors
  reported in its exact spelling, and any other spelling goes to the older one.
- After you add an app's public key, the page opens at the next step. If the key is wrong, it opens at
  the reason.
- A new app's [first error](/flarebell/alert-settings/#a-new-apps-first-error) sends an alert at once,
  whatever the app's rule. Apps that have reported before don't get this extra alert.
- An app's page is now a [checklist](/flarebell/connect/#check-that-it-works): it says which steps are done,
  what to do next, and whether an error has got through. Apps that already work show as connected.
- When an error arrives but doesn't send an alert, the Alerts page and the app's page say so, and what it
  takes to send one.
- You can [change or remove an app](/flarebell/connect/#change-or-remove-an-app) from its page. This
  needed the admin API before.
- Someone can be sent a new confirmation link once a minute, not again and again.
- The admin API no longer changes a member's address, because that stopped their alerts until they
  confirmed the new one. A `PATCH` with an `email` now answers `400`. See
  [how to change an address](/flarebell/connect/#change-who-gets-alerts).
- A new guide shows how to [give your team access](/flarebell/team-access/) with one group.
- An alert can be [sent to Projektor](/flarebell/send-to-agent/) as
  a ticket, for a coding agent to work on, and the ticket gets a comment if the alert comes
  back. Nothing is sent until you set up the connection and
  give an app a project.
- A tool or a coding agent can read alerts and take them through an API, with a key you make
  from **Keys for tools and agents** on the Apps page. A key works only for the apps and the
  actions you choose. See [Use alerts from a tool or agent](/flarebell/agents/).
- A coding agent such as Claude Code can use those alerts as tools, through an MCP server at
  `/api/mcp`, with the same keys. See
  [Connect Claude Code](/flarebell/agents/#connect-claude-code).
- An app can let its error messages be given to webhooks and the API, with **Include error
  messages in webhooks, tickets and the API** under **Privacy**. A message is marked `"untrusted": true`,
  as a visitor may have written it.
- At the **Masked** and **Type and location only** privacy levels, a stack line that repeats
  part of the error message is no longer kept, even if it looks like a frame, and an error whose
  message is over 2,048 bytes keeps no stack.
- An alert can say that its error is [new in a version](/flarebell/alerts/#new-in-a-version)
  of your app, if the app [sends one](/flarebell/send-other/#send-a-version). Flarebell starts
  to learn versions when you upgrade, so the first one it hears from marks nothing.
- A quiet alert that will [resolve itself](/flarebell/alerts/#reminders) within a day of its
  daily **Still open** reminder no longer sends it, or the `alert.still_open` webhook.
- A team can have alerts [sent to a webhook](/flarebell/webhooks/), such as a paging service.
  Earlier versions send no webhooks, and none are sent until you add one.
- You can [add notes to an alert](/flarebell/alerts/#notes-and-the-timeline), and its page shows
  when it opened, came back and resolved by itself, even when nobody was emailed. For alerts
  from before you upgrade, only what was emailed is shown.

## v0.5.0

**What you must do:** the usual upgrade, which includes database migrations. Then copy the new
[`middleware/hono.ts`](/flarebell/send-hono/) or [`middleware/client.ts`](/flarebell/send-typescript/)
into your apps, so that they remove the new things before sending. Flarebell removes them on
arrival either way.

**What's new:**

- Your apps can [report the errors in their web pages](/flarebell/send-browser/), with the new
  `middleware/browser.ts` and a few lines on your own server. Upgrade Flarebell first. To use it
  with the TypeScript client, copy the new `client.ts`.
- Alert emails show the stack frames of errors from Firefox and Safari.
- You can [mute an alert](/flarebell/alerts/#mute) for an hour, a day, a week or until someone
  unmutes it. Muted alerts are in a new **Muted** tab and send no email. **If you go back to an
  earlier version**, unmute them first: it doesn't know about muting and emails about them again.
- Each app has an [alert settings page](/flarebell/alert-settings/#in-the-dashboard), so you no
  longer need the admin API to change when it alerts and when an alert ends. The app's page now
  says both, and how many groups of errors have their own settings.
- An event can say [what kind of error](/flarebell/send-other/) it is, such as a job or a page,
  and the alerts page can be filtered by it. Upgrade Flarebell before your apps send
  `errorKind`: an older one still asks every event for a `method` and a `status`.
- A [rule](/flarebell/alert-settings/#rules) can cover one kind of error, such as jobs, and its
  `routePattern` no longer has to start with `/`. Your existing rules work as before. **If you
  go back to an earlier version**, delete the rules that have an `errorKind` first: it ignores
  the kind, so a rule with a kind and no pattern would act as the rule for the whole app.
- Card numbers, IP addresses, common tokens and the values in Postgres `Key (column)=(value)`
  messages are now [removed from errors](/flarebell/personal-data/).
- You can [keep less from each error](/flarebell/personal-data/#keep-less-from-each-error) with
  a privacy level for each app. Every app starts at Standard, which keeps what it kept before.
- Some open alerts may open once more as new, because their error now reads differently. These
  are errors with a token, an IPv6 address, a card number with spaces or hyphens, or a Postgres
  `Key` value in the message, and errors with an IP address in the path or the top stack frame.
  A plain card number or IPv4 address in the message doesn't change the grouping.

## v0.4.0

**What you must do:** the usual upgrade, which includes database migrations. Old records
start to be deleted after it. An alert that resolved before you upgrade is deleted by when
its error was last seen. To keep alerts for more than 180 days, or the audit log for more
than 365, set [the retention settings](/flarebell/alerts/#how-long-alerts-are-kept) before you
deploy.

**What's new:**

- An alert's page now starts with how it stands, the buttons and the error message, and lists its
  emails under [What happened](/flarebell/alerts/#an-alerts-page).
- You can [undo](/flarebell/alerts/#undo) **Mark as resolved**. This doesn't work for an alert
  marked as resolved before you upgraded.
- The summary, catch-up and "already open" emails now say an open alert is **Still open**, not
  **Still failing**, when it has had no recent errors.
- An alert's page now shows its fingerprint, so you can
  [find the error in your own app](/flarebell/alerts/#find-an-error-in-your-own-app).
- Old alerts and audit log entries are now deleted each night. See
  [How long alerts are kept](/flarebell/alerts/#how-long-alerts-are-kept).
- The error details of an open alert are now
  [kept until 30 days after it is resolved](/flarebell/alerts/#how-long-error-details-are-kept).
  Keep your 30-day storage rule. An alert that resolved before you upgrade keeps its last message
  and stack trace in Flarebell's own storage until the alert is deleted, though its sample goes
  after 30 days.
- A rule can keep alerts open until a person resolves them. See
  [How an alert ends](/flarebell/alerts/#how-an-alert-ends). Existing rules don't change.
- An open alert with no new errors now sends a reminder once a day, until it is resolved. An
  alert already open and quiet when you upgrade starts at its next error, or the next time it is
  due to do something.
- The alerts page now opens on [the alerts to review](/flarebell/alerts/), with tabs for
  acknowledged and resolved ones. Each row shows what is failing now, the error message and how
  long ago. The first 200 characters of each message are now kept in the database, for
  [as long as the alert's other error details](/flarebell/alerts/#how-long-error-details-are-kept).
- The dashboard says how an alert ended. Alerts resolved before you upgrade just say
  **Resolved**.

**What's fixed:**

- An alert that came back after 30 days had no error details. It now saves a sample of the error
  that opened it. For an open alert whose details were already deleted, errors after you upgrade
  save new ones.
- A rule for one exact route now always beats a rule ending in `*` for the same route.
- Pressing **Acknowledge** or **Mark as resolved** after your sign-in has expired no longer ends
  on a "404 Not Found" page. You see the alert, with a note to press the button again.
- A changed rule, or a change to which environments send email, now also applies to alerts that
  are already open. An alert that opened before you upgrade takes it at its next error.
- An alert's page and the list count errors since the alert last opened, as its emails do. The
  page also shows current numbers instead of ones a few minutes old. In the list, an alert with no
  errors since you upgraded still shows its total since it was first seen.

## v0.3.0

**What you must do:** nothing. Your `wrangler.production.toml` keeps working.

**What's new:**

- The release download carries its own settings. Instead of keeping a full copy of
  `wrangler.toml`, you can keep a small values file with your hostname, IDs and addresses.
  `node configure.mjs` fills in the download's settings from it, so a new schedule or retry
  setting in a later release reaches you without copying it by hand. See
  [Deploy from the download](/flarebell/deploy/#deploy-from-the-download).
- After deploying, the optional `node check-live.mjs` checks that the live schedule and queue
  settings match.
- An optional `name` key in the values file lets a second copy, such as a staging install, run
  in the same account.
- The alerts list shows each alert's state more clearly: acknowledged alerts have a plain
  background, and "Nobody was emailed" stands out in red.
- An alert's own page has the alert's title as its heading and browser tab, instead of the
  number of open alerts.
- Opening your Flarebell address without a path now goes to the alerts, and an address that
  doesn't exist shows a page with a link back to them.
- Emails and the dashboard show the Flarebell bell. Emails load it from your own Flarebell
  address, so it's missing if your mail app blocks images.

## v0.2.0

**What you must do:**

1. Copy these from `wrangler.toml` into your `wrangler.production.toml`:
   - the `[triggers]` block
   - `max_retries = 30` on both queue consumers
   - `max_batch_size = 1` on the `notifications` consumer
2. Apply the migrations before deploying.
3. If you have mail rules that look for `[flarebell]`, match the sender's address instead. If
   one matches the old internal error about an alert that reached nobody, update it too.

Without the schedule in `[triggers]`, missed alerts are never sent, and later emails about the
same alert, including "resolved", are held back for up to 7 days.

**What's new:**

- Emails have new subjects and a new layout. Subjects no longer start with `[flarebell]`.
- Emails about the same alert are now grouped into one conversation, if your mail app supports
  it.
- Alert emails that can't be sent now go out later as one catch-up email, and errors are
  retried for up to a day instead of being lost after a few minutes.
- Reminder emails now get further apart, and carry on after an alert is acknowledged, less
  often. Alerts already acknowledged send a reminder if new errors arrive after you upgrade.
- An error that arrives late, such as from a slow clock or a saved-up backlog, now opens an
  alert. An alert resolved before you upgrade may reopen once if older errors arrive late.
- Someone who confirms their address now gets one email listing the team's open alerts.
- The alerts page says when nobody was emailed about an alert, and why.
- The Apps list and each app's page say when nobody gets alerts.
- An app whose alerts are switched off now says so, instead of showing the default.
- The operator email about an alert that reached nobody has a new subject, names the app and
  links to it.

## v0.1.1

**What's new:** nothing changes in the Worker. This release only changes how releases are
built.

**What you must do:** nothing.

## v0.1.0

**What's new:** the first numbered release.

**What you must do:** nothing.
