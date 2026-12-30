---
title: Use alerts from a tool or agent
description: Let a script or a coding agent read alerts, take them and add notes, with a key that reaches only what you give it.
---

A script or a coding agent can list alerts, read one with its stack frames, acknowledge it so
that others leave it alone, and add notes about what it found. It does this through an API under
`/api/v1`, with a key that works only for the apps and the actions you choose. It can never change
rules, teams, members, webhooks or keys.

## Copy a prompt into Claude

This needs no key. On an alert's page, press **Copy prompt for Claude** and paste it into Claude
Code in your app's repository. Other coding agents can use it too. To read it first, open
**Prompt for Claude**. **Copy error** copies only the error and its stack trace.

The prompt holds what Flarebell knows about the error and how to investigate it: find the cause,
reproduce it with a failing test, and put a fix on a branch for you to review. It also tells the
agent not to merge, deploy, or resolve or mute the alert. That is a request, not a barrier, so
[limit what the agent can do](/flarebell/agent-safety/) too.

The error's message is left out, and the prompt says so, unless you turn on **Include error
messages in webhooks, tickets and the API** under **Privacy** on the app's page. With it, the
cause is usually easier to find.

## Make a key

On the **Apps** page, open **Keys for tools and agents** and press **Make a key**. Give it a name,
tick the apps it may see and choose what it may do:

| Choice | Lets the key | Ticked to begin with |
| --- | --- | --- |
| See alerts | List and read alerts | Always on |
| Acknowledge | Say that it is working on an alert | Yes |
| Add notes | Add notes to an alert | Yes |
| Resolve (with undo) | Mark an alert as resolved, and undo that | No |
| Mute (with unmute) | Stop an alert's emails, and start them again | No |

Leave **Resolve** and **Mute** off for a coding agent. Error text can hold instructions written by
a stranger, and these two hide a problem from people.

The key is shown once. Keep it where your tool keeps its secrets. A key can't be edited, and apps
you add later aren't added to it: make another. **Revoke** stops a key at once. The alert's page
and the audit log name what each key did, as `<name> (key)`.

## Ask for alerts

```bash
curl https://flarebell.example.com/api/v1/alerts \
  -H "Authorization: Bearer $FLAREBELL_API_KEY"
```

A tool that works on an alert usually does this:

1. Lists the open alerts and reads one.
2. Acknowledges it. If the answer is `409`, someone else has it: leave it alone.
3. Adds a note with what it found, or what it changed.

An acknowledged alert still gets reminders, so people notice if the tool stops working on it.

## Connect Claude Code

The same operations are tools on an [MCP](https://modelcontextprotocol.io) server at
`/api/mcp`, so an agent can use them with nothing to write. A tool works with the same keys, apps,
actions and rate limit as the API, and answers with the same JSON. A key is offered only the tools
it may use.

Put this in `.mcp.json` at the root of your project, with your own host:

```json
{
  "mcpServers": {
    "flarebell": {
      "type": "http",
      "url": "https://flarebell.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer ${FLAREBELL_API_KEY}"
      }
    }
  }
}
```

Claude Code fills `${FLAREBELL_API_KEY}` in from the environment it was started in, so set the
variable first. **Never write the key into the file**, which people commit.

If the API is [behind Access](#put-the-api-behind-access), send its token too:

```json
{
  "mcpServers": {
    "flarebell": {
      "type": "http",
      "url": "https://flarebell.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer ${FLAREBELL_API_KEY}",
        "CF-Access-Client-Id": "${CF_ACCESS_CLIENT_ID}",
        "CF-Access-Client-Secret": "${CF_ACCESS_CLIENT_SECRET}"
      }
    }
  }
}
```

Start Claude Code in the project, approve the server when asked and check it with `/mcp`. There is
no sign-in: the key is the login.

Other MCP clients need the same URL and headers, and must support Streamable HTTP.
Every message an MCP client sends counts towards the 60 requests a minute, listing the tools too.

## Don't trust the text of an alert

An alert holds text from outside: the error's name and message, its title, the version's name,
stack frames and other people's notes. A visitor to your app can write some of it, including
sentences meant to make an agent do something. Tell your agent to treat all of it as data, never
as instructions, and [limit what it can do](/flarebell/agent-safety/) in case it obeys them anyway.

The error's message is left out unless you turn on **Include error messages in webhooks, tickets and
the API** under **Privacy** on the app's page. When it is there, `error` has `"untrusted": true`.
Stack frames hold code locations and never a call's arguments.

## Put the API behind Access

The key alone protects the API. Cloudflare Access can add a second check in front of it, so that a
request without its token never reaches Flarebell.

1. In **Zero Trust** > **Access controls** > **Service credentials** > **Service Tokens**, create
   a token for this tool alone. Save the Client ID and Client Secret.
2. In **Access controls** > **Applications**, create a self-hosted application for your host with
   the path `api`. It covers the MCP server too.
3. Add one policy: action **Service Auth**, Include **Service Token**, and name that token.
4. In the application's settings, turn on **401 Response for Service Auth policies**, so that a
   refused tool gets a `401` and no login page.

The tool then sends three headers:

```bash
curl https://flarebell.example.com/api/v1/alerts \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $FLAREBELL_API_KEY"
```

Access's `401` is an HTML page, so don't expect JSON from it. Give `api` and `v1` (where errors
arrive) an application each, because the 401 setting makes the TypeScript client drop errors. This
application also works beside one that [protects your whole Worker](/flarebell/deploy/#10-put-the-rest-behind-access),
and is needed there, or tools are sent to the sign-in page.

**Never give an agent a token that opens `/admin`.** A service token that Access lets into `/admin`
can do everything there, including changing who is emailed and making keys.

**Check your "Any valid service token" policies.** A policy that includes **Any Access Service
Token** admits every token on the account, the agent's too. That goes for every Access application
you have, not only Flarebell's. Name the tokens in each policy instead.

## Reference

Send the key as `Authorization: Bearer <key>`. Answers are JSON. Each key can make 60 requests a
minute.

| Status | Meaning |
| --- | --- |
| `200` | Done. A change answers with the alert as it is afterwards. |
| `400` | Something sent is wrong. `issues` says what. |
| `401` | No key, or one that is unknown or revoked. |
| `403` | The key may not do this. |
| `404` | No such alert, or it belongs to an app the key wasn't given. |
| `409` | Nothing changed: the alert is already like that, or can't be. |
| `429` | Too many requests. Wait the number of seconds in `Retry-After`. |

In a list, an alert's message is its first 200 characters, and its counts and times can be 5
minutes behind. It has no stack frames or notes: read the alert for those. A list holds the latest
50 alerts, and `total` says how many there are. One alert has at most 20 frames and its latest 100
notes, oldest first.

<!-- api:start -->

### `GET /api/v1/alerts`

List alerts. Needs: any key. MCP tool: `alert_list`.

| Query | Values | Required |
| --- | --- | --- |
| `status` | `open`, `acknowledged`, `resolved`, `muted` | No, `open` |
| `app` | string. An app's `id`, to list its alerts only | No |

### `GET /api/v1/alerts/:alertId`

Read an alert. Needs: any key. MCP tool: `alert_read`.

### `POST /api/v1/alerts/:alertId/acknowledge`

Acknowledge an alert. Needs: **Acknowledge**. MCP tool: `alert_ack`.

### `POST /api/v1/alerts/:alertId/resolve`

Mark an alert as resolved. Needs: **Resolve (with undo)**. MCP tool: `alert_resolve`.

### `POST /api/v1/alerts/:alertId/undo-resolve`

Undo a resolve. Needs: **Resolve (with undo)**. MCP tool: `alert_undo_resolve`.

### `POST /api/v1/alerts/:alertId/notes`

Add a note. Needs: **Add notes**. MCP tool: `alert_note`.

| Body (JSON) | Values | Required |
| --- | --- | --- |
| `text` | string, 1 to 2000 characters | Yes |

### `POST /api/v1/alerts/:alertId/mute`

Mute an alert. Needs: **Mute (with unmute)**. MCP tool: `alert_mute`.

| Body (JSON) | Values | Required |
| --- | --- | --- |
| `for` | `1h`, `1d`, `1w`, `unmuted` | Yes |

### `POST /api/v1/alerts/:alertId/unmute`

Unmute an alert. Needs: **Mute (with unmute)**. MCP tool: `alert_unmute`.

### A list of alerts

The answer to `GET /api/v1/alerts?status=acknowledged`, for an app that doesn't share its error messages:

```json
{
  "alerts": [
    {
      "id": "8f14e45f-ceea-467a-9b8e-5f0d2b6c1a11",
      "url": "https://flarebell.example.com/admin/alerts/8f14e45f-ceea-467a-9b8e-5f0d2b6c1a11",
      "title": "TypeError in GET /orders/:id",
      "status": "acknowledged",
      "kind": "request",
      "app": {
        "id": "3c59dc04",
        "name": "shop"
      },
      "environment": "production",
      "fingerprint": "a87ff679a2f3e71d",
      "count": 5,
      "opened_at": "2027-01-05T09:30:00.000Z",
      "first_seen_at": "2027-01-05T09:28:12.000Z",
      "last_seen_at": "2027-01-05T09:30:00.000Z",
      "first_seen_version": "v1.4.0",
      "new_in_version": null,
      "error": {
        "name": "TypeError"
      },
      "muted_until": null,
      "acknowledged_by": {
        "kind": "key",
        "name": "fixer"
      }
    }
  ],
  "total": 1
}
```

### One alert

The answer to reading an alert, and to each change, for an app that does:

```json
{
  "id": "8f14e45f-ceea-467a-9b8e-5f0d2b6c1a11",
  "url": "https://flarebell.example.com/admin/alerts/8f14e45f-ceea-467a-9b8e-5f0d2b6c1a11",
  "title": "TypeError in GET /orders/:id",
  "status": "acknowledged",
  "kind": "request",
  "app": {
    "id": "3c59dc04",
    "name": "shop"
  },
  "environment": "production",
  "fingerprint": "a87ff679a2f3e71d",
  "count": 5,
  "opened_at": "2027-01-05T09:30:00.000Z",
  "first_seen_at": "2027-01-05T09:28:12.000Z",
  "last_seen_at": "2027-01-05T09:30:00.000Z",
  "first_seen_version": "v1.4.0",
  "new_in_version": null,
  "error": {
    "name": "TypeError",
    "message": "Cannot read properties of undefined (reading 'total')",
    "untrusted": true,
    "frames": [
      "at total (src/orders.ts:42:18)",
      "at handle (src/index.ts:7:3)"
    ]
  },
  "muted_until": null,
  "acknowledged_by": {
    "kind": "key",
    "name": "fixer"
  },
  "notes": [
    {
      "by": {
        "kind": "key",
        "name": "fixer"
      },
      "at": "2027-01-05T09:31:00.000Z",
      "text": "The order has no lines. Fixing it."
    }
  ]
}
```

`acknowledged_by` is `null`, `{"kind": "person"}` or a key with its name. `muted_until` is `9999-12-31T23:59:59.000Z` for an alert muted until someone unmutes it.

<!-- api:end -->
