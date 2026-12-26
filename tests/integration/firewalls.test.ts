import { afterEach, beforeEach, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeTestApi, type FakeTestApi, type Routes } from "../helpers/fake-test-api";
import { seedTenantProfile } from "../helpers/seed-profile";

const ENTRY = join(import.meta.dir, "..", "..", "src", "index.ts");
const T = "00000000-0000-0000-0000-00000000aaaa";
const HCLOUD = "66666666-6666-6666-6666-666666666666";
const AWS = "77777777-7777-7777-7777-777777777777";
const SID = "aaaaaaaa-0000-4000-8000-000000000001";
const FWS = `/tenants/${T}/cloud-credentials/${HCLOUD}/firewalls`;
const SERVER = `/tenants/${T}/servers/${SID}`;

let tmp: string;
let api: FakeTestApi | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "reoclo-firewalls-"));
});

afterEach(() => api?.stop());

function serve(routes: Routes): FakeTestApi {
  api = startFakeTestApi({ ...baseRoutes, ...routes });
  seedTenantProfile({ configDir: join(tmp, "config"), apiUrl: api.url, token: api.token });
  return api;
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const r = await $`bun run ${ENTRY} ${args} < /dev/null`
    .cwd(tmp)
    .env({ ...process.env, REOCLO_CONFIG_DIR: join(tmp, "config"), REOCLO_CACHE_DIR: join(tmp, "cache") })
    .nothrow()
    .quiet();
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const writes = (fake: FakeTestApi): Array<{ method: string; path: string; body: unknown }> =>
  fake.requests.filter((r) => r.method !== "GET").map(({ method, path, body }) => ({ method, path, body }));

const conflict = (detail: unknown, status = 409): Response => Response.json({ detail }, { status });

const ssh = { direction: "in", protocol: "tcp", port: "22", addresses: ["0.0.0.0/0", "::/0"], description: "ssh" };
const fw = {
  id: "1234",
  name: "web",
  provider: "hetzner",
  region: null,
  network_id: null,
  description: null,
  rules: [ssh],
  other_rules: ["in esp from 0.0.0.0/0"],
  instance_ids: ["987"],
  labels: { team: "ops" },
};
const machine = {
  server_id: SID,
  backend: "ufw",
  active: true,
  default_incoming: "deny",
  default_outgoing: "allow",
  rules: [
    { rule: "allow 22/tcp", action: "allow", direction: "in", comment: null, managed_by: null, removable: true },
    { rule: "allow 51820/udp", action: "allow", direction: "in", comment: "reoclo mesh", managed_by: "mesh", removable: false },
  ],
  network_access_mode: "public",
  writable: true,
  read_at: "2026-12-23T10:00:00Z",
};
const attached = { provider: "hetzner", instance_id: "987", region: null, firewalls: [fw] };
const baseRoutes: Routes = {
  [`GET /tenants/${T}/cloud-credentials`]: [
    { id: HCLOUD, label: "hetzner-main", provider: "hetzner" },
    { id: AWS, label: "aws-prod", provider: "aws" },
  ],
  [`GET /tenants/${T}/servers/`]: [{ id: SID, slug: "web-1", name: "Web 1" }],
  [`GET ${FWS}`]: [fw],
  [`GET ${FWS}/1234`]: fw,
  [`PUT ${FWS}/1234/rules`]: (req) => ({ ...fw, ...(req.body as object) }),
  [`GET ${SERVER}/cloud/firewalls`]: attached,
  [`GET ${SERVER}/firewall`]: machine,
};

test("firewalls ls lists the credential's firewalls, as a table and as one JSON object per line", async () => {
  const fake = serve({});
  const text = await cli(["-o", "text", "firewalls", "ls", "--credential", "hetzner-main"]);
  expect(text.code).toBe(0);
  expect(text.out).toMatch(/ID\s+NAME\s+REGION\s+RULES\s+INSTANCES\n1234\s+web\s+1\s+1/);
  const json = await cli(["-o", "json", "firewalls", "list", "--credential", HCLOUD]);
  expect(json.out.trim().split("\n").map((l) => JSON.parse(l) as unknown)).toEqual([fw]);
  expect(fake.calls("GET", FWS).every((r) => !r.query.has("region"))).toBe(true);
});

test("firewalls get shows the rules table, the read-only provider rules and the instances", async () => {
  serve({});
  const r = await cli(["-o", "text", "firewalls", "get", "1234", "--credential", "hetzner-main"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("labels    team=ops");
  expect(r.out).toMatch(/DIR\s+PROTO\s+PORT\s+ADDRESSES\s+DESCRIPTION\nin\s+tcp\s+22\s+0\.0\.0\.0\/0, ::\/0\s+ssh/);
  expect(r.out).toContain("No outbound rules: all outbound traffic is allowed.");
  expect(r.out).toContain("other rules (Reoclo shows these and never changes them):\n  in esp from 0.0.0.0/0");
  expect(r.out).toContain("applied to: 987");
  expect(JSON.parse((await cli(["-o", "json", "firewalls", "get", "1234", "--credential", "hetzner-main"])).out)).toEqual(fw);
});

test("an AWS credential needs --region, which then goes on every call", async () => {
  const awsFws = `/tenants/${T}/cloud-credentials/${AWS}/firewalls`;
  const fake = serve({ [`GET ${awsFws}/sg-1`]: { ...fw, id: "sg-1", provider: "aws", region: "eu-west-1" } });
  const missing = await cli(["firewalls", "get", "sg-1", "--credential", "aws-prod"]);
  expect(missing.code).toBe(2);
  expect(missing.err).toContain("--region is required");
  expect(fake.calls("GET", `${awsFws}/sg-1`)).toHaveLength(0);
  expect((await cli(["firewalls", "get", "sg-1", "--credential", "aws-prod", "--region", "eu-west-1"])).code).toBe(0);
  expect(fake.calls("GET", `${awsFws}/sg-1`).map((r) => r.query.get("region"))).toEqual(["eu-west-1"]);
});

test("firewalls create sends the rules from the file and the flags, in that order", async () => {
  const fake = serve({ [`POST ${FWS}`]: (req) => ({ ...fw, id: "5678", ...(req.body as object) }) });
  const file = join(tmp, "rules.json");
  writeFileSync(file, JSON.stringify([ssh]));
  const r = await cli([
    "-o", "text", "firewalls", "create", "edge", "--credential", "hetzner-main", "--description", "edge nodes",
    "--rules-file", file, "--rule", "in:tcp:443", "--rule", "out:any@10.0.0.0/8",
  ]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ created firewall edge (5678) with 3 rules");
  expect(writes(fake)).toEqual([{
    method: "POST",
    path: FWS,
    body: {
      name: "edge",
      description: "edge nodes",
      rules: [
        ssh,
        { direction: "in", protocol: "tcp", port: "443", addresses: ["0.0.0.0/0", "::/0"], description: null },
        { direction: "out", protocol: "any", port: null, addresses: ["10.0.0.0/8"], description: null },
      ],
    },
  }]);
});

test("a bad rule SPEC exits 2 before any request", async () => {
  const fake = serve({});
  const r = await cli(["firewalls", "create", "edge", "--credential", "hetzner-main", "--rule", "in:icmp:8"]);
  expect(r.code).toBe(2);
  expect(r.err).toContain("only tcp and udp rules take a port");
  expect(fake.requests).toHaveLength(0);
});

test("firewalls rules add merges into the current rules and puts the whole set", async () => {
  const fake = serve({});
  const r = await cli(["-o", "text", "firewalls", "rules", "add", "1234", "--credential", "hetzner-main", "--rule", "in:tcp:22@10.0.0.0/8", "--rule", "in:udp:51820"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ web (1234) now has 2 rules");
  expect(writes(fake)).toEqual([{
    method: "PUT",
    path: `${FWS}/1234/rules`,
    body: {
      rules: [
        { ...ssh, addresses: ["0.0.0.0/0", "10.0.0.0/8", "::/0"] },
        { direction: "in", protocol: "udp", port: "51820", addresses: ["0.0.0.0/0", "::/0"], description: null },
      ],
    },
  }]);
});

test("firewalls rules rm drops a rule left with no addresses, and refuses an address the rule does not admit", async () => {
  const fake = serve({});
  expect((await cli(["firewalls", "rules", "rm", "1234", "--credential", "hetzner-main", "--rule", "in:tcp:22"])).code).toBe(0);
  expect(writes(fake)).toEqual([{ method: "PUT", path: `${FWS}/1234/rules`, body: { rules: [] } }]);
  const typo = await cli(["firewalls", "rules", "rm", "1234", "--credential", "hetzner-main", "--rule", "in:tcp:2222"]);
  expect(typo.code).toBe(5);
  expect(typo.err).toContain("no inbound tcp 2222 rule admits 0.0.0.0/0, ::/0");
  expect(writes(fake)).toHaveLength(1);
});

test("firewalls rules set replaces the rule set only once confirmed", async () => {
  const fake = serve({});
  const args = ["firewalls", "rules", "set", "1234", "--credential", "hetzner-main", "--rule", "in:tcp:443"];
  const refused = await cli(args);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("--yes");
  expect(writes(fake)).toEqual([]);
  expect((await cli([...args, "--yes"])).code).toBe(0);
  expect(writes(fake)).toEqual([{
    method: "PUT",
    path: `${FWS}/1234/rules`,
    body: { rules: [{ direction: "in", protocol: "tcp", port: "443", addresses: ["0.0.0.0/0", "::/0"], description: null }] },
  }]);
  expect((await cli(["firewalls", "rules", "set", "1234", "--credential", "hetzner-main", "--yes"])).code).toBe(2);
});

test("firewalls rm deletes once confirmed and says to detach first when the firewall is still applied", async () => {
  const ok = serve({ [`DELETE ${FWS}/1234`]: null });
  const r = await cli(["-o", "text", "firewalls", "rm", "1234", "--credential", "hetzner-main", "--yes"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ deleted firewall 1234");
  expect(writes(ok)).toEqual([{ method: "DELETE", path: `${FWS}/1234`, body: undefined }]);
  api?.stop();

  serve({ [`DELETE ${FWS}/1234`]: () => conflict("firewall 1234 is still applied to 1 server") });
  const busy = await cli(["firewalls", "delete", "1234", "--credential", "hetzner-main", "--yes"]);
  expect(busy.code).toBe(1);
  expect(busy.err).toContain("firewall 1234 is still applied to 1 server");
  expect(busy.err).toContain("reoclo firewalls detach 1234 <server>");
});

test("firewalls attach and detach go through the server's cloud link", async () => {
  const fake = serve({
    [`POST ${SERVER}/cloud/firewalls`]: attached,
    [`DELETE ${SERVER}/cloud/firewalls/1234`]: { ...attached, firewalls: [] },
  });
  const on = await cli(["-o", "text", "firewalls", "attach", "1234", "web-1"]);
  expect(on.out).toContain("✓ attached firewall 1234 to web-1. It now has 1 firewall: web.");
  const off = await cli(["-o", "text", "firewalls", "detach", "1234", "web-1"]);
  expect(off.out).toContain("✓ detached firewall 1234 from web-1. It now has 0 firewalls.");
  expect(writes(fake)).toEqual([
    { method: "POST", path: `${SERVER}/cloud/firewalls`, body: { firewall_id: "1234" } },
    { method: "DELETE", path: `${SERVER}/cloud/firewalls/1234`, body: undefined },
  ]);
});

test("servers firewall show prints both layers", async () => {
  serve({});
  const r = await cli(["-o", "text", "servers", "firewall", "show", "web-1"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("upstream firewalls on hetzner instance 987: 1 applied");
  expect(r.out).toContain("in esp from 0.0.0.0/0");
  expect(r.out).toContain("machine firewall (ufw): active, incoming deny, outgoing allow");
  expect(r.out).toMatch(/allow 51820\/udp\s+in\s+reoclo mesh\s+mesh\s+no/);
  const machineOnly = await cli(["-o", "text", "servers", "firewall", "show", "web-1", "--machine-only"]);
  expect(machineOnly.out).not.toContain("upstream firewalls");
});

test("servers firewall show skips a layer it cannot read, and the JSON keeps both keys", async () => {
  serve({
    [`GET ${SERVER}/cloud/firewalls`]: () => conflict("server has no cloud provider", 400),
    [`GET ${SERVER}/firewall`]: () => conflict({ code: "runner_required", message: "needs a runner" }),
  });
  const text = await cli(["-o", "text", "servers", "firewall", "show", "web-1"]);
  expect(text.code).toBe(0);
  expect(text.out).toContain("upstream firewalls: not shown. server has no cloud provider");
  expect(text.out).toContain("machine firewall: the machine firewall is read and changed through the runner");
  const json = await cli(["-o", "json", "servers", "firewall", "show", "web-1"]);
  expect(JSON.parse(json.out)).toEqual({ upstream: null, machine: null });
  expect(json.err).toContain("server has no cloud provider");
});

test("servers firewall show notes a provider whose firewalls Reoclo does not manage", async () => {
  serve({ [`GET ${SERVER}/cloud/firewalls`]: () => conflict("Reoclo does not manage digitalocean firewalls yet.", 422) });
  const r = await cli(["-o", "text", "servers", "firewall", "show", "web-1"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("upstream firewalls: not shown. Reoclo does not manage digitalocean firewalls yet.");
  expect(r.out).toContain("machine firewall (ufw): active");
});

test("servers firewall show passes other errors through", async () => {
  serve({ [`GET ${SERVER}/firewall`]: () => conflict("runner disconnected", 503) });
  const r = await cli(["servers", "firewall", "show", "web-1"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("runner disconnected");
});

test("servers firewall allow sends the rule and explains a tunnels-only server", async () => {
  const fake = serve({ [`POST ${SERVER}/firewall/rules`]: machine });
  const r = await cli(["-o", "text", "servers", "firewall", "allow", "web-1", "8000:8100", "--proto", "tcp", "--from", "10.0.0.0/8", "--limit"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ added 'limit 8000:8100/tcp from 10.0.0.0/8' on web-1");
  expect(writes(fake)).toEqual([{
    method: "POST",
    path: `${SERVER}/firewall/rules`,
    body: { action: "limit", port: "8000:8100", protocol: "tcp", source: "10.0.0.0/8" },
  }]);
  expect((await cli(["servers", "firewall", "allow", "web-1", "80,443"])).code).toBe(2);
  api?.stop();

  serve({ [`POST ${SERVER}/firewall/rules`]: () => conflict({ code: "server_tunnels_only", message: "tunnels only" }) });
  const refused = await cli(["servers", "firewall", "allow", "web-1", "22"]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("reoclo servers network set web-1 public");
});

test("servers firewall rm deletes a listed rule by its text and refuses a mesh rule", async () => {
  const fake = serve({ [`DELETE ${SERVER}/firewall/rules`]: { ...machine, rules: machine.rules.slice(1) } });
  const mesh = await cli(["servers", "firewall", "rm", "web-1", "allow 51820/udp", "--yes"]);
  expect(mesh.code).toBe(2);
  expect(mesh.err).toContain("belongs to Reoclo's mesh");
  const unknown = await cli(["servers", "firewall", "rm", "web-1", "allow 80/tcp", "--yes"]);
  expect(unknown.code).toBe(5);
  expect(unknown.err).toContain("Its rules: allow 22/tcp; allow 51820/udp");
  expect(writes(fake)).toEqual([]);

  const r = await cli(["-o", "text", "servers", "firewall", "rm", "web-1", "allow 22/tcp", "--yes"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ removed 'allow 22/tcp' from web-1");
  expect(fake.calls("DELETE", `${SERVER}/firewall/rules`).map((req) => req.query.get("rule"))).toEqual(["allow 22/tcp"]);
});
