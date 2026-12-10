#!/usr/bin/env bash
# Release script for reoclo-cli.
#
# Publishes the current tag as a release on both mirrors:
#   - Gitea  (git.boxpositron.dev/reoclo/reoclo-cli)
#   - GitHub (github.com/reoclo/cli)
#
# Required env:
#   CI_COMMIT_TAG    — the pushed tag (e.g. v0.19.0), set by the cli-release publisher (deploy/release/docker-compose.yml)
#   GITEA_API_URL    — e.g. https://git.boxpositron.dev/api/v1
#   GITEA_REPO       — e.g. reoclo/reoclo-cli
#   GITHUB_REPO      — e.g. reoclo/cli
#   GITEA_TOKEN      — Gitea release token, from the deployer's cli-release secret project
#   GITHUB_TOKEN     — GitHub release token, from the deployer's cli-release secret project
#
# Pre-built artifacts expected at:
#   dist/SHA256SUMS
#   dist/reoclo-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,linux-x64-musl,windows-x64.exe}
#
# Idempotent on rerun: an existing release with the same tag is reused, and
# assets that are already attached are skipped.

set -euo pipefail

TAG="${CI_COMMIT_TAG:?CI_COMMIT_TAG must be set (this script must run on a tag event)}"
NAME="$TAG"
BODY="Release $TAG"

# Version guard (REO-85): the tag must equal `v$(package.json version)` on the
# tagged commit, so a published binary can never disagree with the version it
# reports. A tag that ran ahead of (or behind) the bump fails here, loudly,
# before anything is published.
PKG_VERSION="$(jq -r '.version' package.json)"
if [ "$TAG" != "v$PKG_VERSION" ]; then
  echo "ERROR: tag $TAG does not match package.json version (v$PKG_VERSION)." >&2
  echo "Re-tag as v$PKG_VERSION, or bump package.json to match the tag, then re-run." >&2
  exit 1
fi
echo "==> Version guard OK: $TAG matches package.json (v$PKG_VERSION)"

ASSETS=(
  "dist/SHA256SUMS"
  "dist/reoclo-darwin-arm64"
  "dist/reoclo-darwin-x64"
  "dist/reoclo-linux-arm64"
  "dist/reoclo-linux-x64"
  "dist/reoclo-linux-x64-musl"
  "dist/reoclo-windows-x64.exe"
  "packaging/install.sh"
)

for f in "${ASSETS[@]}"; do
  [ -f "$f" ] || { echo "missing artifact: $f"; exit 1; }
done

echo "==> Releasing $TAG"

# ---------------------------------------------------------------------------
# Gitea
# ---------------------------------------------------------------------------

echo "==> Gitea: ensure release for $TAG"

GITEA_RELEASE_ID=$(curl -fsS \
  -H "Authorization: token $GITEA_TOKEN" \
  "$GITEA_API_URL/repos/$GITEA_REPO/releases/tags/$TAG" 2>/dev/null \
  | jq -r '.id // empty' || true)

if [ -z "${GITEA_RELEASE_ID:-}" ]; then
  GITEA_RELEASE_ID=$(curl -fsS -X POST \
    -H "Authorization: token $GITEA_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg t "$TAG" --arg n "$NAME" --arg b "$BODY" \
          '{tag_name:$t,name:$n,body:$b,draft:false,prerelease:false}')" \
    "$GITEA_API_URL/repos/$GITEA_REPO/releases" | jq -r '.id')
  echo "  Gitea release created: $GITEA_RELEASE_ID"
else
  echo "  Gitea release exists: $GITEA_RELEASE_ID"
fi

EXISTING_GITEA_ASSETS=$(curl -fsS \
  -H "Authorization: token $GITEA_TOKEN" \
  "$GITEA_API_URL/repos/$GITEA_REPO/releases/$GITEA_RELEASE_ID/assets" \
  | jq -r '.[].name')

# A single Gitea asset upload must NOT abort the whole release: the Gitea
# instance rejects large attachments (e.g. the ~126MB windows .exe → HTTP 500),
# and if that killed the script the GitHub mirror below — the source of truth
# for `install.sh`, Homebrew, and the deploy-sync action — would never publish.
# Tolerate per-asset Gitea failures here; GitHub stays strict.
GITEA_UPLOAD_FAILS=0
for f in "${ASSETS[@]}"; do
  name="$(basename "$f")"
  if printf '%s\n' "$EXISTING_GITEA_ASSETS" | grep -Fxq "$name"; then
    echo "  • Gitea $name — already present, skipping"
    continue
  fi
  echo "  • Gitea $name — uploading"
  if ! curl -fsS -X POST \
    -H "Authorization: token $GITEA_TOKEN" \
    -F "attachment=@$f" \
    "$GITEA_API_URL/repos/$GITEA_REPO/releases/$GITEA_RELEASE_ID/assets?name=$name" \
    > /dev/null; then
    echo "  ⚠ Gitea $name — upload failed (likely the Gitea attachment-size limit); continuing — GitHub mirror is authoritative"
    GITEA_UPLOAD_FAILS=$((GITEA_UPLOAD_FAILS + 1))
  fi
done

# ---------------------------------------------------------------------------
# GitHub
# ---------------------------------------------------------------------------

echo "==> GitHub: ensure release for $TAG"

GH_API="https://api.github.com"
GH_UPLOAD="https://uploads.github.com"

GH_RELEASE=$(curl -fsS \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "$GH_API/repos/$GITHUB_REPO/releases/tags/$TAG" 2>/dev/null || echo "")

GH_RELEASE_ID=$(echo "$GH_RELEASE" | jq -r '.id // empty' 2>/dev/null || echo "")

if [ -z "${GH_RELEASE_ID:-}" ]; then
  GH_RELEASE=$(curl -fsS -X POST \
    -H "Authorization: Bearer $GITHUB_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg t "$TAG" --arg n "$NAME" --arg b "$BODY" \
          '{tag_name:$t,name:$n,body:$b,draft:false,prerelease:false}')" \
    "$GH_API/repos/$GITHUB_REPO/releases")
  GH_RELEASE_ID=$(echo "$GH_RELEASE" | jq -r '.id')
  echo "  GitHub release created: $GH_RELEASE_ID"
else
  echo "  GitHub release exists: $GH_RELEASE_ID"
fi

EXISTING_GH_ASSETS=$(echo "$GH_RELEASE" | jq -r '.assets[]?.name')

for f in "${ASSETS[@]}"; do
  name="$(basename "$f")"
  if printf '%s\n' "$EXISTING_GH_ASSETS" | grep -Fxq "$name"; then
    echo "  • GitHub $name — already present, skipping"
    continue
  fi
  echo "  • GitHub $name — uploading"
  curl -fsS -X POST \
    -H "Authorization: Bearer $GITHUB_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    -H "Content-Type: application/octet-stream" \
    --data-binary "@$f" \
    "$GH_UPLOAD/repos/$GITHUB_REPO/releases/$GH_RELEASE_ID/assets?name=$name" \
    > /dev/null
done

if [ "${GITEA_UPLOAD_FAILS:-0}" -gt 0 ]; then
  echo "==> Note: $GITEA_UPLOAD_FAILS Gitea asset upload(s) failed (e.g. the large windows binary — Gitea attachment limit). The GitHub release is complete; raise the Gitea attachment max-size to mirror those too."
fi

echo "==> Done."
