---
title: Give your team access
description: Let a group of people into Flarebell, send alerts to the same group, and link to Flarebell from your app.
---

**Getting in and getting emails are separate settings.** Cloudflare Access decides who can open
Flarebell. A Flarebell team decides who is emailed. Someone can have either one without the
other, so set up and check both.

| | Set in | To check it |
| --- | --- | --- |
| **Getting in** | Cloudflare Access | They open `https://flarebell.example.com/admin/alerts` and sign in. |
| **Getting emails** | A team in Flarebell | On an app's page, press **Send a test email**. It lists each address as Sent or Failed. |

Everyone who gets into `/admin` can do everything there. Flarebell has no roles yet, so let in only
people you would trust to change alerts, teams and keys.

These steps for Microsoft Entra ID come from Cloudflare's and Microsoft's documentation. We
haven't tried them on a real Entra group, so check each one as you go. The menus may differ.

## Choose the group

Use one group for both, so that adding or removing a person is one change. In Microsoft 365,
[a mail-enabled security group](https://learn.microsoft.com/en-us/exchange/recipients-in-exchange-online/manage-mail-enabled-security-groups)
can both receive email and give access. A plain security group has no email address, and a
distribution list can't give access.

With no identity provider, list people's email addresses in the `flarebell-admins` rule group
from [step 5 of Deploy](/flarebell/deploy/#5-protect-the-admin-api-with-access) and skip to
[Send alerts to the group](#send-alerts-to-the-group).

## Let the group in

1. **Connect Entra to Cloudflare**, if you haven't, with
   [Cloudflare's guide](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/entra-id/).
   Its app registration in Entra needs the permissions listed there, including
   `GroupMember.Read.All`, with admin consent.
2. **Turn on groups.** In **Zero Trust** > **Integrations** > **Identity providers**, edit the
   Entra one and turn on **Support groups**. Without it, no rule about a group matches anyone.
3. **Copy the group's Object ID** from the Entra admin center.
4. **Add the group to your rule.** In **Zero Trust** > **Access controls** > **Policies** > **Rule
   groups**, open `flarebell-admins` and add an Include rule: selector **Azure Groups**, value the
   Object ID. Leave your own address listed for now, so that a mistake can't lock you out.
5. **Check it** with someone who is in the group and isn't listed by address. If they are
   refused, sign them out at `https://flarebell.example.com/cdn-cgi/access/logout` and try again,
   because Access reads groups only when someone signs in. Cloudflare's guide doesn't say which types
   of group work. If yours doesn't, use a plain security group here and keep the other for email.

If all of Flarebell is [behind Access](/flarebell/deploy/#10-put-the-rest-behind-access), the
policy on the Worker's application must let the group in too.

## Send alerts to the group

Add the group's email address to a team as one member. People who join or leave the group then
need no change in Flarebell.

1. **Let the group receive email from outside.** By default, only people inside your organisation
   can write to a mail-enabled security group. In the Exchange admin center, open **Recipients** >
   **Groups** > **Mail-enabled security**, select the group, and under **Settings** tick **Allow
   external senders to email this group**.
2. **On the Workers Free plan, verify the address** as in
   [step 4 of Deploy](/flarebell/deploy/#4-set-up-email). Cloudflare's email goes to the whole
   group, and one person opens it.
3. **Add the address to the team**: when you [connect an app](/flarebell/connect/#use-the-dashboard-form)
   with a new team, or with the [admin API](/flarebell/admin-api/) for a team you have.
4. **Confirm it.** Flarebell emails the group a link. One person opens it and presses **Confirm
   my address**, which confirms it for everyone.
5. **Send a test email** from an app's page, and ask someone in the group if it arrived. **Sent**
   only means that the mail server accepted it. Microsoft 365 may
   [hold the first ones in quarantine](/flarebell/troubleshooting/#emails-held-in-microsoft-365-quarantine).

Don't also add people from the group by their own addresses, or they get every email twice.
Flarebell counts the group as one person, so [its limits](/flarebell/alerts/#reminders) apply to the
whole group together.

## Remove someone

Taking someone out of the group stops their emails, but **they can still open Flarebell until
their sign-in ends**, 24 hours by default. To stop that at once:

1. Take them out of the group, and out of any rule that lists their address.
2. In **Zero Trust** > **Team & Resources** > **Users**, select them, then **Action** > **Revoke**
   ([Cloudflare's guide](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#per-user)).
   This signs them out of every application behind Access, not only Flarebell.

With Entra ID P1 or P2, Cloudflare can
[do the second step for you](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/entra-id/#synchronize-users-and-groups).

If they made a [key for a tool](/flarebell/agents/#make-a-key) or knew a service token, revoke
those too. They don't depend on the group.

## Link to Flarebell from your app

A plain link in your app's admin menu is enough. It needs no key and no API call, and the person
signs in through Access as usual.

| Link | Shows |
| --- | --- |
| `https://flarebell.example.com/admin/alerts` | Alerts to review, from every app |
| `https://flarebell.example.com/admin/alerts?service=<id>` | Alerts to review, from one app |

The `<id>` is in the address of the app's page in Flarebell: `/admin/apps/<id>`. Show the link only
to people who can get in, or they reach a page that refuses them.

## Replace an error page you already have

1. **Run both for a while.** Connect the app to Flarebell and leave the old page as it is.
2. **Compare them.** Each new error on the old page should have an alert in Flarebell, once there
   are enough errors for [your rule](/flarebell/alert-settings/#rules).
3. **Deal with what is still open on the old page.** Flarebell only knows the errors it was sent,
   so nothing is brought over.
4. **Keep the IDs that only your app has**, such as an order or a request ID, in your own logs. To
   find them from an alert, have the app send its own `fingerprint` and log the same one beside
   the ID. The alert's page shows it.
5. **Point the menu at Flarebell**, then remove the old page.
