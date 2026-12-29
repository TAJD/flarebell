# Flarebell

Flarebell groups the errors your apps report and emails the right team once per incident,
not once per error.

It runs on your own Cloudflare account and fits the Workers Free plan.

**Status:** in use, but early. Expect rough edges and changes.

## Try it

Follow the [deploy guide](https://tajd.github.io/flarebell/deploy/) to put it on your
Cloudflare account.

## Feedback

- Questions and ideas: [Discussions](https://github.com/TAJD/flarebell/discussions).
- Bugs: [open an issue](https://github.com/TAJD/flarebell/issues).

## Documentation

The guides are at <https://tajd.github.io/flarebell/>.

- [Overview](https://tajd.github.io/flarebell/): what it does, what an alert looks like and what its limits are.
- [Deploy](https://tajd.github.io/flarebell/deploy/): put it on your Cloudflare account, and upgrade or go back.
- [Connect an app](https://tajd.github.io/flarebell/connect/): register an app and check that it works.
- [Supported languages](https://tajd.github.io/flarebell/languages/): what can report errors.
- [Upgrade notes](https://tajd.github.io/flarebell/upgrade-notes/): what's new in each version and what you must do.
- [From a Hono Worker](https://tajd.github.io/flarebell/send-hono/): report errors with the middleware.
- [From a TypeScript or JavaScript server](https://tajd.github.io/flarebell/send-typescript/): report errors with the client file.
- [From another language](https://tajd.github.io/flarebell/send-other/): sign and send requests to the HTTP API.
- [Review alerts](https://tajd.github.io/flarebell/alerts/): acknowledge and resolve alerts.
- [The emails](https://tajd.github.io/flarebell/emails/): what each email means.
- [Alert settings](https://tajd.github.io/flarebell/alert-settings/): the rules for when it emails you.
- [Admin API](https://tajd.github.io/flarebell/admin-api/): manage teams, apps and keys with scripts.
- [Troubleshooting](https://tajd.github.io/flarebell/troubleshooting/): emails that don't arrive and apps it doesn't hear from.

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
repository, then save its ID as the variable `APP_ID`. Make an environment named `release`, open
to the branch `main` and tags `v*` only, and save the app's private key there as the secret
`APP_PRIVATE_KEY`. Pull requests and tags made with the default token don't start other
workflows, so the bot makes them. `scripts/build-release.sh <version>` builds the same
download locally.

## Licence

[Apache-2.0](./LICENSE)
