---
title: From a TypeScript or JavaScript server
description: Report errors from any TypeScript or JavaScript server with the client file.
---

[Connect the app](/flarebell/connect/#send-errors-over-the-http-api) first, and choose
**Any other JavaScript or TypeScript server**.

`middleware/client.ts` reports errors from any TypeScript or JavaScript server: Node, Bun,
Deno, serverless functions, and Workers that don't use Hono. It is one file with no
dependencies. It uses only `fetch`, Web Crypto and standard globals, and has no `node:`
imports. It has been run on Node 22 and on Cloudflare Workers. Bun and Deno provide the same
standard APIs, but it hasn't been tried there yet.

1. Copy [`middleware/client.ts`](https://github.com/TAJD/flarebell/blob/main/middleware/client.ts)
   into your app, for example to `src/flarebell.ts`. There is no package to install.

2. Give the app the four settings from its setup page, in its environment or secret store:
   `FLAREBELL_URL`, `FLAREBELL_INTEGRATION_ID`, `FLAREBELL_KEY_ID` and
   `FLAREBELL_PRIVATE_KEY`. The private key is the text of `client-private.pem`. If your host
   stores the line breaks as `\n` typed out in two characters, that works too.

3. Create the client once, when the app starts:

   ```ts
   import { createFlarebell } from "./flarebell";

   export const flarebell = createFlarebell({
     url: process.env.FLAREBELL_URL,
     integrationId: process.env.FLAREBELL_INTEGRATION_ID,
     keyId: process.env.FLAREBELL_KEY_ID,
     privateKey: process.env.FLAREBELL_PRIVATE_KEY,
   });
   ```

   If a setting is missing, for example in development, the client reports nothing and logs
   one warning that names the missing settings. It never logs their values.

   So that alerts can show your app's version, and say when an error is
   [new in one](/flarebell/alerts/#new-in-a-version), add it here too, with the commit you
   built from as its `id`:

   ```ts
   version: { id: process.env.GIT_COMMIT ?? "", tag: "v1.2.3" },
   ```

   Set `GIT_COMMIT` when you build or deploy, or use whatever your host sets. Without it, no
   version is sent. What else `version` takes is in
   [Send a version](/flarebell/send-other/#send-a-version).

4. Report an error where you catch it:

   ```ts
   flarebell.report(error, { method: "GET", route: "/orders/:id", path: "/orders/42" });
   ```

   The second argument says what the error was part of:

   | Field | Meaning |
   | --- | --- |
   | `errorKind` | [What failed](/flarebell/send-other/), such as `job`. The default is `request`. Any other kind needs the thrown error. |
   | `method` | The HTTP method of a request. |
   | `route` | A template such as `/orders/:id`, or a name such as a job's. |
   | `path` | The path that was requested. Query strings are removed. |
   | `status` | The response status of a request. The default is 500. |
   | `fingerprint` | A name you choose, to group errors your own way. |

   `report` returns nothing, never throws and never waits, whatever you give it. To report a
   5xx response that came without an error, pass `undefined` as the first argument.

5. Wait for the client to finish sending before the process or function can stop:

   ```ts
   await flarebell.flush();
   ```

   `flush` waits until everything the client holds is sent or given up on. It never throws,
   and it waits at most 15 seconds. If Flarebell is busy or down, what is left stays queued
   and goes out later.

## Behind Cloudflare Access

If Flarebell's `/v1` is [behind Access](/flarebell/deploy/#10-put-the-rest-behind-access), store the
service token's Client ID and Client Secret with the other settings, and pass both:

```ts
accessClientId: process.env.FLAREBELL_ACCESS_CLIENT_ID,
accessClientSecret: process.env.FLAREBELL_ACCESS_CLIENT_SECRET,
```

If you copied `client.ts` before it had these, copy it again. You can send them before `/v1` is
closed. With only one of the two, the client logs a warning and sends neither.

## A Node or Express-style server

Report in the error handler, and flush when the server shuts down:

```ts
import express from "express";
import { flarebell } from "./flarebell";

const app = express();

// your routes go here

app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  flarebell.report(error, { method: req.method, route: req.route?.path, path: req.path });
  next(error);
});

const server = app.listen(3000);

process.on("SIGTERM", async () => {
  server.close();
  await flarebell.flush();
  process.exit(0);
});
```

## A serverless function

Await `flush` before the function returns. Many platforms freeze a function as soon as it
returns, and an event that isn't sent yet waits for the next call. If your platform has a
`waitUntil`, pass `flarebell.flush()` to it instead.

```ts
import { flarebell } from "./flarebell";

export async function handler(request: Request): Promise<Response> {
  try {
    return await handle(request);
  } catch (error) {
    flarebell.report(error, { method: request.method, path: new URL(request.url).pathname });
    return new Response("Internal Server Error", { status: 500 });
  } finally {
    await flarebell.flush();
  }
}
```

## A Worker without Hono

A Worker's timers and network calls belong to the request that started them. Pass
`flarebell.flush()` to `ctx.waitUntil` in every request that might report, or the Worker can
stop before the event is sent. The client starts no timers or requests when you create it, so
create it once and reuse it. It keeps its token in memory and shares it between requests.

Store the settings as secrets, for example with `wrangler secret put FLAREBELL_PRIVATE_KEY`.
A Worker that uses Hono, in the same Cloudflare account as Flarebell, should use the
[middleware](/flarebell/send-hono/) instead. It needs no keys.

```ts
import { createFlarebell, type Flarebell } from "./flarebell";

interface Env {
  FLAREBELL_URL: string;
  FLAREBELL_INTEGRATION_ID: string;
  FLAREBELL_KEY_ID: string;
  FLAREBELL_PRIVATE_KEY: string;
}

let flarebell: Flarebell | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    flarebell ??= createFlarebell({
      url: env.FLAREBELL_URL,
      integrationId: env.FLAREBELL_INTEGRATION_ID,
      keyId: env.FLAREBELL_KEY_ID,
      privateKey: env.FLAREBELL_PRIVATE_KEY,
    });
    try {
      return await handle(request, env);
    } catch (error) {
      flarebell.report(error, { method: request.method, path: new URL(request.url).pathname });
      return new Response("Internal Server Error", { status: 500 });
    } finally {
      ctx.waitUntil(flarebell.flush());
    }
  },
};
```

## What the client does

- **Groups repeats.** The first of an error goes out at once. Repeats within 10 seconds are
  counted and sent as one event. Errors are grouped by type, message (with numbers and IDs
  removed), top stack frame and route, as the middleware does. It only counts two `browser` errors
  as repeats when they are identical. A `fingerprint` replaces all
  of that.
- **Removes** [some personal data and secrets](/flarebell/personal-data/) before anything leaves
  your app, and never sends headers, bodies or environment variables. Much personal data isn't
  recognised, so [keep it out of your errors](/flarebell/personal-data/). It cuts a message at 2,048 characters and a stack at 4,096.
- **Sends in batches** of up to 100 events and 256 KB, counted in bytes, one request at a
  time. Each request gives up after 5 seconds.
- **Signs in for you.** It keeps the token in memory, renews it 5 minutes before it ends,
  and shares one sign-in between sends that happen at the same time.
- **Follows the answers** in [Limits and answers](/flarebell/send-other/#limits-and-answers). It waits for
  `Retry-After` on a 429 (at most 5 minutes). After a 503, a network failure or a timeout,
  it waits 2 seconds, then twice as long each time, up to 5 minutes. It does the same when
  Access refuses it with a 403. It drops a batch that
  Flarebell refuses with a 400, 413 or 415. After a 401 it signs in once more and resends.
  If that fails too, it drops what it holds and stops for 5 minutes, then tries again with
  the next error.
- **Limits its memory.** It holds at most 200 events waiting to be sent and keeps track of at
  most 300 different errors. When it is full, it drops new ones.
- **Stays quiet.** It logs at most one line per kind of problem every 5 minutes, and never a
  key, a token or the text of an error. Its timers don't keep a Node process alive.
