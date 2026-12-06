import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { buildWireguard } from "./wireguard";

if (!Bun.which("docker")) {
  console.log("SKIP: Docker is not installed; privileged VPN integration was not run");
  process.exit(0);
}
const info = await $`docker info --format "{{.Architecture}}"`.nothrow().quiet();
if (info.exitCode !== 0) {
  console.log("SKIP: Docker is unavailable; privileged VPN integration was not run");
  process.exit(0);
}
const arch = info.stdout.toString().trim() === "aarch64" ? "arm64" : "x64";
const target = `linux-${arch}`;
const assets = await buildWireguard([target]);
const binary = assets.get(target);
if (!binary) throw new Error("wireguard-go build did not produce the Linux asset");
mkdirSync("dist", { recursive: true });
const context = mkdtempSync(resolve("dist/vpn-integration-"));
const name = `reoclo-vpn-test-${randomUUID()}`;
const image = `${name}:local`;
try {
  const result = await Bun.build({
    entrypoints: ["tests/helpers/vpn-linux.ts"],
    compile: {
      target: arch === "arm64" ? "bun-linux-arm64-musl" : "bun-linux-x64-musl",
      outfile: `${context}/vpn-linux`,
    },
  });
  if (!result.success)
    throw new AggregateError(result.logs, "could not compile the Linux integration probe");
  await Bun.write(`${context}/wireguard-go`, Bun.file(binary));
  await $`docker build --label reoclo.test=reo-851 --tag ${image} --file tests/helpers/vpn-linux.Dockerfile ${context}`;
  await $`docker run --rm --name ${name} --label reoclo.test=reo-851 --privileged --network none ${image}`;
} finally {
  await $`docker rm --force ${name}`.nothrow().quiet();
  await $`docker image rm ${image}`.nothrow().quiet();
  rmSync(context, { recursive: true, force: true });
}
