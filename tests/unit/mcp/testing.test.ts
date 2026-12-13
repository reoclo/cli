import { expect, test } from "bun:test";
import { z } from "zod";
import { registerTestingTools } from "../../../src/mcp/tools/testing";
import type { McpRegistrationContext, OrgScope } from "../../../src/mcp/tools/context";
import { FakeApi } from "../../helpers/fake-api";

type Registered = { name: string; cb: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };

const T = "T-ACME";
const RUN_ID = "22222222-2222-2222-2222-222222222222";
const JOB_ID = "33333333-3333-3333-3333-333333333333";
const REPO_ID = "11111111-1111-1111-1111-111111111111";
const POOL_ID = "44444444-4444-4444-4444-444444444444";
const STORE_ID = "55555555-5555-5555-5555-555555555555";
const SERVER_A = "66666666-6666-6666-6666-666666666666";
const SERVER_B = "77777777-7777-7777-7777-777777777777";
const CREDENTIAL_ID = "88888888-8888-8888-8888-888888888888";
const ALWAYS_ON = { id: POOL_ID, slug: "ci", mode: "persistent", server_ids: [SERVER_A], provider: null, server_type: null };
const BUCKET = { credential_id: STORE_ID, credential_name: "r2", region: "auto", bucket: "ci-cache", prefix: "flow", cache_retention_days: 7, artifact_retention_days: 30 };

function harness(
  pool: Record<string, unknown> = { id: POOL_ID },
  listed: Array<Record<string, unknown>> = [{ id: POOL_ID, slug: "ci", name: "CI" }],
): { registry: Registered[]; api: FakeApi } {
  const registry: Registered[] = [];
  const server = {
    tool(name: string, ...rest: unknown[]) {
      registry.push({ name, cb: rest[rest.length - 1] as Registered["cb"] });
    },
  };
  const api = new FakeApi()
    .on("GET", `/tenants/${T}/repositories/`, { items: [{ id: REPO_ID, full_name: "acme/web", name: "web" }] })
    .on("GET", `/tenants/${T}/test-pools`, { items: listed, total: listed.length, skip: 0, limit: 100 })
    .on("POST", `/tenants/${T}/test-pools`, (req) => ({ id: POOL_ID, ...(req.body as object) }))
    .on("GET", `/tenants/${T}/servers/`, [
      { id: SERVER_A, slug: "build-1", name: "Build 1" },
      { id: SERVER_B, slug: "build-2", name: "Build 2" },
    ])
    .on("GET", `/tenants/${T}/cloud-credentials`, [{ id: CREDENTIAL_ID, label: "hetzner-main", provider: "hetzner" }])
    .on("GET", `/tenants/${T}/test-pools/${POOL_ID}`, pool)
    .on("PATCH", `/tenants/${T}/test-pools/${POOL_ID}`, (req) => ({ id: POOL_ID, ...(req.body as object) }))
    .on("GET", `/tenants/${T}/storage-credentials`, { items: [{ id: STORE_ID, name: "r2" }], total: 1, skip: 0, limit: 100 })
    .on("GET", `/tenants/${T}/test-pools/${POOL_ID}/machines`, { items: [] })
    .on("GET", `/tenants/${T}/repositories/${REPO_ID}/tests`, { tests_enabled: true, definitions: [] })
    .on("POST", `/tenants/${T}/repositories/${REPO_ID}/tests/refresh`, { tests_enabled: true, definitions: [] })
    .on("PATCH", `/tenants/${T}/repositories/${REPO_ID}/test-settings`, { tests_enabled: true })
    .on("POST", `/tenants/${T}/repositories/${REPO_ID}/tests/unit/runs`, { id: RUN_ID, number: 3 })
    .on("GET", `/tenants/${T}/test-runs`, (req) => ({ items: req.query.get("cursor") === "4" ? [{ id: RUN_ID, number: 3 }] : [], next_cursor: null }))
    .on("GET", `/tenants/${T}/test-runs/${RUN_ID}`, { id: RUN_ID, state: "running", jobs: [{ id: JOB_ID, key: "build", state: "running" }] })
    .on("GET", `/tenants/${T}/test-runs/${RUN_ID}/jobs/${JOB_ID}/logs`, { items: [], next_after_seq: 9 })
    .on("POST", `/tenants/${T}/test-runs/${RUN_ID}/cancel`, { state: "cancelling" })
    .on("POST", `/tenants/${T}/test-runs/${RUN_ID}/rerun`, { id: "new" })
    .on("POST", `/tenants/${T}/tests/validate`, { valid: true, error: null, test: null });
  const client = api as unknown as McpRegistrationContext["client"];
  const ctx: McpRegistrationContext = {
    client,
    orgParam: { organization: z.string().min(1) },
    resolveOrg: (): Promise<OrgScope> => Promise.resolve({ tenantId: T, client }),
  };
  registerTestingTools(server as never, ctx);
  return { registry, api };
}

const call = (registry: Registered[], name: string, args: Record<string, unknown>): ReturnType<Registered["cb"]> => {
  const found = registry.find((t) => t.name === name);
  if (!found) throw new Error(`${name} not registered`);
  return found.cb({ organization: "acme", ...args });
};

test("the test server tools are registered", () => {
  expect(harness().registry.map((t) => t.name).sort()).toEqual([
    "cancel_test_run",
    "create_test_pool",
    "get_test_job_logs",
    "get_test_pool",
    "get_test_run",
    "list_test_pool_machines",
    "list_test_pools",
    "list_test_runs",
    "list_tests",
    "rerun_test_run",
    "set_repository_tests",
    "start_test_run",
    "update_test_pool",
    "validate_test_file",
  ]);
});

test("update_test_pool sends only the fields given, and null storage removes the bucket", async () => {
  const { registry, api } = harness();
  await call(registry, "update_test_pool", { pool: "ci", max_machines: 4, name: undefined });
  await call(registry, "update_test_pool", { pool: "ci", storage: null });
  expect(api.calls("PATCH", `/tenants/${T}/test-pools/${POOL_ID}`).map((r) => r.body)).toEqual([{ max_machines: 4 }, { storage: null }]);
  expect((await call(registry, "update_test_pool", { pool: "ci" })).isError).toBe(true);
});

test("update_test_pool sends market", async () => {
  const { registry, api } = harness();
  await call(registry, "update_test_pool", { pool: "ci", market: "spot" });
  expect(api.calls("PATCH", `/tenants/${T}/test-pools/${POOL_ID}`)[0]?.body).toEqual({ market: "spot" });
});

test("update_test_pool gives a pool its first bucket from a credential name", async () => {
  const { registry, api } = harness();
  await call(registry, "update_test_pool", { pool: "ci", storage: { credential: "r2", bucket: "ci-cache", region: "auto" } });
  expect(api.calls("PATCH", `/tenants/${T}/test-pools/${POOL_ID}`)[0]?.body).toEqual({
    storage: { credential_id: STORE_ID, bucket: "ci-cache", region: "auto", prefix: "" },
  });
  const missing = await call(registry, "update_test_pool", { pool: "ci", storage: { bucket: "ci-cache" } });
  expect(missing.isError).toBe(true);
  expect(missing.content[0]?.text).toContain("storage credential, region");
});

test("update_test_pool keeps the rest of an existing bucket when one field changes", async () => {
  const { registry, api } = harness({ id: POOL_ID, storage: BUCKET });
  await call(registry, "update_test_pool", { pool: "ci", storage: { bucket: "ci-cache-2", cache_retention_days: 14 } });
  expect(api.calls("PATCH", `/tenants/${T}/test-pools/${POOL_ID}`)[0]?.body).toEqual({
    storage: { credential_id: STORE_ID, bucket: "ci-cache-2", region: "auto", prefix: "flow", cache_retention_days: 14, artifact_retention_days: 30 },
  });
  expect(api.calls("GET", `/tenants/${T}/storage-credentials`)).toHaveLength(0);
});

test("pool tools take a slug and reach the pool and machine routes", async () => {
  const { registry, api } = harness();
  await call(registry, "list_test_pools", { limit: 5 });
  await call(registry, "get_test_pool", { pool: "ci" });
  await call(registry, "list_test_pool_machines", { pool: "ci", limit: 10 });
  expect(api.requests.filter((r) => r.path !== `/tenants/${T}/test-pools` || r.query.has("limit")).map((r) => `${r.path}?${r.query.toString()}`)).toEqual([
    `/tenants/${T}/test-pools?limit=5`,
    `/tenants/${T}/test-pools?skip=0&limit=100`,
    `/tenants/${T}/test-pools/${POOL_ID}?`,
    `/tenants/${T}/test-pools?skip=0&limit=100`,
    `/tenants/${T}/test-pools/${POOL_ID}/machines?limit=10`,
  ]);
});

test("repository tools resolve owner/name and enable, refresh and start a run", async () => {
  const { registry, api } = harness();
  await call(registry, "list_tests", { repository: "acme/web", refresh: true });
  await call(registry, "set_repository_tests", { repository: "acme/web", enabled: true });
  await call(registry, "start_test_run", { repository: "acme/web", test: "unit", ref: "main", sha: "abcdef1" });
  await call(registry, "start_test_run", { repository: "acme/web", test: "unit" });
  await call(registry, "start_test_run", { repository: "acme/web", test: "unit", inputs: { room_link: "https://rooms.example/r/1", users: "50" } });
  await call(registry, "start_test_run", { repository: "acme/web", test: "unit", inputs: {} });
  expect(api.calls("POST", `/tenants/${T}/repositories/${REPO_ID}/tests/refresh`)).toHaveLength(1);
  expect(api.calls("PATCH", `/tenants/${T}/repositories/${REPO_ID}/test-settings`)[0]?.body).toEqual({ enabled: true });
  const starts = api.calls("POST", `/tenants/${T}/repositories/${REPO_ID}/tests/unit/runs`).map((r) => r.body);
  expect(starts).toEqual([{ ref: "main", sha: "abcdef1" }, {}, { inputs: { room_link: "https://rooms.example/r/1", users: "50" } }, {}]);
});

test("run tools accept a run number and cancel, rerun and read the run", async () => {
  const { registry, api } = harness();
  await call(registry, "get_test_run", { run: "3" });
  await call(registry, "cancel_test_run", { run: RUN_ID });
  await call(registry, "rerun_test_run", { run: RUN_ID });
  expect(api.calls("GET", `/tenants/${T}/test-runs`)[0]?.query.get("cursor")).toBe("4");
  expect(api.calls("GET", `/tenants/${T}/test-runs/${RUN_ID}`)).toHaveLength(1);
  expect(api.calls("POST", `/tenants/${T}/test-runs/${RUN_ID}/cancel`)).toHaveLength(1);
  expect(api.calls("POST", `/tenants/${T}/test-runs/${RUN_ID}/rerun`)).toHaveLength(1);
});

test("list_test_runs filters by repository, test, state and cursor", async () => {
  const { registry, api } = harness();
  await call(registry, "list_test_runs", { repository: "acme/web", test: "unit", state: "failed", cursor: 8 });
  const query = api.calls("GET", `/tenants/${T}/test-runs`)[0]?.query;
  expect(Object.fromEntries(query ?? [])).toEqual({ repository_id: REPO_ID, test: "unit", state: "failed", cursor: "8" });
});

test("get_test_job_logs finds the job by key and returns the cursor to read on from", async () => {
  const { registry, api } = harness();
  const result = await call(registry, "get_test_job_logs", { run: RUN_ID, job: "build", after_seq: 4, limit: 50 });
  const logs = api.calls("GET", `/tenants/${T}/test-runs/${RUN_ID}/jobs/${JOB_ID}/logs`)[0]?.query;
  expect(Object.fromEntries(logs ?? [])).toEqual({ after_seq: "4", limit: "50" });
  expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({ job: "build", job_state: "running", next_after_seq: 9 });
  expect((await call(registry, "get_test_job_logs", { run: RUN_ID })).isError).toBeUndefined();
  expect((await call(registry, "get_test_job_logs", { run: RUN_ID, job: "nope" })).isError).toBe(true);
});

test("validate_test_file posts the name and the file text", async () => {
  const { registry, api } = harness();
  await call(registry, "validate_test_file", { name: "unit", content: "version: 1\n" });
  await call(registry, "validate_test_file", { name: "unit", content: "version: 1\n", repository: "acme/web" });
  expect(api.calls("POST", `/tenants/${T}/tests/validate`).map((r) => r.body)).toEqual([
    { name: "unit", content: "version: 1\n" },
    { name: "unit", content: "version: 1\n", repository_id: REPO_ID },
  ]);
});

const POOLS = `/tenants/${T}/test-pools`;
const bodies = (api: FakeApi, method: "POST" | "PATCH", path: string): unknown[] => api.calls(method, path).map((r) => r.body);
const message = (result: { content: Array<{ text: string }> }): string => result.content[0]?.text ?? "";

test("create_test_pool makes an always-on pool from server slugs and ids, each server once", async () => {
  const { registry, api } = harness();
  const result = await call(registry, "create_test_pool", { name: "CI", mode: "always-on", servers: ["build-1", "build-2", SERVER_A], job_time_limit_minutes: 30 });
  expect(result.isError).toBeUndefined();
  expect(bodies(api, "POST", POOLS)).toEqual([{ name: "CI", job_time_limit_minutes: 30, mode: "persistent", server_ids: [SERVER_A, SERVER_B], variables: [] }]);
  await call(registry, "create_test_pool", { name: "CI", mode: "persistent", servers: [SERVER_B] });
  expect(bodies(api, "POST", POOLS)[1]).toMatchObject({ mode: "persistent", server_ids: [SERVER_B] });
});

test("create_test_pool makes an ephemeral pool from a credential, with no mode sent", async () => {
  const { registry, api } = harness();
  await call(registry, "create_test_pool", { name: "CI", slug: "ci-hz", credential: "hetzner-main", location: "fsn1", server_type: "cx33", max_machines: 3 });
  expect(bodies(api, "POST", POOLS)).toEqual([
    { name: "CI", slug: "ci-hz", location: "fsn1", server_type: "cx33", max_machines: 3, provider: "hetzner", cloud_credential_id: CREDENTIAL_ID, variables: [] },
  ]);
});

test("create_test_pool refuses a bad always-on request before any call", async () => {
  const { registry, api } = harness();
  const none = await call(registry, "create_test_pool", { name: "CI", mode: "always-on" });
  expect(none.isError).toBe(true);
  expect(message(none)).toContain("at least one server is required for an always-on pool");
  const many = await call(registry, "create_test_pool", { name: "CI", mode: "always-on", servers: Array.from({ length: 51 }, (_, i) => `s${i}`) });
  expect(message(many)).toContain("at most 50 server values");
  const cloud = await call(registry, "create_test_pool", { name: "CI", mode: "always-on", servers: ["build-1"], credential: "c", location: "fsn1", market: "spot" });
  expect(message(cloud)).toContain("credential, location, market: an always-on pool runs jobs on your own servers and takes no cloud settings or budget");
  expect(api.requests).toHaveLength(0);
});

test("create_test_pool refuses servers on an ephemeral pool and a missing cloud field", async () => {
  const { registry, api } = harness();
  const base = { name: "CI", credential: "hetzner-main", location: "fsn1", server_type: "cx33" };
  for (const mode of [undefined, "ephemeral"]) {
    const refused = await call(registry, "create_test_pool", { ...base, mode, servers: ["build-1"] });
    expect(refused.isError).toBe(true);
    expect(message(refused)).toContain("server is for always-on pools; an ephemeral pool creates its machines on demand");
  }
  const missing = await call(registry, "create_test_pool", { name: "CI", location: "fsn1", server_type: "cx33" });
  expect(message(missing)).toContain("credential is required");
  expect(api.requests).toHaveLength(0);
});

test("update_test_pool replaces the servers of an always-on pool", async () => {
  const { registry, api } = harness(ALWAYS_ON);
  const result = await call(registry, "update_test_pool", { pool: "ci", servers: ["build-2", "build-1"], name: "CI always-on" });
  expect(result.isError).toBeUndefined();
  expect(bodies(api, "PATCH", `${POOLS}/${POOL_ID}`)).toEqual([{ name: "CI always-on", server_ids: [SERVER_B, SERVER_A] }]);
});

test("update_test_pool refuses a mode, servers on an ephemeral pool, and cloud fields on an always-on pool", async () => {
  const ephemeral = harness();
  const mode = await call(ephemeral.registry, "update_test_pool", { pool: "ci", mode: "always-on" });
  expect(message(mode)).toContain("a pool's mode is set when it is created and cannot change; create a new pool instead");
  const servers = await call(ephemeral.registry, "update_test_pool", { pool: "ci", servers: ["build-1"] });
  expect(message(servers)).toContain("server is for always-on pools; this pool is ephemeral and creates its machines on demand");
  const many = await call(ephemeral.registry, "update_test_pool", { pool: "ci", servers: Array.from({ length: 51 }, (_, i) => `s${i}`) });
  expect(message(many)).toContain("at most 50 server values");
  expect(ephemeral.api.calls("PATCH", `${POOLS}/${POOL_ID}`)).toHaveLength(0);

  const always = harness(ALWAYS_ON);
  const cloud = await call(always.registry, "update_test_pool", { pool: "ci", server_type: "cx33", max_machines: 4, name: "x" });
  expect(message(cloud)).toContain("server_type, max_machines: an always-on pool runs jobs on your own servers and takes no cloud settings or budget");
  expect(always.api.calls("PATCH", `${POOLS}/${POOL_ID}`)).toHaveLength(0);
});

test("list_test_pools and get_test_pool carry the mode and the servers, get also their slugs", async () => {
  const { registry } = harness(ALWAYS_ON, [ALWAYS_ON, { id: "other", slug: "cloud", mode: "ephemeral", server_ids: [] }]);
  const list = JSON.parse(message(await call(registry, "list_test_pools", {}))) as { items: Array<Record<string, unknown>> };
  expect(list.items.map((p) => [p["mode"], p["server_ids"]])).toEqual([["persistent", [SERVER_A]], ["ephemeral", []]]);
  const got = JSON.parse(message(await call(registry, "get_test_pool", { pool: "ci" }))) as Record<string, unknown>;
  expect(got).toMatchObject({ mode: "persistent", server_ids: [SERVER_A], server_slugs: ["build-1"] });
  const cloud = harness({ id: POOL_ID, slug: "ci", mode: "ephemeral" });
  expect(JSON.parse(message(await call(cloud.registry, "get_test_pool", { pool: "ci" })))).not.toHaveProperty("server_slugs");
});
