---
title: The emails
description: What each email from Flarebell means.
---

Every email about one alert has the same subject, such as
`my-api: TypeError in GET /orders/:id`, so that mail apps can group them. The preview text
beside the subject starts with what happened: New, Still failing, Still open, Back again or Resolved. For
an environment other than `production`, the app name is followed by the environment in
parentheses.

Every email comes from `alerts@` plus your Flarebell host (or `EMAIL_FROM`), with the name
Flarebell. Use that address in mail rules.

## Alert emails

| Email | Meaning |
| --- | --- |
| New alert | The rule's limit was reached. |
| Still failing | The alert is open or acknowledged, more errors arrived, and the [reminder gap](/flarebell/alerts/#reminders) has passed. It says who acknowledged it and when the next one can come. |
| Still open | The alert is open or acknowledged and no new errors have arrived, a day after the last email or acknowledgement, and it won't resolve itself within another day. It says when the last error was and who acknowledged it, if anyone did. See [Reminders](/flarebell/alerts/#reminders). |
| Back again | The alert was resolved and the error is failing again. |
| Resolved | No error for the resolve time, so the alert ended. It gives the total errors and the first and last time. |

A new alert email says under the message if the error is
[new in a version](/flarebell/alerts/#new-in-a-version) of your app.

An alert email shows the error message, how many errors and since when, a **See the alert**
button, the top of the stack, and then
[why you got it](/flarebell/alerts/#why-you-got-an-email):

![A new alert email from Flarebell for my-api. A yellow header holds the Flarebell bell and name, and the alert's title in red. Below it are the error message, how many errors and since when, when and on which version the error was first seen, a red See the alert button, the top of the stack trace, and a last line that says which team it was sent to.](/flarebell/alert-email.png)

The bell is an image that loads from your `PUBLIC_URL`. If a mail app blocks images, the name
beside it still shows.

The plain-text version reads like this:

```text
Subject: my-api: TypeError in GET /orders/:id

TypeError in GET /orders/:id
New in my-api

Cannot read properties of undefined (reading 'total')

5 errors since 09:41 UTC on 15 Jan 2026.
First seen 09:41 UTC on 15 Jan 2026 on version v1.2.3 (0f4c9a1e-3b7d-4c52-9a1e-6d2f8b0c7e11).

See the alert: https://flarebell.example.com/admin/alerts/<alert id>

TypeError: Cannot read properties of undefined (reading 'total')
  at calculateTotal (src/orders.ts:42:18)
  at handler (src/orders.ts:17:9)
```

The resolved email has no error message or stack. The
button opens the alert's page, which shows the state, the counts, the saved error and stack,
the emails sent and who acknowledged or resolved it.

## Other emails

| Subject starts with | Meaning |
| --- | --- |
| **N more alerts, over your hourly limit** | You reached `hourlyCap`. This one email links to each alert it replaces and says how it stands now. |
| **N alerts you missed while we couldn't email you** | Alert emails that failed, in one email, once email works again. See [When email or the database fails](/flarebell/alerts/#when-email-or-the-database-fails). |
| **Confirm your alerts for \<team\>** | Sent when someone is added to a team. They get no alerts until they select **Confirm my address**. The link works for 7 days. |
| **N alerts are already open for \<team\>** | Sent once, when someone confirms their address while the team has open alerts. It links to each one and says how it stands. |
| **Test alert for \<app\>** | Sent by **Send a test email** on the app's page. Nothing is wrong with the app. |
| **Nobody was emailed about an alert in \<app\>** | No one on the app's team has confirmed their address, so the alert reached nobody. **See who gets alerts** opens the app's page. Only the `OPERATOR_EMAIL` address gets it. |
| **Flarebell hit an error in \<place\>:** | Flarebell itself failed. Sent once, when it starts. Only the `OPERATOR_EMAIL` address gets it. See [What the operator is emailed](/flarebell/alerts/#what-the-operator-is-emailed). |
| **Flarebell's error in \<place\> is over:** | That error has stopped, and how long it lasted. Only the `OPERATOR_EMAIL` address gets it. |
| **Flarebell can send email again** | Email didn't work for a while, and when. Only the `OPERATOR_EMAIL` address gets it. |
