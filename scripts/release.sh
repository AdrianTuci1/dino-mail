#!/usr/bin/env bash
# Build the GitHub Release assets for a version.
#   scripts/release.sh 1.0.0            # build assets in ./release
#   scripts/release.sh 1.0.0 --publish  # tag + push + gh release create
# Requires a clean git working tree whose package.json version matches VERSION.
set -Eeuo pipefail
cd "$(dirname "$0")/.."
VERSION="${1:-}"
MODE="${2:-}"
[ -n "$VERSION" ] || { echo "usage: scripts/release.sh <version> [--publish]" >&2; exit 2; }
TAG="v$VERSION"
ROOT_VERSION=$(node -p "require('./package.json').version")
APP_VERSION=$(node -p "require('./app/package.json').version")
[ "$ROOT_VERSION" = "$VERSION" ] && [ "$APP_VERSION" = "$VERSION" ] || {
  echo "error: package.json versions (root=$ROOT_VERSION app=$APP_VERSION) must equal $VERSION" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "error: working tree is dirty; commit first" >&2; git status --short | head; exit 1; }
NOTES="docs/release-notes/$VERSION.md"; [ -f "$NOTES" ] || { echo "error: missing $NOTES" >&2; exit 1; }
OUT=release
rm -rf "$OUT"; mkdir -p "$OUT"
git archive --format=tar HEAD | gzip -9 > "$OUT/dino-mail-$VERSION.tar.gz"
cp "$OUT/dino-mail-$VERSION.tar.gz" "$OUT/dino-mail.tar.gz"
cp scripts/install.sh "$OUT/install.sh"; chmod +x "$OUT/install.sh"
(cd "$OUT" && sha256sum dino-mail.tar.gz "dino-mail-$VERSION.tar.gz" install.sh > SHA256SUMS)
echo "Built assets in $OUT:"
ls -lh "$OUT"
(cd "$OUT" && cat SHA256SUMS)
if [ "$MODE" = "--publish" ]; then
  if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then echo "tag $TAG already exists" >&2; exit 1; fi
  BRANCH=$(git branch --show-current)
  git push origin "$BRANCH"
  git tag -a "$TAG" -m "DinoMail $TAG"
  git push origin "$TAG"
  gh release create "$TAG" "$OUT/dino-mail.tar.gz" "$OUT/dino-mail-$VERSION.tar.gz" "$OUT/install.sh" "$OUT/SHA256SUMS" \
    --title "DinoMail v$VERSION" --notes-file "$NOTES"
  echo "Published https://github.com/AdrianTuci1/dino-mail/releases/tag/$TAG"
fi
