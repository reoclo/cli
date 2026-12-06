import { afterEach, beforeEach, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startControlServer, type ControlServer } from "../../src/tunnels/control-server";
import { TunnelManager } from "../../src/tunnels/manager";
import { FakePool } from "../helpers/fake-pool";
import type { VpnStatus } from "../../src/vpn/status";
import { VpnError } from "../../src/vpn/status";

let dir: string;
let server: ControlServer;
let manager: TunnelManager;
let received: unknown;
let refuse = false;
const off: VpnStatus = {
  state: "off",
  error: null,
  org: null,
  device: null,
  helper: { installed: true, mesh: true },
  servers: [],
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vpn-cli-"));
  manager = new TunnelManager({
    configPath: join(dir, "tunnels.yaml"),
    createPool: () => new FakePool(),
  });
  received = undefined;
  refuse = false;
  server = startControlServer({
    socketPath: join(dir, "tunnels/run/tunneld.sock"),
    manager,
    stateDir: dir,
    version: "test",
    startedAt: 0,
    onShutdown: () => undefined,
    log: () => undefined,
    vpn: {
      status: () => Promise.resolve(off),
      up: (target) => {
        received = target;
        return refuse
          ? Promise.reject(new VpnError("helper_without_mesh", "rerun reoclo hosts setup"))
          : Promise.resolve({ ...off, state: "on", org: target.org });
      },
      down: (forget) => {
        received = forget;
        return Promise.resolve(off);
      },
      onChange: () => () => undefined,
    },
  });
});
afterEach(async () => {
  await server.stop();
  await manager.stop();
  rmSync(dir, { force: true, recursive: true });
});
function cli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bun", ["run", "src/index.ts", "vpn", ...args], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, REOCLO_CONFIG_DIR: dir, REOCLO_CACHE_DIR: join(dir, "cache") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString();
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}
it("prints JSON status without sign-in and text status on request", async () => {
  const json = await cli(["status", "-o", "json"]);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout)).toEqual(off);
  const text = await cli(["status", "-o", "text"]);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("VPN: off");
});
it("sends the org and device name with the selected profile to the daemon", async () => {
  const result = await cli([
    "up",
    "--org",
    "acme",
    "--name",
    "workstation",
    "--profile",
    "work",
    "-o",
    "json",
  ]);
  expect(result.code).toBe(0);
  expect(received).toEqual({ org: "acme", name: "workstation", profile: "work" });
  expect(JSON.parse(result.stdout)).toMatchObject({ state: "on", org: "acme" });
});
it("sends forget and prints the resulting off state", async () => {
  const result = await cli(["down", "--forget", "-o", "json"]);
  expect(result.code).toBe(0);
  expect(received).toBe(true);
  expect(JSON.parse(result.stdout)).toEqual(off);
});
it("reports the daemon refusal as a JSON error with a nonzero exit", async () => {
  refuse = true;
  const result = await cli(["up", "--org", "acme", "-o", "json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({
    error: { code: "helper_without_mesh", message: "rerun reoclo hosts setup" },
  });
});
