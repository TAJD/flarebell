---
title: The emails
description: What each email from Flarebell means.
---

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
