---
title: Review alerts
description: See every alert, and acknowledge or resolve one.
---

An alert is one email-worthy problem: a group of errors with the same fingerprint, in one
app and one environment. Errors are grouped by their error type, message, route and, when
the stack has `at` lines, its top frame. An app can also set its own `fingerprint`.
Flarebell emails the team once when the alert opens, not once per error.

Later emails about the same alert, such as reminders and "resolved", join the first one in a
single conversation, if your mail app supports it. Two alerts with the same title stay apart.
This has been tried in Outlook and Gmail. Other mail apps may show each email separately.

All alerts are on `https://flarebell.example.com/admin/alerts`. The page lists open
alerts first, then resolved ones, and you can filter by app. Times are in UTC.

An alert's error count starts again each time it opens, as in its emails. Its own page shows the
current numbers, and the total since it was first seen when that differs. The list can be a few
minutes behind.

## Acknowledge and mark as resolved

Open an alert from the alerts page. If it is open or back again, you can:

- **Acknowledge.** Makes [reminders](#reminders) come less often. It doesn't change
  [how the alert ends](#how-an-alert-ends).
- **Mark as resolved.** Ends the alert now without sending an email. If the error comes
  back and reaches the rule's limit again, a "back again" email is sent.

Marking an acknowledged alert as resolved works too. The page records who did it and when.

## How an alert ends

An alert resolves itself after a time without errors, 30 minutes by default, and sends a
"resolved" email.

To keep alerts open until a person marks them as resolved, set `autoResolve` to `false` in the
[rule](/flarebell/alert-settings/). Such an alert stays open however long it is quiet, and sends
no "resolved" email.

A resolved alert says how it ended: **Resolved by** and the person's name, or **Went quiet**.
Alerts resolved before this was recorded just say **Resolved**.

## Reminders

While errors keep arriving, Flarebell emails the team again, less and less often. An open alert
with no new errors gets one reminder a day.

| Alert | Time before each reminder |
| --- | --- |
| Not acknowledged | 30 minutes, then 1, 2 and 5 hours, then every 5 hours |
| Acknowledged | 1 hour after acknowledging, then 2, 5 and 24 hours, then every 24 hours |

- The times above are for alerts with new errors since the last email, or since the alert was
  acknowledged.
- Without new errors, a reminder is sent 24 hours after the last email or acknowledgement,
  acknowledged or not, until the alert is resolved.
- If the errors stopped for longer than the current gap, the next one sends a reminder straight
  away.
- The gaps start again when an alert comes back or is acknowledged.
- A rule's `cooldownMin` (30 by default) is the time before the first reminder of an alert that
  isn't acknowledged. No later gap is shorter than it, the daily one included.
- [`hourlyCap`](/flarebell/alert-settings/) still applies, and environments that don't send email
  get no reminders.

## How long error details are kept

Flarebell keeps a sample of some errors: the message, the stack trace and what else the app
sent. It also keeps each alert's last message and stack trace for its emails. Any of these may
hold personal data.

- An open or acknowledged alert keeps its details until 30 days after it is resolved. That is
  the sample on its page and the last message and stack trace.
- Every other sample is deleted 30 days after it is saved. That includes errors that never
  became an alert.
- An alert that never opened loses its last message and stack trace 30 minutes after its last
  error.

The sample on an alert's page is taken when the alert opens or comes back. If it can't be
saved then, a later error saves one.

## When email or the database fails

If an alert email can't be sent for about 15 minutes, Flarebell stops retrying it and sends
one **catch-up email** once email works again. It lists every alert you missed, how each one
stands now, and the time Flarebell couldn't email you. Until then the alert's page says
**Waiting to be sent**, and you get no other email about that alert. A list longer than 50
alerts shows the newest 50 and says how many more there are.

- Flarebell tries the catch-up every 5 minutes for 7 days. For an address that can't receive
  email, it tries once an hour and gives up after 24 hours.
- Someone removed from the team in the meantime gets nothing.
- If the database is down, errors are kept and retried for up to a day. After it returns, an
  alert can take up to an hour to open.
- On Workers Free, Cloudflare deletes a queued message after 24 hours. Each message being
  retried uses about 30 queue operations over a day, so about 300 of them use most of the
  daily limit of 10,000.
