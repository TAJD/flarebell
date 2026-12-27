# AGENTS.md

Rules for AI agents (and humans) working on Flarebell.

## What it is

Error alerting on Cloudflare Workers. One Worker (`apps/core`) receives errors, groups them
by fingerprint and emails the owning team once per incident. `packages/shared` holds the
event format and the pure logic every capture path shares. `middleware/hono.ts` is the file
apps copy to report errors; it must stay self-contained, so it repeats the scrub and
normalize rules from `packages/shared`. Change them together.

- **Design:** the `flarebell-design` page in the Projektor wiki. Design docs and plans live
  there, not in this repo. Its Decisions section is settled.
- **Work:** Projektor project `FB`. Call `get_workflow` and claim a ticket before editing.
  One ticket per branch and PR.

## Rules

- **It must run on the Workers Free plan.** No Tail Workers or other paid-only features.
- **Every behaviour gets a test.** A failing or slow test is a bug in the test or the code.
  Don't raise a timeout, add a retry or rerun until it passes.
- **Service layer:** each admin operation is declared once, with its Zod schema, in
  `admin/operations.ts`. Logic lives in `services/`; routes are thin adapters. Services throw typed
  `ServiceError`s, and raw error strings never reach a client. Pages change and read alerts by
  running the operation with `runOperation`, which checks what the caller may do before
  anything else. An operation is for people only unless it is marked `forKeys`.
- **SQL lives in `services/` and in the alert, ingest and email code** (`incident.ts`,
  `rules-cache.ts`, `ingest/`, `notifier/`), never in pages or routes.
- **Scope every query by `org_id`.** A missing scope is a cross-tenant leak.
- **D1 allows 100 bound parameters per query.** The tests run on SQLite and won't catch it,
  so split a variable-length `IN (...)` into chunks of 90.
- **Don't rely on FK cascades.** Delete dependent rows explicitly, in the same batch.
- **Migrations** are hand-written SQL in `apps/core/migrations/`. Add each one to
  `apps/core/test/migrations.ts` too, or the test database won't have it. A deploy runs
  migrations before the new code, so each must also work with the version already running.
- **Conventions:** unix-second timestamps, `crypto.randomUUID()` ids, camelCase at the API
  boundary, snake_case in the database, JSON columns stored as strings.

## Tests that hold the rules

In `apps/core/test/architecture/`, run by `test:coverage`. They read the source. An exception
goes in `exceptions.ts` with its reason.

- `alert-changes`: an alert is changed only through its operation.
- `org-scope`: every query is scoped by `org_id`.
- `in-chunking`: a variable-length `IN (...)` is bound in chunks of 90 or passed to `json_each`.
- `dependent-rows`: a delete takes the dependent rows with it.
- `sql-placement`: SQL only where the rule above allows it.
- `lifecycle-purity`: `lifecycle.ts`, which decides what happens to an alert, can't use the
  clock, storage or `env`. `incident.ts` only stores, sends and sets timers.

In `apps/core/test/browser/`, run by `test:browser` at 390px and 1280px in a real browser:

- `pages.spec.ts`: every page passes an accessibility scan in light and dark, and stays small.
- `journeys.spec.ts`: connect an app, add a team member, then open, acknowledge and resolve
  an alert.

## Before opening a PR

Run what CI runs:

```bash
pnpm lint && pnpm type-check
pnpm --filter @flarebell/shared test
pnpm --filter @flarebell/middleware test
pnpm --filter @flarebell/core test:coverage
pnpm --filter @flarebell/core test:browser   # first: pnpm --filter @flarebell/core exec playwright install chromium
pnpm --filter @flarebell/core build
pnpm --filter @flarebell/docs build
```

User-facing instructions live in `apps/docs`, each in one place. The README is only an
introduction. Keep the docs true to the code when you change behaviour they describe.

When a pictured screen or email changes, run the script that draws it and commit the pictures:
`apps/docs/scripts/dashboard-preview.mjs` (the alert list) or
`apps/docs/scripts/email-preview.mjs` (the alert email). Each says how to run it at the top.
