---
title: Alert settings
description: The rules that say when an alert opens, how often it reminds and when it ends.
---

## Rules

A rule says when an alert opens, how often it reminds, and when it ends. An app with no rule
uses the default rule:

- Open an alert after **5** errors in **5** minutes.
- Re-send at most every **30** minutes while it keeps failing.
- Resolve it after **30** minutes without an error.
- Send each person at most **20** alert emails an hour.

The form's **When to alert** setting chooses between the default and a rule that alerts on
the first error. Anything else needs the [admin API](/flarebell/admin-api/).
Services and rules are cached, so a change takes a minute or two.

A change also applies to alerts that are already open, at their next error or the next time
they are due to send a reminder or resolve. So a longer `resolveAfterMin` keeps an open alert
open for longer, but a shorter one doesn't end it until one of those comes round. A quiet alert
gets a [daily reminder](/flarebell/alerts/#reminders), so setting `autoResolve` back to `true`
reaches it within a day, unless `cooldownMin` is longer or the rule is switched off.

### Rule settings

| Setting | What it does | Default | Allowed |
| --- | --- | --- | --- |
| `count` | How many of the same error open an alert. | 5 | 1 to 1,000,000 |
| `windowMin` | The period for `count`, in minutes. | 5 | 1 to 1,440 |
| `cooldownMin` | The time before the first reminder email, in minutes, and the least time between later ones. See [Reminders](/flarebell/alerts/#reminders). | 30 | 1 to 10,080 |
| `resolveAfterMin` | Minutes without an error before the alert resolves itself. | 30 | 1 to 10,080 |
| `autoResolve` | Set to `false` to keep alerts open until a person resolves them. `resolveAfterMin` then ends nothing. See [How an alert ends](/flarebell/alerts/#how-an-alert-ends). | `true` | `true` or `false` |
| `hourlyCap` | The most alert emails one person gets in an hour. Extra alerts are held back and replaced by one summary email. | 20 | 1 to 1,000 |
| `enabled` | Set to `false` to switch the rule off. No alert opens or reminds. With the app's own rule off, the Apps list and the app's page say alerts are switched off; if a route rule is still on, the page says only some routes alert. | `true` | `true` or `false` |
| `routePattern` | The routes the rule covers: a path starting with `/`, optionally ending in `*`. `null` means every route. | `null` | Starts with `/` |

The rules go by when errors happened, not when they arrived, so errors sent late still open
an alert. Such an alert stays open for `resolveAfterMin` from when it opened.

A service can have one rule per `routePattern`. When several rules match a route, the most
specific one wins: a pattern that is exactly the route, then the longest pattern ending in `*`,
and a rule with no pattern last. A route that no
rule matches uses the default rule.

Only the `production` environment sends emails unless the app lists others. An error in
another environment is still recorded and shows on the alerts page, but sends no email.
