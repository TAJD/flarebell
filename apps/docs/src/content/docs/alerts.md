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

- **Acknowledge.** Stops the reminder emails. The alert still resolves by itself when the
  error stops, and sends the usual resolved email.
- **Mark as resolved.** Ends the alert now without sending an email. If the error comes
  back and reaches the rule's limit again, a "back again" email is sent.

Marking an acknowledged alert as resolved works too. The page records who did it and when.
