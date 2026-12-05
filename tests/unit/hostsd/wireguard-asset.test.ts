import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHostsd } from "../../../src/hostsd/install";
import { sandboxPaths } from "../../../src/hostsd/paths";
import { readConfig } from "../../../src/hostsd/main";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("installs the supplied wireguard asset beside the helper in a version 2 config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reoclo-wg-asset-"));
  dirs.push(dir);
  const paths = sandboxPaths(dir);
  const source = join(dir, "cli");
  writeFileSync(source, "cli");
  await installHostsd({
    uid: process.getuid?.() ?? 0,
    allowSuffixes: [],
    port443: false,
    sourceBinary: source,
    platform: "linux",
    paths,
    wireguardBytes: new TextEncoder().encode("wireguard"),
    run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
  });
  const cfg = readConfig(paths.config);
  expect(cfg.version).toBe(2);
  if (cfg.version !== 2 || !cfg.mesh) throw new Error("no mesh config");
  expect(cfg.mesh.wireguard_go).toBe(`${paths.binary}-wireguard-go`);
  expect(readFileSync(cfg.mesh.wireguard_go, "utf8")).toBe("wireguard");
  expect(statSync(cfg.mesh.wireguard_go).mode & 0o777).toBe(0o755);
});
