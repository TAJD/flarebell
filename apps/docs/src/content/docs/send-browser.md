---
title: From a web page
description: Report the errors in a page's own JavaScript through your app's server.
---

This is for an app that is [already connected](/flarebell/connect/) and reports its server errors.
It adds the errors that happen in your visitors' browsers.

A web page can't keep a key secret, so it doesn't send to Flarebell. It sends each error to your
own app's server, which checks it and passes it on with the key or binding it already has.

**Anyone can post made-up errors to that address.** A script can send whatever a browser can,
including the `Origin` header. The checks below limit how much gets through, and keep other sites'
pages out. The limit is for each visitor's address, so someone with many addresses can send more.
The checks can't tell a real error from an invented one. Treat a browser alert as a report from a
stranger.

## 1. Add the file to your pages

Copy [`middleware/browser.ts`](https://github.com/TAJD/flarebell/blob/main/middleware/browser.ts)
into the code your pages run, for example to `src/browser-errors.ts`. It has no dependencies.
Call it once, as early as you can:

```ts
import { reportBrowserErrors } from "./browser-errors";

reportBrowserErrors({ to: "/errors" });
```

It reports uncaught errors and unhandled promise rejections, with `name`, `message`, `stack` and
`path`. The path has no query string.

- It sends at most 5 reports for each page load, and each different error once. To change the
  number, add `limit: 10`.
- It leaves out errors from browser extensions.
- It never throws into your page, and says nothing if a report can't be sent.

If your scripts come from a CDN on another address, add `crossorigin="anonymous"` to each
`<script>` tag and have the CDN send `Access-Control-Allow-Origin`. Without both, the browser only
says `Script error.`, which isn't reported.

## 2. Check reports on your server

Save this next to your server code as `browser-report.ts`, and change `SITE` and `SCRIPTS` to your
app's own address and the addresses its scripts come from.

```ts
// Your app's own address, and the addresses its scripts come from.
const SITE = "https://shop.example";
const SCRIPTS = [SITE, "https://cdn.shop.example"];
const MAX_BYTES = 16 * 1024;
// A frame with an address, as Chrome, Firefox and Safari write it. Test one line at a time:
// across a whole stack, a sender can make this pattern run for minutes.
const FRAME = /^(?:\s*at (?:.*\()?|[^@]*@)(https?:\/\/[^\s)]+)/;

export interface BrowserReport {
  name: string;
  message: string;
  stack: string;
  path: string;
}

// Stops reading as soon as the body is too big, whatever its headers claim.
async function readText(request: Request): Promise<string | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.length;
    if (bytes > MAX_BYTES) return void reader.cancel();
    text += decoder.decode(value, { stream: true });
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The report in a request, or nothing if it isn't one to pass on. */
export async function readReport(request: Request): Promise<BrowserReport | undefined> {
  if (request.headers.get("Origin") !== SITE) return;
  const body = await readText(request);
  if (!body) return;
  let sent: Partial<Record<keyof BrowserReport, unknown>>;
  try {
    sent = Object(JSON.parse(body));
  } catch {
    return;
  }
  const stack = text(sent.stack);
  const top = stack.split("\n").find((line) => FRAME.test(line));
  const script = FRAME.exec(top ?? "")?.[1];
  if (!script || !SCRIPTS.some((origin) => script.startsWith(`${origin}/`))) return;
  const name = text(sent.name) || "Error";
  return { name, message: text(sent.message), stack, path: text(sent.path) };
}
```

It passes on a report only when:

- the `Origin` header is your app's own address,
- the body is JSON of at most 16 KB, and
- the first script named in the stack is on your site or your CDN.

It reads `name`, `message`, `stack` and `path` as text, and nothing else. A report with no stack is
dropped, so a promise rejected with a plain string isn't reported.

Now add the address itself. It answers `204` whatever happens, so a sender learns nothing from it.
Use the one that fits your app.

### A Hono Worker

Add the `FLAREBELL` binding as in [From a Hono Worker](/flarebell/send-hono/), and a rate limit
for each visitor to your `wrangler.toml`. `namespace_id` is any number that your other rate limits
don't use.

```toml
[[ratelimits]]
name = "BROWSER_LIMIT"
namespace_id = "2001"

  [ratelimits.simple]
  limit = 10
  period = 60
```

Then save this as `errors.ts`, with your app's name in place of `my-api`:

```ts
import { Hono } from "hono";
import { readReport } from "./browser-report";

interface Env {
  FLAREBELL: { report(event: object): Promise<unknown> };
  BROWSER_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export const errors = new Hono<{ Bindings: Env }>();

errors.post("/errors", async (c) => {
  try {
    // Cloudflare counts each address for a minute. Your app stores nothing.
    const key = c.req.header("CF-Connecting-IP") ?? "";
    const { success } = await c.env.BROWSER_LIMIT.limit({ key });
    const report = success ? await readReport(c.req.raw) : undefined;
    if (report) {
      const { path, ...error } = report;
      const event = { service: "my-api", errorKind: "browser", path, error };
      c.executionCtx.waitUntil(c.env.FLAREBELL.report(event).catch(() => {}));
    }
  } catch {}
  return c.body(null, 204);
});
```

Add it to your app with `app.route("/", errors)`. Flarebell
[removes personal data](/flarebell/personal-data/) when the report arrives.

### The TypeScript client

Set up [the client](/flarebell/send-typescript/) first, and import your `flarebell` from wherever
you create it. Save this as `server.ts`:

```ts
import { readReport } from "./browser-report";
import { flarebell } from "./flarebell";

// Reports taken in a minute, from one visitor and from everyone, so that a flood can't crowd out
// your server's own errors. Addresses are only held as salted hashes, in memory.
const PER_VISITOR = 10;
const IN_TOTAL = 60;
const salt = crypto.randomUUID();
const counts = new Map<string, number>();
let minute = 0;
let taken = 0;

async function allowed(address: string): Promise<boolean> {
  const now = Math.floor(Date.now() / 60_000);
  if (now !== minute) {
    counts.clear();
    taken = 0;
  }
  minute = now;
  if (taken >= IN_TOTAL) return false;
  const bytes = new TextEncoder().encode(salt + address);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const key = String.fromCharCode(...new Uint8Array(digest));
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  return count <= PER_VISITOR;
}

export async function reportBrowserError(request: Request, address: string): Promise<Response> {
  try {
    const report = (await allowed(address)) ? await readReport(request) : undefined;
    // Counted here, with nothing to wait for in between, so only good reports use up the total.
    if (report && taken < IN_TOTAL) {
      taken += 1;
      const error = new Error(report.message);
      error.name = report.name;
      error.stack = report.stack;
      flarebell.report(error, { errorKind: "browser", path: report.path });
    }
  } catch {}
  return new Response(null, { status: 204 });
}
```

Call it for a `POST` to `/errors`, with the visitor's address from your server, for example
`reportBrowserError(request, address)`. Behind a proxy, use the address your proxy sets. Don't
trust a header that the visitor can write. The limit is held in one process, so a serverless
function limits each copy of itself on its own. It takes 60 reports a minute in all, and drops the
rest. It also has to wait for `flarebell.flush()`, as
described in [the client's guide](/flarebell/send-typescript/#a-serverless-function).

The client removes [some personal data](/flarebell/personal-data/) before anything leaves your
server.

A browser error carries [your server's version](/flarebell/send-other/#send-a-version), if it
sends one, because a report from a page can't set it. A page loaded before your last deploy is
older than that version says.

## Check that it works

Add a button to a page of your own that throws, and deploy it:

```html
<button id="test-error">Break something</button>
```

```js
document.getElementById("test-error").onclick = () => {
  throw new Error("Flarebell test");
};
```

Put the code in one of your app's own scripts. An error thrown from the browser's console has no
script address, so your server drops it.

If it is [the app's first error](/flarebell/alert-settings/#a-new-apps-first-error), an alert opens at
once. Otherwise the default rule needs 5 of the same error in 5 minutes, so reload the page and
press the button 5 times. An alert's title is
`Error in the browser on /products/red-rug`. To give browser errors their own settings, choose the
kind **Browser errors** on [the app's alert settings page](/flarebell/alert-settings/).

## How browser errors are grouped

A stack from a browser holds your site's address and the bundle's file name, which changes with
each release. So a browser error is grouped by its app, error name, message and the name of the
function it happened in. The address, the file name, the line and the page don't count, and
addresses in the message are ignored. One bug on two domains, or before and after a release, stays
one alert. A `fingerprint` set by your server replaces all of this.

It has limits:

- Browsers word the same bug differently, so one bug can open an alert for each browser family.
- Safari says less about an `undefined` error, so it groups more coarsely.
- Function names of one to three characters are left out, because minifiers make those. Two
  errors with the same message in such functions share an alert.
- A message that names a minified variable, such as `t.render is not a function`, can change with
  a release and open a new alert.

Flarebell doesn't map stacks back to your source files, so an alert shows the names, lines and
columns of the built code.
