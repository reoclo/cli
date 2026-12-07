import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedTenantProfile } from "../../helpers/seed-profile";
import { DeviceConfigSchema, enrolConflict, vpnApi } from "../../../src/vpn/api";
import { rejectionOf } from "../../helpers/rejection";
import { serverStatus } from "../../../src/vpn/status";

const id = "00000000-0000-4000-8000-000000000001";
const tenant = "00000000-0000-4000-8000-000000000002";
const key = Buffer.alloc(32, 2).toString("base64");
const config = {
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
it("uses the tenant device routes with a public key only and parses the API response", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-api-"));
  const saved = process.env.REOCLO_CONFIG_DIR;
  process.env.REOCLO_CONFIG_DIR = dir;
  const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      calls.push({
        method: req.method,
        path: new URL(req.url).pathname,
        body: req.method === "POST" ? ((await req.json()) as unknown) : null,
        auth: req.headers.get("authorization"),
      });
      return req.method === "POST"
        ? Response.json({ device: { id, name: "laptop" }, config })
        : req.method === "DELETE"
          ? new Response(null, { status: 204 })
          : Response.json(config);
    },
  });
  try {
    seedTenantProfile({
      configDir: dir,
      apiUrl: server.url.toString(),
      token: "test-user-token",
      tenantId: tenant,
    });
    const api = await vpnApi({ org: "acme" }, "https://direct.example.test");
    expect((await api.create("laptop", key)).config).toEqual(config);
    expect(await api.config(id)).toEqual(config);
    await api.remove(id);
    const path = `/mcp/tenants/${tenant}/mesh/devices`;
    expect(calls).toEqual([
      {
        method: "POST",
        path,
        body: { name: "laptop", public_key: key },
        auth: "Bearer test-user-token",
      },
      { method: "GET", path: `${path}/${id}/config`, body: null, auth: "Bearer test-user-token" },
      { method: "DELETE", path: `${path}/${id}`, body: null, auth: "Bearer test-user-token" },
    ]);
    expect(await api.credentials(false)).toEqual({
      url: "https://direct.example.test",
      token: "test-user-token",
    });
  } finally {
    await server.stop();
    if (saved === undefined) delete process.env.REOCLO_CONFIG_DIR;
    else process.env.REOCLO_CONFIG_DIR = saved;
    rmSync(dir, { force: true, recursive: true });
  }
});
it("rejects unsafe or incomplete server configuration at the API boundary", () => {
  const peer = config.peers[0];
  expect(
    DeviceConfigSchema.safeParse({
      ...config,
      peers: [{ ...peer, allowed_ips: ["100.64.0.0/10"] }],
    }).success,
  ).toBe(false);
  expect(
    DeviceConfigSchema.safeParse({ ...config, peers: [{ ...peer, endpoint: null }] }).success,
  ).toBe(false);
  expect(
    DeviceConfigSchema.safeParse({
      ...config,
      peers: [{ ...peer, endpoint: null, needs_relay: true }],
    }).success,
  ).toBe(true);
});
it.each([
  { latest: 0, health: "never", at: null },
  { latest: 699, health: "stale", at: "1970-01-01T00:11:39.000Z" },
  { latest: 701, health: "healthy", at: "1970-01-01T00:11:41.000Z" },
])("maps handshake $latest to $health", ({ latest, health, at }) => {
  expect(
    serverStatus(
      config,
      {
        running: true,
        peers: [{ public_key: key, latest_handshake: latest, rx_bytes: 0, tx_bytes: 0 }],
      },
      1_000_000,
    )[0],
  ).toMatchObject({ last_handshake_at: at, health });
});

it("reads the enrolment conflict code from a 409 and parses an adopted 200", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-api-"));
  const saved = process.env.REOCLO_CONFIG_DIR;
  process.env.REOCLO_CONFIG_DIR = dir;
  let conflict: string | undefined = "key_in_use";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      conflict
        ? Response.json({ detail: { code: conflict } }, { status: 409 })
        : Response.json({ device: { id, name: "laptop" }, config }, { status: 200 }),
  });
  try {
    seedTenantProfile({
      configDir: dir,
      apiUrl: server.url.toString(),
      token: "test-user-token",
      tenantId: tenant,
    });
    const api = await vpnApi({ org: "acme" }, "https://direct.example.test");
    expect(enrolConflict(await rejectionOf(api.create("laptop", key)))).toBe("key_in_use");
    conflict = "device_revoked";
    expect(enrolConflict(await rejectionOf(api.create("laptop", key)))).toBe("device_revoked");
    conflict = undefined;
    expect((await api.create("laptop", key)).device.id).toBe(id);
  } finally {
    await server.stop();
    if (saved === undefined) delete process.env.REOCLO_CONFIG_DIR;
    else process.env.REOCLO_CONFIG_DIR = saved;
    rmSync(dir, { force: true, recursive: true });
  }
});
