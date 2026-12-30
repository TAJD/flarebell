---
title: Admin API
description: Create teams and apps, add rules and manage integration keys with scripts.
---

The commands below call the admin API with the service token from
[step 5 of Deploy](/flarebell/deploy/#5-protect-the-admin-api-with-access). Set these first.
Alternatively, sign in through a browser and use any HTTP client that sends your Access
cookie.

```bash
export FB=https://flarebell.example.com/admin
export CF_ACCESS_CLIENT_ID=<Client ID>
export CF_ACCESS_CLIENT_SECRET=<Client Secret>
```

Create a team. The response has an `id`; set `TEAM_ID` to it:

```bash
curl -X POST "$FB/teams" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name": "Platform"}'
```

Add a member, which you can also do [in the dashboard](/flarebell/connect/#change-who-gets-alerts).
The response has a `confirmation` field: if it says `"sent": false`, read its
`error`. To send a new link, `PATCH` the member with an empty body `{}`, at most once a minute.
If the address is confirmed on another team, there is no link: `verifiedAt` is set at once, and the
response has a `welcome` field instead, which says if the email that tells them was sent.
A member's address can't be changed: see
[how to change it safely](/flarebell/connect/#change-who-gets-alerts).

```bash
curl -X POST "$FB/teams/$TEAM_ID/members" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"email": "oncall@example.com"}'
```

Register the service. `name` must match the `service` option in the app's middleware, though capitals don't matter.
Events from an unregistered name are dropped, and the name is listed under **Not connected
yet** on the Apps list. Only the `production` environment alerts unless you list others in
`alertEnvironments`. Set `SERVICE_ID` to the returned `id`:

```bash
curl -X POST "$FB/services" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"my-api\", \"teamId\": \"$TEAM_ID\"}"
```

Optionally add a rule. Without one, a service uses the default rule described in
[Alert settings](/flarebell/alert-settings/#rules). This one alerts on the first error:

```bash
curl -X POST "$FB/services/$SERVICE_ID/rules" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"count": 1}'
```

The rule fields are listed in [Alert settings](/flarebell/alert-settings/#rule-settings).

For an app outside Cloudflare, `POST` `{"environment": "production"}` to
`$FB/services/$SERVICE_ID/integrations`, then `POST` `{"publicKey": "<PEM text>"}` to
`$FB/services/$SERVICE_ID/integrations/<integration id>/keys`.

## Set an app's privacy level

`privacy` is `standard`, `masked` or `location`. See
[Keep less from each error](/flarebell/personal-data/#keep-less-from-each-error) for what each
one keeps. You can also send it when you register the service.

```bash
curl -X PATCH "$FB/services/$SERVICE_ID" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"privacy": "masked"}'
```

## Webhooks

[Webhooks](/flarebell/webhooks/) belong to a team. Add one with a `name` and an `https` address.
The response has its `secret`, which nothing returns again:

```bash
curl -X POST "$FB/teams/$TEAM_ID/webhooks" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name": "PagerDuty", "url": "https://pager.example.com/flarebell"}'
```

`GET` the same path to list them, with each one's host and latest result. `DELETE`
`$FB/teams/$TEAM_ID/webhooks/<webhook id>` removes one, and `POST` to
`$FB/teams/$TEAM_ID/webhooks/<webhook id>/test`, with a body of `{}`, sends a test.

To send error messages to an app's team's webhooks and to
[the API for tools and agents](/flarebell/agents/), `PATCH` the app with
`{"shareMessages": true}`. An integration key can't manage webhooks.

## Rotate a key or stop an integration

An integration holds up to two keys, so you can rotate without downtime: add the new key on
the setup page, deploy the app with it, then remove the old one with the
admin API:

```bash
curl -X DELETE "$FB/services/$SERVICE_ID/integrations/$INTEGRATION_ID/keys/<key id>" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
```

`SERVICE_ID` is in the setup page's address and `INTEGRATION_ID` is in its settings.

Disabling or deleting an integration, or removing its key, stops its tokens within about a
minute. To disable one, `PATCH $FB/services/$SERVICE_ID/integrations/$INTEGRATION_ID` with
`{"enabled": false}`.
