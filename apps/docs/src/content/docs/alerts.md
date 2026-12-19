---
title: Alerts and rules
description: When an alert opens, what each Flarebell email means, and how to acknowledge or resolve an alert.
---

An alert is one email-worthy problem: a group of errors with the same fingerprint, in one
app and one environment. Errors are grouped by their error type, message, route and, when
the stack has `at` lines, its top frame. An app can also set its own `fingerprint`.
Flarebell emails the team once when the alert opens, not once per error.

All alerts are on `https://flarebell.example.com/admin/alerts`. The page lists open
alerts first, then resolved ones, and you can filter by app. Times are in UTC.

## Rules

A rule says when an alert opens, how often it reminds, and when it ends. An app with no rule
uses the default rule:

- Open an alert after **5** errors in **5** minutes.
- Re-send at most every **30** minutes while it keeps failing.
- Resolve it after **30** minutes without an error.
- Send each person at most **20** alert emails an hour.

The form's **When to alert** setting chooses between the default and a rule that alerts on
the first error. Anything else needs the [admin API](/flarebell/connect/#use-the-admin-api-instead-of-the-form).
Services and rules are cached, so a change takes a minute or two.

### Rule settings

| Setting | What it does | Default | Allowed |
| --- | --- | --- | --- |
| `count` | How many of the same error open an alert. | 5 | 1 to 1,000,000 |
| `windowMin` | The period for `count`, in minutes. | 5 | 1 to 1,440 |
| `cooldownMin` | The least time between reminder emails, in minutes. A reminder is only sent if more errors arrived since the last email. | 30 | 1 to 10,080 |
| `resolveAfterMin` | Minutes without an error before the alert resolves itself. | 30 | 1 to 10,080 |
| `hourlyCap` | The most alert emails one person gets in an hour. Extra alerts are held back and replaced by one summary email. | 20 | 1 to 1,000 |
| `enabled` | Set to `false` to switch the rule off. No alert opens or reminds. | `true` | `true` or `false` |
| `routePattern` | The routes the rule covers: a path starting with `/`, optionally ending in `*`. `null` means every route. | `null` | Starts with `/` |

A service can have one rule per `routePattern`. When several rules match a route, the most
specific one wins: the longest pattern, and a rule with no pattern last. A route that no
rule matches uses the default rule.

Only the `production` environment sends emails unless the app lists others. An error in
another environment is still recorded and shows on the alerts page, but sends no email.

## What each email means

Every subject starts with `[flarebell]`. For an environment other than `production`, the
app name is followed by the environment in parentheses.

| Email | Subject starts with | Meaning |
| --- | --- | --- |
| New alert | The app and the problem, such as `my-api: TypeError in GET /orders/:id` | The rule's limit was reached. The email gives the error count, when it began, the version it was first seen on, and the top of the stack. |
| Still failing | `still firing, ×12:` | The alert is open, more errors arrived, and the cooldown has passed. The number is the errors so far. |
| Back again | `regressed:` | The alert was resolved and the error is failing again. |
| Resolved | `resolved:` | No error for the resolve time, so the alert ended. It gives the total errors and the first and last time. |
| Over your hourly limit | `N more alerts over your hourly limit` | You reached `hourlyCap`. This one email lists the alerts it replaces. |
| Confirm alerts | `confirm alerts for <team>` | Sent when someone is added to a team. They get no alerts until they select **Confirm my address**. The link works for 7 days. |
| Test alert | `Test alert for <app>` | Sent by **Send a test email** on the app's page. Nothing is wrong with the app. |
| Internal error | `internal error in <place>:` | Flarebell itself failed. Only the `OPERATOR_EMAIL` address gets it. |

Alert emails have a **See the alert** button. It opens the alert's page, which shows the
state, the counts, the saved error and stack, the emails sent and who acknowledged or
resolved it.

## Acknowledge and mark as resolved

Open an alert from the alerts page. If it is open or back again, you can:

- **Acknowledge.** Stops the reminder emails. The alert still resolves by itself when the
  error stops, and sends the usual resolved email.
- **Mark as resolved.** Ends the alert now without sending an email. If the error comes
  back and reaches the rule's limit again, a "back again" email is sent.

Marking an acknowledged alert as resolved works too. The page records who did it and when.
