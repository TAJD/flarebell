# Flarebell

Open-source error alerting that runs serverless on Cloudflare. Your app reports an error or
a 5xx response; Flarebell groups it by fingerprint and emails the owning team once per
incident, instead of once per error.

It runs in your own Cloudflare account and is built to fit the Workers Free plan.

**Status:** MVP in progress. Not ready to deploy yet.

## How it works

```
your Worker ─ middleware ─▶ report() ─▶ Queue ─▶ Incident (Durable Object) ─▶ Queue ─▶ email
```

## Development

Needs Node 22.19+ and pnpm.

```bash
pnpm install
pnpm dev         # wrangler dev, with every Cloudflare service simulated locally
pnpm lint
pnpm type-check
pnpm test
```

## Licence

[Apache-2.0](./LICENSE)
