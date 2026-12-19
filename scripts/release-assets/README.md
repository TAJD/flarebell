# Flarebell release download

A ready-built Flarebell. You need [Node](https://nodejs.org) 22.19 or later and a
Cloudflare account, but not the source code or a build.

## Deploy

Setting up Cloudflare (a domain, the D1 database, KV, R2 and queues, email, and Access for
the admin API) is the same as when you build from source. Follow steps 1 to 6 of the
[Deploy guide](https://github.com/TAJD/flarebell#deploy), with these differences:

- Use this folder instead of `apps/core`. Copy `wrangler.toml` to `wrangler.production.toml`
  and fill it in as the guide says.
- Run `npx wrangler@4` wherever the guide says `pnpm exec wrangler`, from this folder.

Then apply the migrations and deploy, in this order:

```bash
npx wrangler@4 d1 migrations apply flarebell --remote --config wrangler.production.toml
npx wrangler@4 deploy --config wrangler.production.toml
```

## Upgrade or go back

Download the version you want, copy your `wrangler.production.toml` into its folder, and
run the same two commands: migrations first, then deploy. To go back to an earlier
version, deploy its download. Migrations are not undone when you go back.

Everything else is in the [Deploy guide](https://github.com/TAJD/flarebell#deploy).
