---
title: Review alerts
description: See every alert, and acknowledge or resolve one.
---

An alert is one email-worthy problem: a group of errors with the same fingerprint, in one
app and one environment. Errors are grouped by their error type, message, route and, when
the stack has `at` lines, its top frame. An app can also set its own `fingerprint`.
Flarebell emails the team once when the alert opens, not once per error.

All alerts are on `https://flarebell.example.com/admin/alerts`. The page lists open
alerts first, then resolved ones, and you can filter by app. Times are in UTC.

## Acknowledge and mark as resolved

Open an alert from the alerts page. If it is open or back again, you can:

- **Acknowledge.** Makes [reminders](#reminders) come less often. The alert still resolves by itself when the
  error stops, and sends the usual resolved email.
- **Mark as resolved.** Ends the alert now without sending an email. If the error comes
  back and reaches the rule's limit again, a "back again" email is sent.

Marking an acknowledged alert as resolved works too. The page records who did it and when.

## Reminders

While errors keep arriving, Flarebell emails the team again, less and less often.

| Alert | Time before each reminder |
| --- | --- |
| Not acknowledged | 30 minutes, then 1, 2 and 5 hours, then every 5 hours |
| Acknowledged | 1 hour after acknowledging, then 2, 5 and 24 hours, then every 24 hours |

- A reminder is only sent if new errors arrived since the last email, or since the alert was
  acknowledged.
- If the errors stopped for longer than the current gap, the next one sends a reminder straight
  away.
- The gaps start again when an alert comes back or is acknowledged.
- A rule's `cooldownMin` (30 by default) is the time before the first reminder of an alert that
  isn't acknowledged. No later gap is shorter than it.
- [`hourlyCap`](/flarebell/alert-settings/) still applies, and environments that don't send email
  get no reminders.
