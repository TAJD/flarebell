# Hono middleware

Reports unhandled errors and 5xx responses from a Hono app on Cloudflare Workers to
Flarebell. It's one file with no dependencies besides `hono` (4.8 or later). Copy it into
your project; there is no package to install.

## Set up

1. Copy [`hono.ts`](./hono.ts) into your app, for example to `src/middleware/flarebell.ts`.

2. Add the bindings to your app's `wrangler.toml`. Flarebell must already be deployed in
   the same Cloudflare account, and your app needs a compatibility date of 2024-04-03 or
   later.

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

   `service` must match the name of a service registered in Flarebell. Events from an
   unknown service are dropped.

4. Deploy with a tag to see a readable version in alerts:

   ```bash
   wrangler deploy --tag v1.2.3
   ```

If you deploy the same Worker to several environments, say which one it is. Only
`production` sends alerts by default, and it's also what you get without this option:

```ts
app.use(flarebell<{ Bindings: Env }>({ service: "my-api", environment: (env) => env.ENVIRONMENT }));
```

## What it does

- **Reports** any response with status 500 or above, with the error if one was thrown.
  Errors your app turns into a 4xx are not reported.
- **Never gets in the way.** Reports are sent after the response, in `waitUntil`. If
  Flarebell is down or the binding is missing, nothing happens.
- **Scrubs** email addresses and URL query strings before anything leaves your app, and
  never sends headers or bodies. Flarebell scrubs again when it receives the event.
- **Limits traffic** to one report per distinct error every 10 seconds per isolate. Repeats
  are counted and sent as one report when the 10 seconds are up.

It can't report a Worker that is killed for exceeding its CPU or memory limit.
