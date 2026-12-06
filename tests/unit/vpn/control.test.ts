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
import { FakeDirectory } from "../../helpers/fake-directory";

let dir: string;
let server: ControlServer;
let manager: TunnelManager;
let client: ControlClient;
let changed: ((v: VpnStatus) => void) | undefined;
let refusal: VpnError | undefined;
let received: unknown;
let receivedProfile: string | undefined;
let statuses = 0;
let directory: FakeDirectory;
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
  receivedProfile = undefined;
  statuses = 0;
  directory = new FakeDirectory();
  server = startControlServer({
    directory,
    socketPath,
    manager,
    version: "test",
    startedAt: 0,
    stateDir: dir,
    log: () => undefined,
    onShutdown: () => undefined,
    vpn: {
      status: () => {
        statuses++;
        return Promise.resolve(off);
      },
      up: (target) => {
        received = target;
        if (refusal) return Promise.reject(refusal);
        const view = { ...off, state: "connecting" as const, org: target.org };
        changed?.(view);
        return Promise.resolve(view);
      },
      down: (forget, profile) => {
        received = forget;
        receivedProfile = profile;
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

it("answers 401 signed_out for a pinned profile with no session and never falls back", async () => {
  directory.profiles = new Set(["work"]);
  for (const request of [
    () => client.vpnStatus("gone"),
    () => client.vpnUp({ org: "acme", profile: "gone" }),
    () => client.vpnDown(true, "gone"),
    () => client.orgs("gone"),
  ]) {
    expect(await rejectionOf(request())).toMatchObject({ code: "signed_out", status: 401 });
  }
  expect(received).toBeUndefined();
  expect(statuses).toBe(0);
  expect(directory.calls).toEqual([]);
});
it("uses exactly the pinned profile on the vpn and orgs routes", async () => {
  directory.profiles = new Set(["work"]);
  const header = new ControlClient(join(dir, "control.sock"), { profile: "cli-profile" });
  await header.vpnUp({ org: "acme", profile: "work" });
  expect(received).toEqual({ org: "acme", profile: "work" });
  await client.vpnDown(true, "work");
  expect([received, receivedProfile]).toEqual([true, "work"]);
  expect(await client.vpnStatus("work")).toEqual(off);
  expect(await client.orgs("work")).toHaveLength(1);
  expect(directory.calls).toEqual(["orgs work"]);
});
it("keeps the unpinned behaviour: the identity header still picks the profile", async () => {
  const cli = new ControlClient(join(dir, "control.sock"), { profile: "cli-profile" });
  await cli.vpnUp({ org: "acme" });
  expect(received).toEqual({ org: "acme", profile: "cli-profile" });
  await client.vpnDown(false);
  expect([received, receivedProfile]).toEqual([false, undefined]);
  await client.orgs();
  expect(directory.calls).toEqual(["orgs"]);
});
