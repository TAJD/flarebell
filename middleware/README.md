# Hono middleware

[`hono.ts`](./hono.ts) reports unhandled errors and 5xx responses from a Hono app on
Cloudflare Workers to Flarebell. It's one file with no dependencies besides `hono`. Copy it
into your project; there is no package to install.

How to set it up is in [Connect an app](https://tajd.github.io/flarebell/connect/#report-errors-from-a-hono-worker).
