#!/usr/bin/env bash
# Publishes the release for CI_COMMIT_TAG (deploy/release/docker-compose.yml).
# The same gate and publish steps the Woodpecker release step ran.
set -euo pipefail

step() { printf '\n==> %s\n' "$*"; }

step "release $CI_COMMIT_TAG"
bun install --frozen-lockfile

# One bun process per file: mock.module() and REOCLO_CACHE_DIR state leak
# between files on Linux.
step "unit tests"
for f in $(find tests/unit -name "*.test.ts" | sort); do
  echo "==> $f"
  bun test "$f" > /tmp/reoclo-test.log 2>&1 || { cat /tmp/reoclo-test.log; echo "FAILED: $f"; exit 1; }
done

step "typecheck and build"
bun run typecheck
bun run build

# Signed before the checksums, so every channel ships the notarized files.
step "sign and notarize the macOS binaries"
bash scripts/sign-macos.sh

step "checksums"
(cd dist && sha256sum reoclo-* > SHA256SUMS)

step "Gitea and GitHub releases"
bash scripts/release.sh

step "Homebrew tap"
bash scripts/publish-homebrew.sh

step "released $CI_COMMIT_TAG"
