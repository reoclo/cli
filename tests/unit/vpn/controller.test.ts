import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VpnController } from "../../../src/vpn/controller";
import type { VpnApi, DeviceConfig } from "../../../src/vpn/api";
import type { MeshSessionOptions } from "../../../src/vpn/session";
import type { MeshStatus, MeshUp } from "../../../src/hostsd/mesh-protocol";
import { ManualTimers } from "../../helpers/fake-pool";
import { ApiError, NotFoundError } from "../../../src/client/errors";
import { DEVICE_REMOVED_MESSAGE, RELAY_DOWN_MESSAGE } from "../../../src/vpn/status";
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
  let downs = 0;
  let configCalls = 0;
  const publicKeys: string[] = [];
  const createFailures: Error[] = [];
  let removeFailure: Error | undefined;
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
    create: (_name, publicKey) => {
      publicKeys.push(publicKey);
      const failure = createFailures.shift();
      if (failure) return Promise.reject(failure);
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
      if (removeFailure) return Promise.reject(removeFailure);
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
        downs++;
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
    counts: () => ({ enrolled, deleted, configCalls, downs }),
    publicKeys,
    failCreate: (err: Error) => {
      createFailures.push(err);
    },
    failRemove: (err: Error) => {
      removeFailure = err;
    },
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
it("stops a removed device and never enrols it again by itself", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  f.revoke();
  await f.controller.refresh();
  expect(await f.controller.status()).toMatchObject({
    state: "removed",
    error: DEVICE_REMOVED_MESSAGE,
    org: "acme",
    device: null,
    servers: [],
  });
  expect(f.counts()).toMatchObject({ enrolled: 1, downs: 1 });
  expect(f.timers.pending.size).toBe(0);
  const store = new VpnStore(f.dir);
  expect(store.device("acme")).toBeUndefined();
  expect(store.hasKey("acme")).toBe(false);
  await f.controller.refresh();
  expect(f.counts().enrolled).toBe(1);
  expect((await f.controller.status()).state).toBe("removed");
});
it("enrols with a new key pair on an explicit up after a removal", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  f.revoke();
  await f.controller.refresh();
  expect(await f.controller.up({ org: "acme" })).toMatchObject({ state: "on", error: null });
  expect(f.counts().enrolled).toBe(2);
  expect(f.publicKeys).toHaveLength(2);
  expect(f.publicKeys[1]).not.toBe(f.publicKeys[0]);
});
it("uses a new key pair when a daemon restart left a removed device's key behind", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  await f.controller.stop();
  f.revoke();
  await f.controller.up({ org: "acme" });
  expect(f.publicKeys[1]).not.toBe(f.publicKeys[0]);
});
it("retries once with a new key when the server refuses a revoked key", async () => {
  const f = fixture();
  const revoked = new ApiError(409, "device_revoked", "");
  f.failCreate(revoked);
  await f.controller.up({ org: "acme" });
  expect(f.publicKeys).toHaveLength(2);
  expect(f.publicKeys[1]).not.toBe(f.publicKeys[0]);
  const g = fixture();
  g.failCreate(revoked);
  g.failCreate(revoked);
  expect(await rejectionOf(g.controller.up({ org: "acme" }))).toMatchObject({
    code: "api_error",
  });
  expect(g.publicKeys).toHaveLength(2);
});
it("explains a key another device already holds and keeps the key for forget", async () => {
  const f = fixture();
  f.failCreate(new ApiError(409, "key_in_use", ""));
  const err = await rejectionOf(f.controller.up({ org: "acme" }));
  expect(err).toMatchObject({ code: "key_in_use" });
  expect((err as Error).message).toContain("reoclo vpn down --forget");
  expect(new VpnStore(f.dir).hasKey("acme")).toBe(true);
  await f.controller.down(true);
  expect(new VpnStore(f.dir).hasKey("acme")).toBe(false);
});
it("forgets the remote identity before removing keys", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  await f.controller.down(true);
  expect(f.counts().deleted).toBe(1);
  expect(new VpnStore(f.dir).device("acme")).toBeUndefined();
  expect(new VpnStore(f.dir).hasKey("acme")).toBe(false);
});
it("keeps the key and reports it when the server will not remove the device", async () => {
  const f = fixture();
  await f.controller.up({ org: "acme" });
  f.failRemove(new ApiError(500, "boom", ""));
  const err = await rejectionOf(f.controller.down(true));
  expect((err as Error).message).toContain("could not remove this device from Reoclo");
  expect(new VpnStore(f.dir).hasKey("acme")).toBe(true);
  expect(new VpnStore(f.dir).device("acme")?.device_id).toBe(id);
});
it("removes a device whose enrolment response was lost by adopting it first", async () => {
  const f = fixture();
  f.failCreate(new Error("socket hang up"));
  await rejectionOf(f.controller.up({ org: "acme" }));
  const store = new VpnStore(f.dir);
  expect(store.device("acme")).toBeUndefined();
  expect(store.hasKey("acme")).toBe(true);
  await f.controller.down(true);
  expect(f.counts().deleted).toBe(1);
  expect(f.publicKeys[1]).toBe(f.publicKeys[0]);
  expect(store.hasKey("acme")).toBe(false);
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
it("reports a relay authentication failure without stopping the direct peers", async () => {
  const f = fixture();
  const direct = f.config.peers[0];
  if (!direct) throw new Error("fixture has no peer");
  f.setConfig({
    ...f.config,
    peers: [
      direct,
      {
        ...direct,
        name: "relayed",
        public_key: Buffer.alloc(32, 3).toString("base64"),
        endpoint: null,
        needs_relay: true,
        allowed_ips: ["100.64.0.2/32"],
      },
    ],
  });
  await f.controller.up({ org: "acme" });
  const session = f.sessions[0];
  if (!session) throw new Error("relay did not start");
  session.onError("relay refused the credentials");
  expect(await f.controller.status()).toMatchObject({
    state: "on",
    error: "relay refused the credentials",
  });
  f.timers.fire();
  expect(await f.controller.status()).toMatchObject({
    state: "on",
    error: "relay refused the credentials",
    servers: [
      { name: "db", relayed: false },
      { name: "relayed", relayed: true },
    ],
  });
  expect(f.counts().downs).toBe(0);
  expect(f.timers.pending.size).toBe(1);
  session.onOpen();
  expect(await f.controller.status()).toMatchObject({ state: "on", error: null });
});
it("names a dropped relay and marks relayed servers stale while direct ones keep the VPN on", async () => {
  const f = fixture();
  const relayed = f.config.peers[0];
  if (!relayed) throw new Error("fixture has no peer");
  f.setConfig({
    ...f.config,
    peers: [
      {
        ...relayed,
        name: "direct",
        public_key: Buffer.alloc(32, 4).toString("base64"),
        allowed_ips: ["100.64.0.3/32"],
      },
      { ...relayed, name: "relayed", endpoint: null, needs_relay: true },
    ],
  });
  await f.controller.up({ org: "acme" });
  const session = f.sessions[0];
  if (!session) throw new Error("relay did not start");
  session.onOpen();
  expect(await f.controller.status()).toMatchObject({
    state: "on",
    error: null,
    servers: [{ name: "direct" }, { name: "relayed", relayed: true, health: "healthy" }],
  });
  session.onDisconnect();
  expect(await f.controller.status()).toMatchObject({
    state: "on",
    error: RELAY_DOWN_MESSAGE,
    servers: [{ name: "direct" }, { name: "relayed", relayed: true, health: "stale" }],
  });
  expect(f.counts().downs).toBe(0);
  session.onOpen();
  expect(await f.controller.status()).toMatchObject({
    state: "on",
    error: null,
    servers: [{ name: "direct" }, { name: "relayed", health: "healthy" }],
  });
});
it("reports an error when the relay fails and every server needs it", async () => {
  const f = fixture();
  const only = f.config.peers[0];
  if (!only) throw new Error("fixture has no peer");
  f.setConfig({
    ...f.config,
    peers: [{ ...only, endpoint: null, needs_relay: true }],
  });
  await f.controller.up({ org: "acme" });
  const session = f.sessions[0];
  if (!session) throw new Error("relay did not start");
  session.onError("relay refused the credentials");
  expect(await f.controller.status()).toMatchObject({
    state: "error",
    error: "relay refused the credentials",
  });
  expect(f.counts().downs).toBe(0);
});
it("re-checks a device the relay does not know instead of enrolling it again", async () => {
  const f = fixture();
  f.setConfig({
    ...f.config,
    peers: f.config.peers.map((p) => ({ ...p, endpoint: null, needs_relay: true })),
  });
  await f.controller.up({ org: "acme" });
  const session = f.sessions[0];
  if (!session) throw new Error("relay did not start");
  session.onMissing();
  expect((await f.controller.status()).state).toBe("error");
  f.revoke();
  f.timers.fire();
  await f.controller.status();
  expect((await f.controller.status()).state).toBe("removed");
  expect(f.counts().enrolled).toBe(1);
});
