---
title: Upgrade notes
description: What's new in each version, and what you must do when you upgrade.
---

Read the section for every version between yours and the one you're moving to, then follow
[Upgrade or go back](/flarebell/deploy/#upgrade-or-go-back).

## v0.2.0

**What's new:**

- **You must change your config.** Copy the `[triggers]` block, `max_retries = 30` on both
  queue consumers and `max_batch_size = 1` on the `notifications` consumer from
  `wrangler.toml` into your `wrangler.production.toml`, and apply the migrations before
  deploying. Without the schedule, missed alerts are never sent, and later emails about the
  same alert, including "resolved", are held back for up to 7 days.
- Alert emails that can't be sent now go out later as one catch-up email, and errors are
  retried for up to a day instead of being lost after a few minutes.
- An error that arrives late, such as from a slow clock or a saved-up backlog, now opens an
  alert. An alert resolved before you upgrade may reopen once if older errors arrive late.

- Reminder emails now get further apart, and carry on after an alert is acknowledged, less
  often. Alerts already acknowledged send a reminder if new errors arrive after you upgrade.
- Someone who confirms their address now gets one email listing the team's open alerts.
- The operator email about an alert that reached nobody has a new subject, names the app and links to it. Update any mail rule that matched the old internal error.
- An app whose alerts are switched off now says so, instead of showing the default.
- The Apps list and each app's page say when nobody gets alerts.
- The alerts page says when nobody was emailed about an alert, and why.
- Emails have new subjects and a new layout. Subjects no longer start with `[flarebell]`.

**What you must do:** if you have mail rules that look for `[flarebell]`, match the sender's
address instead. Otherwise nothing.

## v0.1.1

**What's new:** nothing changes in the Worker. This release only changes how releases are
built.

**What you must do:** nothing.

## v0.1.0

**What's new:** the first numbered release.

**What you must do:** nothing.
