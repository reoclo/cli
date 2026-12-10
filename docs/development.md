# Development

## Building from source

Requires [Bun](https://bun.sh) 1.3+ and Go. Go builds the bundled wireguard-go from upstream tag `0.0.20250522`, pinned to commit `f333402bd9cbe0f3eeb02507bd14e23d7d639280`.

```bash
git clone https://github.com/reoclo/cli.git
cd cli
bun install
bun run build           # produces dist/reoclo-{platform}
```

Each supported macOS and Linux binary embeds its matching wireguard-go asset. The build prints each asset's SHA-256 and writes `dist/WIREGUARD-SHA256SUMS`. Missing Go fails the build with an installation instruction. For a local build, `REOCLO_WIREGUARD_GO=/absolute/path/to/wireguard-go bun run build darwin-arm64` uses an existing binary; it must match the requested target. No VPN binary is bundled for Windows.

The release image (`deploy/release/Dockerfile`) carries Go 1.23.5 for the build.

Run the privileged Linux helper integration separately with `bun run scripts/test-vpn-linux.ts`. It builds a probe and starts a labeled Docker container in its own network namespace. The probe uses real UAPI calls and kernel routes, then tears the interface down. The script removes its container and image, and reports a skip if Docker is unavailable. It never installs a helper on the host.

Run tests and typecheck the way the release step does, one bun process per test file (mocked modules and the cache directory leak between files on Linux, and a single `bun test` can hang):

```bash
for f in $(find tests/unit -name "*.test.ts" | sort); do bun test "$f" < /dev/null || echo "FAILED: $f"; done
bun run typecheck
bun run skills:check
```

Nothing checks a pull request: Woodpecker was retired on 2026-12-07 and Gitea Actions on 2026-12-10, and running CI on Reoclo itself is planned. Run these before merging, and post the results on the pull request.

A local build leaves the macOS binaries signed ad hoc. Releases are built when a `vX.Y.Z` tag is pushed: the tag reaches the LTS deployer, whose stack `cli-release` runs `deploy/release/publish.sh`. It reruns the unit tests, typecheck and build, signs and notarizes the macOS binaries with `scripts/sign-macos.sh` before it writes `SHA256SUMS`, then publishes the GitHub release and the Homebrew formula. npm publishes from the GitHub release.
