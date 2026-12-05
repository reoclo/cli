import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TunnelManager } from "../../../src/tunnels/manager";
import { startControlServer, type ControlServer } from "../../../src/tunnels/control-server";
import { ControlClient } from "../../../src/tunnels/control-client";
import { FakePool } from "../../helpers/fake-pool";
import { VpnError, type VpnStatus } from "../../../src/vpn/status";
import { subscribe } from "../../helpers/events";
import { rejectionOf } from "../../helpers/rejection";

let dir: string;
let server: ControlServer;
let manager: TunnelManager;
let client: ControlClient;
let changed: ((v: VpnStatus) => void) | undefined;
let refusal: VpnError | undefined;
let received: unknown;
const off: VpnStatus = {
  state: "off",
  error: null,
  org: null,
  device: null,
  helper: { installed: true, mesh: true },
  servers: [],
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vpn-control-"));
  const socketPath = join(dir, "control.sock");
  manager = new TunnelManager({
    configPath: join(dir, "tunnels.yaml"),
    createPool: () => new FakePool(),
  });
  refusal = undefined;
  received = undefined;
  server = startControlServer({
    socketPath,
    manager,
    version: "test",
    startedAt: 0,
    stateDir: dir,
    log: () => undefined,
    onShutdown: () => undefined,
    vpn: {
      status: () => Promise.resolve(off),
      up: (target) => {
        received = target;
        if (refusal) return Promise.reject(refusal);
        const view = { ...off, state: "connecting" as const, org: target.org };
        changed?.(view);
        return Promise.resolve(view);
      },
      down: (forget) => {
        received = forget;
        return Promise.resolve(off);
      },
      onChange: (fn) => {
        changed = fn;
        return () => {
          changed = undefined;
        };
      },
    },
  });
  client = new ControlClient(socketPath);
});
afterEach(async () => {
  await server.stop();
  await manager.stop();
  rmSync(dir, { force: true, recursive: true });
});
it("answers the status contract and sends that same body in the vpn event", async () => {
  expect(await client.vpnStatus()).toEqual(off);
  const event = await subscribe(join(dir, "control.sock"), "event: vpn");
  const result = await client.vpnUp({ org: "acme", name: "laptop" });
  expect(received).toEqual({ org: "acme", name: "laptop" });
  expect(await event.text).toContain(`data: ${JSON.stringify(result)}`);
  expect(await client.vpnDown(true)).toEqual(off);
  expect(received).toBe(true);
});
it("refuses agent callers and malformed bodies before invoking the VPN", async () => {
  const agent = new ControlClient(join(dir, "control.sock"), { client: "mcp" });
  for (const request of [
    () => agent.vpnStatus(),
    () => agent.vpnUp({ org: "acme" }),
    () => agent.vpnDown(false),
  ]) {
    expect(await rejectionOf(request())).toMatchObject({ code: "forbidden", status: 403 });
  }
  for (const body of [{}, { org: "../a" }, { org: "acme", private_key: "secret" }]) {
    expect(await rejectionOf(client.request("POST", "/v1/vpn/up", body))).toMatchObject({
      code: "invalid",
      status: 400,
    });
  }
  expect(
    await rejectionOf(client.request("POST", "/v1/vpn/down", { forget: "yes" })),
  ).toMatchObject({ code: "invalid" });
  expect(received).toBeUndefined();
});
it("returns the documented helper refusal code and accepts an empty down body", async () => {
  refusal = new VpnError("helper_without_mesh", "rerun reoclo hosts setup");
  expect(await rejectionOf(client.vpnUp({ org: "acme" }))).toMatchObject({
    code: "helper_without_mesh",
  });
  expect(await client.request<VpnStatus>("POST", "/v1/vpn/down")).toEqual(off);
  expect(received).toBe(false);
});
