import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VpnController } from "../../../src/vpn/controller";
import type { VpnApi, DeviceConfig } from "../../../src/vpn/api";
import type { MeshSessionOptions } from "../../../src/vpn/session";
import type { MeshStatus, MeshUp } from "../../../src/hostsd/mesh-protocol";
import { ManualTimers } from "../../helpers/fake-pool";
import { NotFoundError } from "../../../src/client/errors";
import { VpnStore } from "../../../src/vpn/store";
import { rejectionOf } from "../../helpers/rejection";

const id = "00000000-0000-4000-8000-000000000001";
const tenant = "00000000-0000-4000-8000-000000000099";
const key = Buffer.alloc(32, 2).toString("base64");
const dirs: string[] = [];
const controllers: VpnController[] = [];
afterEach(async () => {
  for (const v of controllers.splice(0)) await v.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "vpn-controller-"));
  dirs.push(dir);
  const timers = new ManualTimers();
  let enrolled = 0;
  let deleted = 0;
  let configCalls = 0;
  let missing = false;
  let capable = true;
  let apiGate: Promise<void> | undefined;
  let readGate: Promise<void> | undefined;
  let mesh: MeshStatus = { running: false, peers: [] };
  const applied: Omit<MeshUp, "op">[] = [];
  const sessions: MeshSessionOptions[] = [];
  let config: DeviceConfig = {
    device_id: id,
    address: "100.80.0.1",
    peers: [
      {
        server_id: id,
        name: "db",
        public_key: key,
        endpoint: "192.0.2.1:51820",
        allowed_ips: ["100.64.0.1/32"],
        persistent_keepalive: 25,
        needs_relay: false,
        ports: [],
      },
    ],
  };
  const api: VpnApi = {
    tenantId: tenant,
    profile: "default",
    origin: "https://api.example.test",
    create: (_name, _publicKey) => {
      enrolled++;
      missing = false;
      return Promise.resolve({ device: { id, name: "laptop" }, config });
    },
    config: async () => {
      configCalls++;
      await readGate;
      if (missing) throw new NotFoundError("gone", "");
      return config;
    },
    remove: () => {
      deleted++;
      return Promise.resolve();
    },
    credentials: () => Promise.resolve({ url: "https://direct.example.test", token: "token" }),
  };
  const controller = new VpnController({
    stateDir: dir,
    timers,
    now: () => 1_000_000,
    platform: "linux",
    api: async () => {
      await apiGate;
      return api;
    },
    helper: {
      status: () =>
        Promise.resolve({
          version: "test",
          entries: 0,
          suffixes: [],
          relay: { enabled: false, listening: false },
          mesh: capable,
        }),
      meshUp: (c) => {
        applied.push(c);
        mesh = {
          running: true,
          peers: [{ public_key: key, latest_handshake: 999, rx_bytes: 1, tx_bytes: 2 }],
        };
        return Promise.resolve(mesh);
      },
      meshStatus: () => Promise.resolve(mesh),
      meshDown: () => {
        mesh = { running: false, peers: [] };
        return Promise.resolve(mesh);
      },
    },
    session: (o) => {
      sessions.push(o);
      return { start: () => undefined, stop: () => undefined, send: () => undefined };
    },
  });
  controllers.push(controller);
  return {
    controller,
    dir,
    timers,
    applied,
    sessions,
    counts: () => ({ enrolled, deleted, configCalls }),
    revoke: () => {
      missing = true;
    },
    oldHelper: () => {
      capable = false;
    },
    setConfig: (c: DeviceConfig) => {
      config = c;
    },
    config,
    gateApi: (promise: Promise<void>) => {
      apiGate = promise;
    },
    gateRead: (promise: Promise<void>) => {
      readGate = promise;
    },
    stopHelper: () => {
      mesh = { running: false, peers: [] };
    },
  };
}

it("enrols once, reports the desktop contract and reuses the key on a later up", async () => {
  const f = fixture();
  const events: string[] = [];
  f.controller.onChange((s) => events.push(s.state));
  expect(await f.controller.up({ org: "acme" })).toEqual({
    state: "on",
    error: null,
    org: "acme",
    device: { id, name: "laptop", address: "100.80.0.1" },
    helper: { installed: true, mesh: true },
    servers: [
      {
        name: "db",
        address: "100.64.0.1",
        relayed: false,
        last_handshake_at: new Date(999_000).toISOString(),
        health: "healthy",
      },
    ],
  });
  expect(events).toContain("connecting");
  expect(new VpnStore(f.dir).device("acme")?.device_id).toBe(id);
  expect(f.timers.delays).toContain(30_000);
  await f.controller.down(false);
  expect(await f.controller.status()).toMatchObject({
    state: "off",
    error: null,
    org: null,
    device: null,
    servers: [],
  });
  await f.controller.up({ org: "acme" });
  expect(f.counts().enrolled).toBe(1);
  expect(f.applied[1]?.private_key).toBe(f.applied[0]?.private_key);
});
it("re-enrols after a revoked config and forgets remote identity before removing keys", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  f.revoke();
  await f.controller.refresh();
  expect(f.counts().enrolled).toBe(2);
  await f.controller.down(true);
  expect(f.counts().deleted).toBe(1);
  expect(new VpnStore(f.dir).device("acme")).toBeUndefined();
});
it("requires helper mesh capability before enrolling", async () => {
  const f = fixture();
  f.oldHelper();
  expect(await rejectionOf(f.controller.up({ org: "acme" }))).toMatchObject({
    code: "helper_without_mesh",
  });
  expect(f.counts().enrolled).toBe(0);
  expect(await f.controller.status()).toMatchObject({
    state: "error",
    helper: { installed: true, mesh: false },
  });
});
it("refreshes after reconnect and sends only changed peers to the helper", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  await f.controller.refresh();
  expect(f.applied).toHaveLength(1);
  f.setConfig({ ...f.config, peers: [] });
  await f.controller.refresh();
  expect(f.applied).toHaveLength(2);
  expect((await f.controller.status()).servers).toEqual([]);
});
it("serializes a concurrent down so an in-flight refresh cannot resurrect the interface", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  const refreshed = f.controller.refresh();
  const down = f.controller.down(false);
  await Promise.all([refreshed, down]);
  expect(await f.controller.status()).toMatchObject({ state: "off", org: null });
  expect(f.timers.pending.size).toBe(0);
});
it("cancels an up awaiting credentials without enrolling a new device", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.gateApi(gate.promise);
  const up = f.controller.up({ org: "acme" });
  const down = f.controller.down(false);
  gate.resolve();
  await Promise.all([up, down]);
  expect(f.counts().enrolled).toBe(0);
  expect(f.applied).toHaveLength(0);
});
it("reports a stopped helper interface instead of claiming VPN is on", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  f.stopHelper();
  expect((await f.controller.status()).state).toBe("error");
  await f.controller.refresh();
  expect((await f.controller.status()).state).toBe("on");
});
it("refreshes at the 30 second timer and after the relay reconnects", async () => {
  const f = fixture();
  f.setConfig({
    ...f.config,
    peers: f.config.peers.map((p) => ({ ...p, endpoint: null, needs_relay: true })),
  });
  await f.controller.up({ org: "acme" });
  const session = f.sessions[0];
  if (!session) throw new Error("relay did not start");
  session.onOpen();
  await f.controller.status();
  expect(f.counts().configCalls).toBe(1);
  const before = f.counts().configCalls;
  f.timers.fire();
  await f.controller.status();
  expect(f.counts().configCalls).toBe(before + 1);
  expect(f.applied[0]?.peers[0]?.endpoint).toMatch(/^127\.0\.0\.1:\d+$/);
});
it("keeps a terminal relay authentication failure visible until a new up", async () => {
  const f = fixture();
  f.setConfig({
    ...f.config,
    peers: f.config.peers.map((p) => ({ ...p, endpoint: null, needs_relay: true })),
  });
  await f.controller.up({ org: "acme" });
  const session = f.sessions[0];
  if (!session) throw new Error("relay did not start");
  session.onError("run reoclo login", true);
  await f.controller.status();
  f.timers.fire();
  expect(await f.controller.status()).toMatchObject({ state: "error", error: "run reoclo login" });
  expect(f.timers.pending.size).toBe(0);
});
