# Copy-paste clients

These files report errors to Flarebell. Copy the one you need into your project; there is no
package to install.

## Hono middleware

[`hono.ts`](./hono.ts) reports unhandled errors and 5xx responses from a Hono app on
Cloudflare Workers to Flarebell. It's one file with no dependencies besides `hono`.

How to set it up is in [From a Hono Worker](https://tajd.github.io/flarebell/send-hono/).

## TypeScript client

[`client.ts`](./client.ts) reports errors over the HTTP API from any TypeScript or JavaScript
server: Node, Bun, Deno, serverless functions, and Workers without Hono. It's one file with
no dependencies. It uses only `fetch`, Web Crypto and standard globals.

How to set it up is in [From a TypeScript or JavaScript server](https://tajd.github.io/flarebell/send-typescript/).

## Browser file

[`browser.ts`](./browser.ts) runs in a web page and sends its errors to your own app's server,
which passes them on with one of the files above or a service binding. It has no dependencies.

How to set it up is in [From a web page](https://tajd.github.io/flarebell/send-browser/).
