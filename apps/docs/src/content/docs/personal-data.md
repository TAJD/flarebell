---
title: Keep personal data out
description: What Flarebell removes from your errors, what it doesn't, and how to keep personal data out of them.
---

An error message or stack trace can hold personal data. Flarebell stores it, shows it on the
alerts pages and puts it in emails. It removes some things, but it can't recognise most personal
data, so the best protection is not to put it in the error.

## Put ids in error messages, not values

```ts
// Before: the alert holds a name and an email address.
throw new Error(`No basket for ${user.name} <${user.email}>`);

// After: you can still find the person in your own database.
throw new Error(`No basket for user ${user.id}`);
```

## What Flarebell removes

The [Hono middleware](/flarebell/send-hono/) and the [TypeScript client](/flarebell/send-typescript/)
remove these before anything leaves your app. Flarebell removes them again when an event arrives,
so this also covers apps that use neither.

| What | Becomes |
| --- | --- |
| Email addresses | `[email]` |
| Query strings in URLs and paths | Nothing |
| Card numbers: 13 to 19 digits that start with 2 to 6 and pass the card check digit test, unbroken or split by single spaces or hyphens | `[card]` |
| IP addresses, version 4 and 6 | `[ip]` |
| JSON Web Tokens, `Bearer` values, and keys that start like those of GitHub, npm, Stripe, Slack, GitLab, AWS (access key IDs), Flarebell and `sk-` keys | `[token]` |
| The values in a Postgres `Key (column)=(value)` message | `Key (column)=([value])` |
| `Authorization`, `Cookie` and other sign-in headers | Left out |

They are removed from the error message, the stack trace, the path and the headers. The error's
name, a `route` and your own `fingerprint` are kept as you send them, apart from a route's query
string.

A version number with four parts on its own, such as `2.1.0.0`, looks like an IP address and is
removed too. One after a product name, such as `Chrome/120.0.0.0`, is kept.

## What Flarebell doesn't remove

Names, postal addresses, phone numbers, dates of birth, national ID numbers, passwords, any other
key or token, quoted values and ids all stay as they are.

## Where personal data usually comes from

- **Database errors.** A constraint error can quote the row. Flarebell removes the values from a
  Postgres `Key (...)=(...)` line, but not from `Failing row contains (...)` or from other
  databases' messages.
- **Validation errors** that print the input they refused.
- **HTTP client errors** that print the response body, or the request with its headers.
- **Elixir.** Errors such as `FunctionClauseError` and `MatchError` print the values involved, and
  a stack trace can show a function's arguments.
- **Python.** A traceback includes lines of your source code, and some tools add each frame's
  local variables.

Catch these errors and report a message of your own.

## Keep less from each error

Each app has a privacy level. Set it under **Privacy** on the app's page, or with the
[admin API](/flarebell/admin-api/#set-an-apps-privacy-level). New apps start at **Standard**.

| | Standard | Masked | Type and location only |
| --- | --- | --- | --- |
| Message | Kept | Ids, numbers and quoted text replaced | Left out |
| Stack | Kept | Frames kept, other lines masked like the message | Frames only |
| Path | Kept | Ids replaced with `:id` | Ids replaced with `:id` |
| Request headers | Kept | Left out | Left out |

What [Flarebell removes](#what-flarebell-removes) is removed at every level.

Masked can't recognise a name that isn't in quotes, and it matches quoted text within one line
only. If that isn't enough, choose **Type and location only**.

A frame is a line that only says where the code was: a JavaScript `at ...` line or its Firefox
and Safari form, a Python `File "...", line 12` line, and an Elixir or Erlang line that ends in a
function and the number of arguments it takes, such as `MyApp.Orders.total/1`. A stack frame in
another language doesn't count, so **Type and location only** leaves it out.

At **Masked** and **Type and location only**, a stack line that repeats part of the message is
left out, even if it looks like a frame. An error whose message is over 2,048 bytes keeps no
stack at those levels, because the rest of the message can't be told apart from it.

The level changes what Flarebell queues, stores and emails. Your app still sends the whole error.
The error's name, `route` and your own `fingerprint` are kept at every level, and alerts group the
same way at every level, so changing it doesn't open alerts again. A change applies to new errors
within about a minute. Details already stored or emailed stay until they expire.

If Flarebell can't read an app's settings when an error arrives, it keeps only the type and
location.

## Webhooks and API answers are copies too

A [webhook](/flarebell/webhooks/) is sent the error's name, and its message only if you turn on
**Include error messages in webhooks, tickets and the API** for the app. The same goes for
[tools and agents](/flarebell/agents/) that use the API, which can also read stack frames. The message is text from your app's errors:
whatever receives it should treat it as untrusted. What the receiver keeps, Flarebell can't
delete.

## Emails are copies

An alert email holds the error message and part of the stack trace. Flarebell can't delete an
email it has sent, so it stays in people's mailboxes after Flarebell has
[deleted its own copy](/flarebell/alerts/#how-long-error-details-are-kept).
