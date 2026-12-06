import { $ } from "bun";
import type { BunPlugin } from "bun";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";

export const WIREGUARD_TAG = "0.0.20250522";
export const WIREGUARD_COMMIT = "f333402bd9cbe0f3eeb02507bd14e23d7d639280";
const UPSTREAM = "https://git.zx2c4.com/wireguard-go";

export function embedWireguard(path: string | undefined): BunPlugin {
  return {
    name: "wireguard-asset",
    setup(build) {
      build.onLoad({ filter: /[/\\]hostsd[/\\]wireguard-asset\.ts$/ }, () => ({
        loader: "ts",
        contents: path
          ? `import asset from ${JSON.stringify(resolve(path))} with { type: "file" }; export const embeddedWireguard: string | undefined = asset;`
          : "export const embeddedWireguard: string | undefined = undefined;",
      }));
    },
  };
}

export async function buildWireguard(targets: readonly string[]): Promise<Map<string, string>> {
  const override = process.env["REOCLO_WIREGUARD_GO"];
  if (!override && !Bun.which("go"))
    throw new Error(
      "Go is required to bundle wireguard-go. Install Go, or set REOCLO_WIREGUARD_GO to a local binary.",
    );
  mkdirSync("dist", { recursive: true });
  const source = mkdtempSync(resolve("dist/.wireguard-source-"));
  const binaries = new Map<string, string>();
  const sums: string[] = [`wireguard-go ${WIREGUARD_TAG} (${WIREGUARD_COMMIT})`];
  try {
    if (!override) {
      await $`git clone --quiet --depth 1 --branch ${WIREGUARD_TAG} ${UPSTREAM} ${source}`;
      const commit = (await $`git -C ${source} rev-parse HEAD`.text()).trim();
      if (commit !== WIREGUARD_COMMIT)
        throw new Error(`wireguard-go ${WIREGUARD_TAG} does not match its pinned commit`);
    }
    for (const target of targets) {
      if (target.startsWith("windows")) continue;
      const [os, arch] = target.split("-");
      if ((os !== "darwin" && os !== "linux") || (arch !== "arm64" && arch !== "x64"))
        throw new Error(`unsupported WireGuard target: ${target}`);
      const path = resolve(`dist/wireguard-go-${os}-${arch}`);
      if (!binaries.has(`${os}-${arch}`)) {
        if (override) await Bun.write(path, await Bun.file(override).arrayBuffer());
        else
          await $`go build -trimpath -ldflags=-s -o ${path} .`.cwd(source).env({
            ...process.env,
            GOOS: os,
            GOARCH: arch === "x64" ? "amd64" : "arm64",
            CGO_ENABLED: "0",
          });
        const hash = new Bun.CryptoHasher("sha256")
          .update(await Bun.file(path).arrayBuffer())
          .digest("hex");
        const receipt = `${hash}  wireguard-go-${os}-${arch}${override ? " (local override)" : ""}`;
        console.log(`wireguard-go ${WIREGUARD_TAG}: ${receipt}`);
        sums.push(receipt);
        binaries.set(`${os}-${arch}`, path);
      }
      binaries.set(target, path);
    }
    await Bun.write("dist/WIREGUARD-SHA256SUMS", sums.join("\n") + "\n");
    return binaries;
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
}

if (import.meta.main)
  await buildWireguard(
    process.argv.slice(2).length
      ? process.argv.slice(2)
      : ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"],
  );
