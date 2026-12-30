---
title: Troubleshooting
description: Fixes for emails that don't arrive, alerts that don't open, and apps that Flarebell doesn't hear from.
---

## Emails held in Microsoft 365 quarantine

If the recipient uses Microsoft 365, the first emails from Flarebell may be held in
quarantine. They don't show in any Outlook folder, not even Junk.

1. The recipient signs in at <https://security.microsoft.com/quarantine>, finds the message
   from `alerts@flarebell.example.com` and selects **Release**, or **Request release** if an
   admin has to approve it ([Microsoft's guide](https://learn.microsoft.com/en-us/defender-office-365/quarantine-end-user)).
2. Before you rely on alerts, ask a Microsoft 365 admin to allow the sending domain
   (`flarebell.example.com`) in the
   [Tenant Allow/Block List](https://learn.microsoft.com/en-us/defender-office-365/tenant-allow-block-list-email-spoof-configure).
   Otherwise alerts can be held in the same way. By default an allow entry expires 45 days
   after it was last used, so check it again if Flarebell has been quiet for a while.

"Delivered" in Cloudflare's email log only means the recipient's mail server accepted the
message, not that it reached the inbox.

## The confirmation email never arrives

Check Junk first, then quarantine (above).

If the setup page says the email could not be sent, the app is still connected. Fix the
cause, then press **Send a new link** beside the address on the setup page. The usual cause
is that the address is not a verified destination: on the Workers Free plan, a send to an
address you haven't verified fails with `E_RECIPIENT_PLAN_RESTRICTED`. Add the address as in
[step 4 of Deploy](/flarebell/deploy/#4-set-up-email).

The link works for 7 days. After that, the app's page and the team's page say **Their link has
expired**, and the person sees "This link no longer works". Press **Send a new link**.

You can send someone a new link once a minute. Each new link stops the one before it working, so
ask them to open the latest email.

## The test email never arrives

Check Junk and quarantine. On the setup page, the latest test lists each address as Sent or
Failed. Sent means the mail server accepted the email. If it says Failed, the reason is
shown, and the usual one is an address that isn't a verified destination (see above).

## Last heard from never appears

The app isn't reaching Flarebell, or reports under a name nobody registered.

1. Open the Apps list. A name under **Not connected yet** is one that sent errors Flarebell
   dropped. Select **Add this app**, or correct the `service` option to the registered
   name. Capitals don't matter, but spaces, hyphens, underscores and accents do.
2. Check the app's environment. The default is `production`.
3. Watch Flarebell's logs: `pnpm exec wrangler tail --config wrangler.production.toml`.

A Worker only shows a time once it reports an error. For an app outside Cloudflare, see
[the answers to `POST /v1/events`](/flarebell/send-other/#limits-and-answers).

## Nobody gets alerts

The Apps list and an app's page say **Nobody gets alerts** when no one on the app's team has
confirmed their address, so no alert can be emailed. Every app of that team is affected.

- If someone is waiting to confirm, ask them to open the link in their confirmation email.
  If it has expired or never arrived, open the team's page and press **Send a new link** beside
  their address. The old link then stops working.
- If no one is on the team, [add someone](/flarebell/connect/#change-who-gets-alerts).

## An error happened but no email came

Open the alert's page first. It says if **Nobody was emailed** because no one on the app's
team has confirmed their address, or if emails aren't sent for that environment.

- After [an app's first error](/flarebell/alert-settings/#a-new-apps-first-error), the default rule
  needs the same error 5 times in 5 minutes. Choose **On the first error** to alert at once, or see
  [Rule settings](/flarebell/alert-settings/#rule-settings).
- Only the `production` environment sends email unless the app lists others. The alert still
  shows on the alerts page.
- Each person gets at most 20 alert emails an hour. The alerts page marks held-back emails,
  and one summary email follows.
- Nobody on the team has confirmed yet. Alerts go only to confirmed addresses. Send a new
  link from the app's page.
- Rule changes take a minute or two to apply.

## The admin pages answer 401 after signing in

`ACCESS_AUD` must be the AUD tag of the application that covers `/admin`. If you have one for
`/admin` and one for the whole Worker, use the `/admin` one's.

## Someone can't open their confirmation link

If Flarebell is [behind Access](/flarebell/deploy/#10-put-the-rest-behind-access), they have to sign
in first. Add them to the policy of the application that protects the Worker.

## The admin pages answer 503

The Worker answers `503` on `/admin` until `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set. See
[step 5 of Deploy](/flarebell/deploy/#5-protect-the-admin-api-with-access) and
[step 6](/flarebell/deploy/#6-settings-migrations-and-deploy).

## An app's deploy fails after adding the binding

The `FLAREBELL` service binding needs the `flarebell` Worker to exist already. Deploy
Flarebell first, then the app.

## An app outside Cloudflare gets 403

Cloudflare's bot protection on your domain can stop an app's server before its request
reaches Flarebell. The errors are then lost, and nothing appears on the dashboard. Apps that
report through a service binding aren't affected.

Look at the response. Flarebell never answers `/v1/` with `403`.

If `/v1` is [behind Access](/flarebell/deploy/#10-put-the-rest-behind-access), first check the
service token: the app must send both headers, the token must not have expired, and the policy on
the `/v1` application must name it. A `302` to `cloudflareaccess.com` means that `/v1` has no
application of its own. [Renewing a token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#renew-service-tokens)
keeps its ID and secret, so the app needs no change.

Otherwise it is bot protection. A `403` with the header
`cf-mitigated: challenge` and an HTML body is a
[Cloudflare challenge](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/),
which a server can't solve. To test, run this **on the app's server**:

```bash
curl -i -X POST https://flarebell.example.com/v1/events
```

A JSON answer came from Flarebell. It doesn't prove that your app's own requests get
through, so check those too.

In the Cloudflare dashboard, open your domain's **Security** > **Analytics** > **Events**.
The **Service** field of the blocked request names the feature. Then pick a fix:

| Service | Fix | What it exposes |
| --- | --- | --- |
| Bot Fight Mode (Free plan) | It [can't be skipped by a custom rule](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/). Either turn it off, or add an [IP Access rule](https://developers.cloudflare.com/waf/tools/ip-access-rules/) (all plans) that allows the app server's fixed IP address. | Turning it off removes bot challenges from the whole domain. An allowed address [skips your custom rules, rate limits and other security checks](https://developers.cloudflare.com/waf/tools/ip-access-rules/actions/) too. |
| Super Bot Fight Mode (Pro and higher) | A [custom rule with the Skip action](https://developers.cloudflare.com/waf/custom-rules/skip/) for **All Super Bot Fight Mode rules**. | Anyone can reach the matching paths without bot checks. |
| Custom rules, managed rules, Browser Integrity Check or Security Level | A [Skip rule](https://developers.cloudflare.com/waf/custom-rules/skip/options/) (all plans) for that feature only. | Anyone can reach the matching paths without that check. |

Limit a Skip rule to Flarebell's reporting paths:

```txt
(http.host eq "flarebell.example.com" and starts_with(http.request.uri.path, "/v1/"))
```

Those paths still need a signed assertion or a token from Flarebell, and events are
[rate limited](/flarebell/send-other/#limits-and-answers).

## Apps outside Cloudflare get 503 or 401

`503` from `/v1/auth/token` or `/v1/events` means the `TOKEN_SIGNING_KEY` secret isn't set
([step 8 of Deploy](/flarebell/deploy/#8-optional-let-apps-outside-cloudflare-send-errors)).
`401` has no detail on purpose; [From another language](/flarebell/send-other/#limits-and-answers)
lists the causes.
