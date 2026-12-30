#!/usr/bin/env bash
# Build a Flarebell release download.
#
#   scripts/build-release.sh <version>      e.g. 0.1.0
#
# Writes dist/flarebell-v<version>.tar.gz and a .sha256 file beside it. The archive holds
# one folder with the bundled Worker, the D1 migrations, the static files, LICENSE, a
# wrangler.toml template and a short README, so it deploys with wrangler alone.
set -euo pipefail

VERSION="${1:?usage: build-release.sh <version> (for example 0.1.0, without a leading v)}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "ERROR: '$VERSION' is not a version like 1.2.3 (no leading v)." >&2
  exit 1
fi

PACKAGE_VERSION="$(node -p "require('./package.json').version")"
if [ "$VERSION" != "$PACKAGE_VERSION" ]; then
  echo "ERROR: asked for $VERSION but package.json says $PACKAGE_VERSION. Release the version in package.json." >&2
  exit 1
fi

NAME="flarebell-v$VERSION"
OUT="$ROOT/dist"
STAGE="$OUT/stage"
TARBALL="$OUT/$NAME.tar.gz"

rm -rf "$OUT"
mkdir -p "$STAGE/$NAME"

( cd apps/core && pnpm exec wrangler deploy --dry-run --outdir ../../dist/bundle )

grep -v '^//# sourceMappingURL=' "$OUT/bundle/index.js" > "$STAGE/$NAME/worker.js"
cp -r apps/core/migrations apps/core/public "$STAGE/$NAME/"
cp LICENSE scripts/release-assets/README.md scripts/release-assets/configure.mjs scripts/release-assets/check-live.mjs scripts/release-assets/demo.mjs scripts/release-assets/demo-data.mts "$STAGE/$NAME/"
node scripts/make-wrangler-template.mjs apps/core/wrangler.toml "$STAGE/$NAME/wrangler.template.json"

sed -e 's|^main = "src/index.ts"$|main = "worker.js"\nno_bundle = true|' apps/core/wrangler.toml > "$STAGE/$NAME/wrangler.toml"
if ! grep -q '^no_bundle = true$' "$STAGE/$NAME/wrangler.toml"; then
  echo 'ERROR: apps/core/wrangler.toml no longer has the line: main = "src/index.ts"' >&2
  exit 1
fi

tar --sort=name --mtime='1970-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner \
  --mode='u=rwX,go=rX' -C "$STAGE" -cf - "$NAME" | gzip -n > "$TARBALL"
( cd "$OUT" && sha256sum "$NAME.tar.gz" > "$NAME.tar.gz.sha256" )

rm -rf "$STAGE" "$OUT/bundle"
echo "Built $TARBALL"
ls -l "$OUT"
