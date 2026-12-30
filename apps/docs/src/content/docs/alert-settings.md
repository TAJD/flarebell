---
title: Alert settings
description: The rules that say when an alert opens, how often it reminds and when it ends.
---

## In the dashboard

Open an app under **Apps** and press **Change alert settings**. Each set of settings reads as a
sentence, such as "Alerts after 5 of the same error in 5 minutes. Ends after 30 minutes without
an error."

**Most errors** has one set. To treat some errors differently, press **Add a group** and choose
them by kind of error, by name, or both. A name is a job's name or a path, such as
`Shop.Workers.*` or `/orders/:id`, with `*` only at the end. The groups are listed in the order
they're checked: an error gets the first group that covers it.

Each set answers two questions:

- **When to alert:** on the first error, when the same error keeps happening (a number of
  errors and a period), or never. With **Never**, those errors don't show on the Alerts page
  either.
- **When an alert ends:** by itself after a quiet period, or only when someone resolves it.

Open alerts follow the new settings too, as [described below](#rules). The page leaves a rule's
`cooldownMin` and `hourlyCap` as they are; change those with the
[admin API](/flarebell/admin-api/).

## Rules

A rule says when an alert opens, how often it reminds, and when it ends. An app with no rule
uses the default rule:

- Open an alert after **5** errors in **5** minutes.
- Re-send at most every **30** minutes while it keeps failing.
- Resolve it after **30** minutes without an error.
- Send each person at most **20** alert emails an hour.

Each group on the dashboard is a rule, and **Most errors** is the app's own rule, the one with
no `errorKind` or `routePattern`. When you connect an app, **When to alert** chooses between the
default and a rule that alerts on the first error.

Services and rules are cached, so a change takes a minute or two.

A change also applies to alerts that are already open, at their next error or the next time
they are due to send a reminder or resolve. So a longer `resolveAfterMin` keeps an open alert
open for longer, but a shorter one doesn't end it until one of those comes round. A quiet alert
gets a [daily reminder](/flarebell/alerts/#reminders), so setting `autoResolve` back to `true`
reaches it within a day, unless `cooldownMin` is longer or the rule is switched off.

### A new app's first error

The first error an app ever reports opens an alert at once, so that you can see that alerts work.
The email says so, and gives the rule that applies from then on. This happens once for each app:

- Only an error from an environment that sends alerts counts.
- An error that is set to **Never** alert doesn't count, and opens nothing.
- If nobody on the team has confirmed their address yet, the alert still opens. They are
  [emailed about it](/flarebell/alerts/#what-someone-new-to-a-team-is-emailed) when they confirm.

### Rule settings

| Setting | What it does | Default | Allowed |
| --- | --- | --- | --- |
| `count` | How many of the same error open an alert. | 5 | 1 to 1,000,000 |
| `windowMin` | The period for `count`, in minutes. | 5 | 1 to 1,440 |
| `cooldownMin` | The time before the first reminder email, in minutes, and the least time between later ones. See [Reminders](/flarebell/alerts/#reminders). | 30 | 1 to 10,080 |
| `resolveAfterMin` | Minutes without an error before the alert resolves itself. | 30 | 1 to 10,080 |
| `autoResolve` | Set to `false` to keep alerts open until a person resolves them. `resolveAfterMin` then ends nothing. See [How an alert ends](/flarebell/alerts/#how-an-alert-ends). | `true` | `true` or `false` |
| `hourlyCap` | The most alert emails one person gets in an hour. Extra alerts are held back and replaced by one summary email. | 20 | 1 to 1,000 |
| `enabled` | Set to `false` to switch the rule off. No alert opens or reminds. With the app's own rule off and no rule for a route or a kind on, the Apps list says alerts are switched off. | `true` | `true` or `false` |
| `routePattern` | The routes the rule covers: a path such as `/orders/:id`, or a name such as a job's. End it with `*` to cover everything that starts that way. `null` means every route. | `null` | `*` only at the end, not on its own |
| `errorKind` | The [kind of error](/flarebell/send-other/) the rule covers. `null` means every kind. | `null` | `request`, `page`, `job`, `process`, `log` or `browser` |

The rules go by when errors happened, not when they arrived, so errors sent late still open
an alert. Such an alert stays open for `resolveAfterMin` from when it opened.

A service can have one rule for each pair of `errorKind` and `routePattern`. A rule with both
applies only to errors that match both. When several rules match an error, the first of these
wins:

1. A pattern that is exactly the route.
2. The longest pattern ending in `*`.
3. A rule with no pattern.

Where two rules have the same pattern, or neither has one, the rule with a kind wins. So a
rule for jobs alone loses to any pattern that matches, and beats the app's own rule. An error
that no rule matches uses the default rule.

A job that fails once a night opens a new alert each time under the default rule. With
`{"errorKind": "job", "count": 1, "resolveAfterMin": 1560}` it stays one open alert, because
26 hours pass without an error only once the job stops failing. The alert still sends
[reminders](/flarebell/alerts/#reminders). A rule for one job or a group of them uses a
pattern such as `Shop.Workers.*`.

Only the `production` environment sends emails unless the app lists others. An error in
another environment is still recorded and shows on the alerts page, but sends no email.
