---
title: Review alerts
description: See every alert, and acknowledge, resolve or mute one.
---

An alert is one email-worthy problem: a group of errors with the same fingerprint, in one
app and one environment. Errors are grouped by their error type, message, route and, when
the stack has `at` lines, its top frame. An app can also set its own `fingerprint`.
[Browser errors](/flarebell/send-browser/#how-browser-errors-are-grouped) are grouped differently.
Flarebell emails the team once when the alert opens, not once per error.

[The app's rule](/flarebell/alert-settings/#rules) says when an alert opens, except for
[a new app's first error](/flarebell/alert-settings/#a-new-apps-first-error).

Later emails about the same alert, such as reminders and "resolved", join the first one in a
single conversation, if your mail app supports it. Two alerts with the same title stay apart.
This has been tried in Outlook and Gmail. Other mail apps may show each email separately.

All alerts are on `https://flarebell.example.com/admin/alerts`, in four tabs:

- **To review**: alerts that are open or back again, and that nobody has picked up. The page
  opens here, and its heading counts these.
- **Acknowledged**: alerts someone has [acknowledged](#acknowledge-and-mark-as-resolved).
- **Resolved**: alerts that have [ended](#how-an-alert-ends).
- **Muted**: alerts someone has [muted](#mute), whatever their state. They are in no other tab.

You can filter by app, and by kind of error once an alert is for something other than a web
request. A filter applies to all four tabs and their counts.

Each row in the list shows the last error message, and how long ago the alert's last error was.

- A **yellow** row is failing now: its last error is within the rule's resolve time,
  `resolveAfterMin`, 30 minutes by default. It says **Failing now**.
- A **pale** row is quiet, and says for how long, or is resolved.

The list can be a few minutes behind, so it counts a resolve time under 10 minutes as 10.

## An alert's page

From the top, an alert's page shows:

- One sentence on how it stands, such as "Failing now. 312 errors in 25 minutes, the last one
  2 minutes ago."
- The buttons to [acknowledge, resolve](#acknowledge-and-mark-as-resolved) or [mute](#mute) it.
- The error message and stack trace.
- The app, the request and its status, the version it was first seen on, when it was first and
  last seen, and its fingerprint.
- [**What happened**](#notes-and-the-timeline): the alert's timeline and notes.

Under the first sentence, an alert can also say that its error is
[new in a version](#new-in-a-version).

An alert's error count starts again each time it opens, as in its emails. Its page shows the
current numbers, and the total since it was first seen when that differs. Times are in UTC.

## New in a version

When your app [sends a version](/flarebell/send-other/#send-a-version) with its errors, the
alert's page and its first email can say that the error is new in one:

> New in v1.2.3. Flarebell first heard from this version 4 minutes before this error.

It says so when all of these are true:

- It's the first time Flarebell has seen the error, and the errors that arrived together then
  were all from that version.
- Flarebell already knew an older version of the app in that environment. The first version it
  hears from marks nothing.
- That version is the newest one it knows.
- It first heard from the version less than 24 hours before the error.

If the same error later arrives from an older version, the mark goes, because the new version
didn't bring it. An email already sent isn't corrected.

What it can't know:

- Flarebell learns of a version from its first error, not from your deploy. It doesn't know when
  a version went live.
- Which version is older comes from each version's `timestamp`, which the Hono middleware sends.
  Without one, Flarebell goes by which it heard from first. An old version that had never sent an
  error then looks new when it first does.
- A [browser error](/flarebell/send-browser/) carries the version of the server that passed it
  on, not of the page that failed, which can be older.
- Flarebell remembers up to 200 versions for each app and environment, and records no more until
  [old ones are deleted](#how-long-alerts-are-kept).

## Notes and the timeline

**What happened** on an alert's page lists, newest first:

- when the alert opened, came back, and went quiet and resolved by itself,
- the emails and [webhooks](/flarebell/webhooks/) sent about it. Open a line to see who and
  what got each one, and whether it was sent. Reminders in a row are one line.
- who acknowledged, resolved, muted or unmuted it, and who undid a resolve,
- notes.

Write a note, such as "rolled back to v1.2.2", in the box under **What happened** and press
**Add note**. A note is plain text of up to 2,000 characters, and can't be edited or deleted.
It stays when the alert resolves and comes back, so the next person to see the error can read
it. The page shows the latest 100 notes.

Anyone who can sign in can read the timeline and its notes. They are
[deleted with the alert](#how-long-alerts-are-kept), so keep anything secret out of them.

## Find an error in your own app

An alert's page shows its **Fingerprint**. If your app sends its own
[`fingerprint`](/flarebell/send-typescript/), this is your value, exactly as sent, so you can
search your app's logs or database for it. Keep personal data out of it, because it is stored as
sent. Otherwise it is the fingerprint Flarebell made for the alert.

An alert from before you upgraded shows Flarebell's until its error happens again.

## Acknowledge and mark as resolved

Open an alert from the alerts page. If it is open or back again, you can:

- **Acknowledge.** It means "I'm on it": [reminders](#reminders) come less often. It doesn't
  change [how the alert ends](#how-an-alert-ends).
- **Mark as resolved.** Ends the alert now without sending an email. If the error comes
  back and reaches the rule's limit again, a "back again" email is sent, unless the alert is
  [muted](#mute).

Marking an acknowledged alert as resolved works too. After you press a button you're back on the
list, which names the alert and links to it. Its page records who did it and when.

### Undo

After **Mark as resolved**, the message on the list has an **Undo** button. It puts the alert back
to open, back again or acknowledged, as it was before, and sends no email. Errors that arrived in
between are counted. The quiet time before it resolves itself starts again from when you press
**Undo**.

Undo does nothing if the error has already come back. An alert that resolved itself has no undo.

## Mute

Mute means "this isn't a problem": emails about that one alert stop. Use it for an error you know
is harmless. Open the alert, pick how long (1 hour, 1 day, 1 week, or until someone unmutes it)
and press **Mute**. You can mute an open, acknowledged or resolved alert.

- A muted alert sends no email of any kind, even if it resolves and comes back. It isn't in
  summaries, catch-up emails or what a new team member is told. Emails about it that were held
  back or waiting are dropped.
- It still counts errors, opens and resolves itself. Its row and its page say until when it is
  muted.
- **Unmute** ends it early.
- When the time is up, or you unmute it, the errors so far count as seen. If the alert is open
  or acknowledged, the next new error emails at once. With no new error, the daily reminder
  comes 24 hours later, unless [it's about to resolve itself](#reminders). If it is resolved, you hear of it when it comes back.
- Muting covers one alert. To silence a group of errors, set that group to never alert in the
  [alert settings](/flarebell/alert-settings/).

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
with no new errors gets one reminder a day, unless it's about to resolve itself.

| Alert | Time before each reminder |
| --- | --- |
| Not acknowledged | 30 minutes, then 1, 2 and 5 hours, then every 5 hours |
| Acknowledged | 1 hour after acknowledging, then 2, 5 and 24 hours, then every 24 hours |

- The times above are for alerts with new errors since the last email, or since the alert was
  acknowledged.
- Without new errors, a reminder is sent 24 hours after the last email or acknowledgement,
  acknowledged or not, until the alert is resolved.
- That reminder is skipped if the alert will
  [resolve itself](#how-an-alert-ends) within another 24 hours, so a job that fails every night
  isn't called **Still open** just before it fails again. The last reminder before this says when
  the alert resolves itself instead of when the next one comes. With `autoResolve` off, or a
  longer wait to resolve, the daily reminder is sent as above.
- If the errors stopped for longer than the current gap, the next one sends a reminder straight
  away.
- The gaps start again when an alert comes back or is acknowledged.
- A rule's `cooldownMin` (30 by default) is the time before the first reminder of an alert that
  isn't acknowledged. No later gap is shorter than it, the daily one included.
- [`hourlyCap`](/flarebell/alert-settings/) still applies, and environments that don't send email
  get no reminders.

## Why you got an email

The last line of every alert email says which team you got it for, with a link:

> You got this because you're on Shop team in Flarebell. Change who gets these alerts.

An email about several alerts, such as a summary or a catch-up email, names each of the teams.

The link opens the team's page, or the **Teams** page if there are several. You have to sign in, and
opening it changes nothing. To stop getting a team's alerts, remove your address there. If you can't
sign in to Flarebell, ask someone who can. To stop emails about one alert only, [mute it](#mute).

## What someone new to a team is emailed

Alerts that opened before someone joined aren't sent to them again one by one. They get one email
that lists the ones still open:

- **When they confirm their address,** if any alert is open. If they were waiting on several teams,
  the email covers them all.
- **When they're added and had [already confirmed](/flarebell/connect/#who-has-to-confirm)** for another
  team. This email always comes, because it also says which team they were added to, and its apps.

## How long error details are kept

Flarebell keeps a sample of some errors: the message, the stack trace and what else the app
sent. It also keeps each alert's last message and stack trace for its emails. Any of these may
hold personal data.

- An open or acknowledged alert keeps its details until 30 days after it is resolved. That is
  the sample on its page, the last message and stack trace, and the message in the list, which
  holds its first 200 characters.
- Every other sample is deleted 30 days after it is saved. That includes errors that never
  became an alert.
- An alert that never opened loses its last message and stack trace 30 minutes after its last
  error.
- An alert from before you upgraded shows no message in the list until it is next saved.

The sample on an alert's page is taken when the alert opens or comes back. If it can't be
saved then, a later error saves one.

## How long alerts are kept

Each night Flarebell permanently deletes its old records. Two settings in `[vars]` say how old:

| Setting | Default | What is deleted |
| --- | --- | --- |
| `INCIDENT_RETENTION_DAYS` | 180 | Alerts that are resolved, or never opened, with their timeline, notes and the record of their emails. An alert's age is counted from when its error was last seen or when it was resolved, whichever is later. The record of other emails, such as summaries and tests, goes at the same age. So do the [versions](#new-in-a-version) first heard from before then, but for the newest of each app and environment. |
| `AUDIT_RETENTION_DAYS` | 365 | The audit log: who changed what, and who acknowledged, resolved, muted or added a note to an alert. |

- Each is a whole number of days from 30 to 3653 (10 years). Left out or empty means the
  default. If either is anything else, nothing is deleted and
  [the operator is emailed](#what-the-operator-is-emailed).
- An open, acknowledged or muted alert is never deleted, however old.
- An alert resolved before you upgraded from v0.3.0 or earlier is counted only from when its
  error was last seen.
- **Lowering a setting permanently deletes the older records that night.**
- If an error returns after its alert was deleted, it opens as a new alert.
- The clean-up runs from 03:00 to 04:00 UTC and deletes up to 300 alerts a night. What is left
  goes on later nights.
- A longer period means a bigger D1 database, which can hold 500 MB on the Workers Free plan.
  It also means you keep personal data for longer: the email addresses of the people who were
  emailed, who made changes or wrote notes, the notes, and the titles of alerts.

How long an alert keeps its message and stack trace is
[a separate, shorter limit](#how-long-error-details-are-kept).

## When email or the database fails

While something is wrong with Flarebell itself, a red banner on every page of the dashboard says
what, since when and what it means. It goes once the problem is over. It appears when:

- **Flarebell can't send email.** The latest emails failed, and none has gone out since. One
  address that can't receive email doesn't count.
- **The database isn't answering.** Pages that need it can't be shown until it does.
- **Flarebell is behind with saving errors.** An error has waited 5 minutes or more to be saved.

**Status** in the menu shows the same three at any time, with when the last email went out, how
many alerts are waiting to be sent and how many error reports are waiting to be saved.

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

### What the operator is emailed

When something in Flarebell itself fails, the address in
[`OPERATOR_EMAIL`](/flarebell/deploy/#6-settings-migrations-and-deploy) gets two emails, however
long it lasts:

1. **Flarebell hit an error**, when it starts, with the error.
2. **Flarebell's error is over**, once it has stopped, with when it started, how long it lasted
   and where it happened.

- An error counts as over after 90 minutes without it, because a retry can be up to an hour after
  the last one. For the nightly clean-up it is 26 hours. An error that stops and starts within that
  time is still the same one, so it sends no more emails.
- Over means that it stopped happening. Flarebell can't tell whether the cause is fixed.
- Two different errors are two problems, with their own emails. The same error in several places
  is one.
- If email is what failed, there is only one, **Flarebell can send email again**, with when it
  didn't work. It comes once 30 minutes have passed since the last alert email that failed, and
  an email to the operator gets through. Until then, only the dashboard's banner says so.
- If the operator can't be emailed for a week after an error stops, Flarebell gives up on telling
  them about it.
