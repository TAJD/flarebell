---
title: From a Hono Worker
description: Report errors from a Hono app on Cloudflare Workers with the middleware.
---

[Connect the app](/flarebell/connect/) first.

The middleware reports unhandled errors and 5xx responses from a Hono app on Cloudflare
Workers. It is one file with no dependencies besides `hono` (4.8 or later). Copy it into
your project; there is no package to install.

1. Copy [`middleware/hono.ts`](https://github.com/TAJD/flarebell/blob/main/middleware/hono.ts)
   into your app, for example to `src/middleware/flarebell.ts`.

2. Add the bindings to your app's `wrangler.toml`. Flarebell must already be deployed in
   the same Cloudflare account, and your app needs a compatibility date of 2024-04-03 or
   later. `service` is the `name` in Flarebell's own `wrangler.toml`, which is `flarebell`.

   ```toml
   [[services]]
   binding = "FLAREBELL"
   service = "flarebell"
   entrypoint = "ReportEntrypoint"

   [version_metadata]
   binding = "CF_VERSION_METADATA"
   ```

3. Register it before your other middleware and routes:

   ```ts
   import { flarebell } from "./middleware/flarebell";

   app.use(flarebell({ service: "my-api" }));
   ```

   `service` must be [the name of an app](/flarebell/connect/#use-the-dashboard-form) registered in
   Flarebell. Events from an
   unknown name are dropped, and the name is listed under **Not connected yet** on the
   Apps list.

4. Deploy with a tag to see a readable version in alerts. The `version_metadata` binding sends
   each deploy's version, so alerts can also say when an error is
   [new in one](/flarebell/alerts/#new-in-a-version):

   ```bash
   wrangler deploy --tag v1.2.3
   ```

If you deploy the same Worker to several environments, say which one it is. Only
`production` sends alerts by default, and it's also what you get without this option:

```ts
app.use(flarebell<{ Bindings: Env }>({ service: "my-api", environment: (env) => env.ENVIRONMENT }));
```

To alert for other environments, list them when you register the app (the form's
**Environment** field, or `alertEnvironments` in the admin API).

## What the middleware does

- **Reports** any response with status 500 or above, with the error if one was thrown.
  Errors your app turns into a 4xx are not reported.
- **Never gets in the way.** Reports are sent after the response, in `waitUntil`. If
  Flarebell is down or the binding is missing, nothing happens.
- **Removes** [some personal data and secrets](/flarebell/personal-data/) before anything leaves
  your app, and never sends headers or bodies. Much personal data isn't recognised, so
  [keep it out of your errors](/flarebell/personal-data/).
- **Limits traffic** to one report per distinct error every 10 seconds per isolate. Repeats
  are counted and sent as one report when the 10 seconds are up.

It can't report a Worker that is killed for exceeding its CPU or memory limit.
