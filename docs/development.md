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

Woodpecker prepares Go 1.23.5 from a digest-pinned official image in the shared workspace. Both existing jobs that run the CLI build add that toolchain to PATH. The publishing steps and release channels are unchanged.

Run the privileged Linux helper integration separately with `bun run scripts/test-vpn-linux.ts`. It builds a probe and starts a labeled Docker container in its own network namespace. The probe uses real UAPI calls and kernel routes, then tears the interface down. The script removes its container and image, and reports a skip if Docker is unavailable. It never installs a helper on the host.

Run tests and typecheck:

```bash
bun test tests/unit/
bun run typecheck
```

A local build leaves the macOS binaries signed ad hoc. Releases are built on Woodpecker when a `vX.Y.Z` tag is pushed: the tag pipeline signs and notarizes the macOS binaries with `scripts/sign-macos.sh` before it writes `SHA256SUMS`, then publishes the GitHub release and the Homebrew formula. npm publishes from the GitHub release.
