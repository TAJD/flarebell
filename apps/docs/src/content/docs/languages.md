---
title: Supported languages
description: Which languages and runtimes can report errors to Flarebell, how each one reports, and which stack traces show in emails.
---

There is one ready-made client: a file for Hono on Cloudflare Workers. Every other language
sends errors over the HTTP API, and writes its own code to do it.

Browser errors aren't supported. The HTTP API needs a private key to sign in, and a web page
can't keep one secret.

| Support | Languages and runtimes | How it reports | Stack in the email |
| --- | --- | --- | --- |
| **a. Ready-made file** | Hono on Cloudflare Workers | Copy `middleware/hono.ts` into the app. It reports every unhandled error and every response with status 500 or above, on its own. | Yes |
| **b. HTTP API, stack shown** | JavaScript and TypeScript (Node, Deno, Bun, and Workers without Hono), and others that print frames as `at ...` lines, such as Java and .NET. Python. Ruby. Go. PHP. Rust. Elixir. | Your code catches the error and sends an event to `/v1/events` with a short-lived token. | Yes |
| **c. HTTP API, no stack shown** | Anything else that can make HTTPS requests and sign a token with Ed25519. | The same as (b). | No. The email shows the error name and message. The alert page still shows the stack from a saved sample, which is kept for 30 days. |

How to set up each one is on [Connect an app](/flarebell/connect/).

## Stack traces

Alert emails show five stack frames, not the whole stack. Flarebell finds them by the shape
of the stack text, so send the stack exactly as the language prints it.

| Language | The format Flarebell reads | Frames shown |
| --- | --- | --- |
| JavaScript, Java, .NET | Frames that start with `at` | First five |
| Python | `Traceback` with `File "...", line N` lines. For chained exceptions, the last traceback. | Last five |
| Ruby | ``file:line:in 'method'`` (Ruby 3.4) or ``file:line:in `method'`` (older) | First five |
| Go | The output of `runtime/debug.Stack()`. The `goroutine`, `panic(` and `debug.Stack` entries are left out. | First five |
| PHP | `#0 file(line): call`. The `{main}` line is left out. | First five |
| Rust | A backtrace with `N: name` lines and `at file.rs:line` lines. Frames inside the Rust toolchain are left out. | First five |
| Elixir | `(app version) file:line: Module.function/arity` | First five |

Python prints the newest frame last, so Flarebell shows the end of the traceback. Every
other format is shown from the top.

Flarebell keeps at most 4 KB of a stack. The middleware cuts it at 4 KB before it sends,
and Flarebell cuts it again on arrival.

- For most languages, the start of the stack is kept and the rest is dropped.
- For Python, the end is kept. When a traceback is over 4 KB, Flarebell drops the oldest
  frames, at a line boundary, and keeps the newest ones.

Flarebell doesn't map stack traces back to source files. In bundled or minified JavaScript,
which includes any Worker that Wrangler has bundled, the email shows the file names and line
numbers of the built code.
