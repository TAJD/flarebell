# Flarebell

Open-source error alerting that runs serverless on Cloudflare. Your app reports an error or
a 5xx response; Flarebell groups it by fingerprint and emails the owning team once per
incident, instead of once per error.

It runs in your own Cloudflare account and is built to fit the Workers Free plan.

**Status:** it is deployed and in use, but early. Expect rough edges and changes.

## Documentation

The guides are at <https://tajd.github.io/flarebell/>.

- [Overview](https://tajd.github.io/flarebell/): what it does, what an alert looks like and
  what its limits are.
- [Deploy](https://tajd.github.io/flarebell/deploy/): put it on your Cloudflare account, and
  upgrade or go back.
- [Connect an app](https://tajd.github.io/flarebell/connect/): register an app and send its
  errors from a Hono Worker or over the HTTP API.
- [Supported languages](https://tajd.github.io/flarebell/languages/): what can report errors.
- [Alerts and rules](https://tajd.github.io/flarebell/alerts/): when it emails you, and what
  each email means.
- [Troubleshooting](https://tajd.github.io/flarebell/troubleshooting/): emails that don't
  arrive and apps it doesn't hear from.

## Development

Needs Node 22.19+ and pnpm.

```bash
pnpm install
pnpm dev         # wrangler dev, with every Cloudflare service simulated locally
pnpm lint
pnpm type-check
pnpm test
```

The documentation site is in `apps/docs`. `pnpm --filter @flarebell/docs dev` serves it
locally, and `pnpm --filter @flarebell/docs build` builds it and fails on a broken link.

The published site updates when a version is released, not when a change merges, and it is
built from that version's code. Pre-releases don't change it. Running the **Docs** workflow by
hand publishes the latest release again.

## Releases

The version lives in the root `package.json`. To cut a release, run the **Prepare release**
workflow (patch, minor or major) and merge the pull request it opens. The rest is automatic:
the merge tags `vX.Y.Z`, and the tag runs the checks, builds
`flarebell-vX.Y.Z.tar.gz` with its `.sha256`, and publishes a GitHub Release. A version with
a hyphen, such as `0.2.0-rc.1`, is published as a pre-release.

Set this up once: add a GitHub App with Contents and Pull requests write access to the
repository, then save its ID as the variable `APP_ID` and its private key as the secret
`APP_PRIVATE_KEY`. Pull requests and tags made with the default token don't start other
workflows, so the bot makes them. `scripts/build-release.sh <version>` builds the same
download locally.

## Licence

[Apache-2.0](./LICENSE)
