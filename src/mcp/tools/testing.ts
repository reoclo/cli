/**
 * Test server tools: test pools and their machines, test files, runs and job logs.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { findCloudCredential } from "../../client/cloud-credentials";
import { exitError } from "../../client/repo-deploy";
import { EXIT } from "../../client/exit-codes";
import { LimitSchema } from "../../client/enums";
import {
  checkNewPool,
  checkPoolEdit,
  checkServerCount,
  MODE_FIXED,
  parsePoolMode,
  POOL_LOCATION,
  POOL_MODES,
  POOL_SERVER_TYPE,
  POOL_SLUG,
  poolServerSlugs,
  poolStorageBody,
  requireSettings,
  resolvePoolServers,
  resolveTestPool,
  resolveTestRepository,
  resolveTestRun,
  RUN_STATES,
  type StorageChanges,
  type TestLogPage,
  type TestPool,
  type TestRunDetail,
} from "../../client/testing";
import { badUsage } from "../../util/parse-flag";
import type { McpRegistrationContext, OrgScope } from "./context";
import { asToolError, asToolResult } from "./common";

const noRemote = (): null => null;
const LOG_PAGE_MAX = 5000;

export function registerTestingTools(server: McpServer, ctx: McpRegistrationContext): void {
  const repository = z.string().min(1).describe("Repository as owner/name, or its id");
  const run = z.string().min(1).describe("Test run id, or its number such as 12");

  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    handler: (scope: OrgScope, args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ): void => {
    const schema: z.ZodRawShape = { ...ctx.orgParam, ...shape };
    server.tool(name, description, schema, async (args) => {
      try {
        const scope = await ctx.resolveOrg(args["organization"]);
        return asToolResult(await handler(scope, args as z.infer<z.ZodObject<S>>));
      } catch (error: unknown) {
        return asToolError(error);
      }
    });
  };

  tool("list_test_pools",
    "List test pools (the machines that run test files). mode says whether a pool is ephemeral or always-on (an always-on pool shows persistent); an always-on pool lists its servers in server_ids.",
    { limit: LimitSchema.optional().describe("Max results (default 20)") },
    ({ tenantId, client }, { limit }) => client.get(`/tenants/${tenantId}/test-pools${limit ? `?limit=${limit}` : ""}`));

  tool("get_test_pool",
    "Get one test pool and its settings. mode says whether the pool is ephemeral or always-on (an always-on pool shows persistent); an always-on pool lists its servers in server_ids and their slugs in server_slugs. Secret variable values are never returned.",
    { pool: z.string().min(1).describe("Test pool slug or id") },
    async ({ tenantId, client }, { pool }) => {
      const found = await client.get<TestPool>(`/tenants/${tenantId}/test-pools/${await resolveTestPool(client, tenantId, pool)}`);
      if (found.mode !== "persistent") return found;
      return { ...found, server_slugs: await poolServerSlugs(client, tenantId, found.server_ids ?? []) };
    });

  const retention = (what: string, fallback: number): z.ZodOptional<z.ZodNumber> =>
    z.number().int().min(1).max(365).optional().describe(`Days ${what} are kept, 1 to 365 (default ${fallback})`);

  const storageSchema = z.object({
    credential: z.string().min(1).optional().describe("Storage credential name or id"),
    bucket: z.string().min(1).optional(),
    region: z.string().min(1).optional().describe("Bucket region, such as eu-central-1 (auto on Cloudflare R2)"),
    prefix: z.string().optional().describe("Key prefix inside the bucket; empty for none"),
    cache_retention_days: retention("caches", 7),
    artifact_retention_days: retention("artifacts", 30),
  });
  type StorageInput = z.infer<typeof storageSchema>;
  const storageChanges = (storage: StorageInput): StorageChanges => ({
    credential: storage.credential,
    bucket: storage.bucket,
    region: storage.region,
    prefix: storage.prefix,
    cacheRetentionDays: storage.cache_retention_days,
    artifactRetentionDays: storage.artifact_retention_days,
  });
  const servers = z.array(z.string().min(1)).min(1);
  const serverType = z.string().regex(POOL_SERVER_TYPE).optional().describe("Machine type, such as cx33 on Hetzner or m7i.large on AWS");
  const settings = {
    market: z.enum(["on_demand", "spot"]).optional().describe("on_demand or spot capacity; spot is AWS only"),
    max_machines: z.number().int().min(1).max(50).optional().describe("Machines the pool runs at once"),
    job_time_limit_minutes: z.number().int().min(5).max(7200).optional().describe("Longest a job may run"),
    volume_gb: z.number().int().min(20).max(500).optional().describe("Root volume of each machine"),
  };
  const present = (fields: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  /** The cloud fields among these that the caller set, which an always-on pool refuses. */
  const cloudGiven = (fields: Record<string, unknown>): string[] => Object.keys(present(fields));

  tool("create_test_pool",
    "Create a test pool. An always-on pool runs jobs on your own servers: pass mode always-on and servers, and no cloud fields. An ephemeral pool (the default) creates its machines in the organization's cloud account on demand and needs its cloud fields. The mode cannot be changed after creation.",
    {
      name: z.string().min(1).max(120).describe("Pool name"),
      slug: z.string().regex(POOL_SLUG).optional().describe("Slug that test files select the pool with (default: made from the name; cannot change later)"),
      mode: z.enum(POOL_MODES).optional().describe("ephemeral (default) or always-on; persistent is another word for always-on"),
      servers: servers.optional().describe("Always-on only: the servers that run jobs, by slug, name or id (1 to 50; build or both role, connected by the runner)"),
      provider: z.enum(["hetzner", "aws"]).optional().describe("Ephemeral only: hetzner or aws (default: the credential's provider)"),
      credential: z.string().min(1).optional().describe("Ephemeral only, required: the cloud credential (AWS or Hetzner) name or id that machines are created with"),
      location: z.string().regex(POOL_LOCATION).optional().describe("Ephemeral only, required: Hetzner location such as fsn1, or an AWS region such as us-east-1"),
      server_type: serverType.describe("Ephemeral only, required: machine type, such as cx33 on Hetzner or m7i.large on AWS"),
      ...settings,
      storage: storageSchema.optional().describe("Bucket that keeps caches and artifacts; credential, bucket and region are all needed"),
    },
    async ({ tenantId, client }, args) => {
      const { name, slug, servers: refs, provider, credential, location, server_type, storage } = args;
      const mode = parsePoolMode(args.mode);
      const cloud = { provider, credential, location, server_type, market: args.market, max_machines: args.max_machines, volume_gb: args.volume_gb };
      checkNewPool(mode, refs?.length ?? 0, cloudGiven(cloud), "server");
      if (mode === "ephemeral") requireSettings([["credential", credential], ["location", location], ["server_type", server_type]]);
      const placement =
        mode === "persistent"
          ? { mode, server_ids: await resolvePoolServers(client, tenantId, refs ?? []) }
          : await findCloudCredential(client, tenantId, credential ?? "", { provider, ambiguous: "pass provider hetzner or aws" }).then((c) => ({ provider: c.provider, cloud_credential_id: c.id }));
      return client.post(`/tenants/${tenantId}/test-pools`, {
        ...present({ name, slug, location, server_type, market: args.market, max_machines: args.max_machines, job_time_limit_minutes: args.job_time_limit_minutes, volume_gb: args.volume_gb }),
        ...placement,
        variables: [],
        ...(storage ? { storage: await poolStorageBody(client, tenantId, storageChanges(storage), null) } : {}),
      });
    });

  tool("update_test_pool",
    "Change a test pool. Send only the fields to change. servers replaces the whole server list of an always-on pool; an always-on pool refuses the cloud fields (server_type, market, max_machines and volume_gb). storage sets the bucket that keeps caches and artifacts: fields left out keep the pool's current values, a pool without a bucket needs credential, bucket and region, and null removes the bucket.",
    {
      pool: z.string().min(1).describe("Test pool slug or id"),
      name: z.string().min(1).max(120).optional(),
      mode: z.enum(POOL_MODES).optional().describe("Cannot change: a pool's mode is set when it is created, and any value here is refused"),
      servers: servers.optional().describe("Always-on only: replaces the pool's servers with these, by slug, name or id (1 to 50)"),
      server_type: serverType,
      ...settings,
      storage: storageSchema.nullable().optional(),
    },
    async ({ tenantId, client }, { pool, mode, servers: refs, storage, name, server_type, market, max_machines, job_time_limit_minutes, volume_gb }) => {
      if (mode !== undefined) throw badUsage(MODE_FIXED);
      checkServerCount(refs?.length ?? 0, "server");
      const id = await resolveTestPool(client, tenantId, pool);
      const current = await client.get<TestPool>(`/tenants/${tenantId}/test-pools/${id}`);
      checkPoolEdit(current.mode, refs?.length ?? 0, cloudGiven({ server_type, market, max_machines, volume_gb }), "server");
      // Built from the named fields, never from the args object, which also carries the organization.
      const body = present({ name, server_type, market, max_machines, job_time_limit_minutes, volume_gb });
      if (refs) body["server_ids"] = await resolvePoolServers(client, tenantId, refs);
      if (storage === null) body["storage"] = null;
      if (storage) body["storage"] = await poolStorageBody(client, tenantId, storageChanges(storage), current.storage);
      if (Object.keys(body).length === 0) throw exitError("pass at least one field to change", EXIT.MISUSE);
      return client.patch(`/tenants/${tenantId}/test-pools/${id}`, body);
    });

  tool("list_test_pool_machines", "List the machines a test pool has created, newest first",
    { pool: z.string().min(1).describe("Test pool slug or id"), limit: LimitSchema.optional().describe("Max results (default 20)") },
    async ({ tenantId, client }, { pool, limit }) =>
      client.get(`/tenants/${tenantId}/test-pools/${await resolveTestPool(client, tenantId, pool)}/machines${limit ? `?limit=${limit}` : ""}`));

  tool("list_tests", "List the test files on a repository's default branch with their validation result, and whether tests are enabled",
    { repository, refresh: z.boolean().optional().describe("Re-read the test files from the default branch first") },
    async ({ tenantId, client }, { repository: repo, refresh }) => {
      const found = await resolveTestRepository(client, tenantId, repo, noRemote);
      const path = `/tenants/${tenantId}/repositories/${found.id}/tests`;
      return refresh ? client.post(`${path}/refresh`) : client.get(path);
    });

  tool("set_repository_tests",
    "Enable or disable test runs for a repository (organization admins only). Enabling lets anyone who can push to the repository run commands on the organization's test machines, so enable it only when the user asked for it and trusts the repository.",
    { repository, enabled: z.boolean().describe("true to allow test runs, false to stop new ones") },
    async ({ tenantId, client }, { repository: repo, enabled }) => {
      const found = await resolveTestRepository(client, tenantId, repo, noRemote);
      return client.patch(`/tenants/${tenantId}/repositories/${found.id}/test-settings`, { enabled });
    });

  tool("start_test_run", "Start a run of a test file. Tests must be enabled for the repository; the test must allow manual runs. Pass inputs for the values the test file declares under on.manual.inputs; an unknown name or a missing required input is refused with a message that names it.",
    {
      repository,
      test: z.string().min(1).describe("Test name (the file name without .yml)"),
      ref: z.string().min(1).optional().describe("Branch to test (default: the repository's default branch)"),
      sha: z.string().regex(/^[0-9a-f]{7,64}$/).optional().describe("Commit to test (default: the head of the branch)"),
      inputs: z.record(z.string(), z.string()).optional().describe("Values for the inputs the test file declares, as name to value. Secret inputs are accepted too; their values are never shown back."),
    },
    async ({ tenantId, client }, { repository: repo, test, ref, sha, inputs }) => {
      const found = await resolveTestRepository(client, tenantId, repo, noRemote);
      return client.post(`/tenants/${tenantId}/repositories/${found.id}/tests/${encodeURIComponent(test)}/runs`, {
        ...(ref === undefined ? {} : { ref }),
        ...(sha === undefined ? {} : { sha }),
        ...(inputs === undefined || Object.keys(inputs).length === 0 ? {} : { inputs }),
      });
    });

  tool("list_test_runs", "List test runs, newest first, 50 per page; pass next_cursor as cursor for the next page",
    {
      repository: repository.optional(),
      test: z.string().min(1).optional().describe("Only runs of this test"),
      state: z.enum(RUN_STATES).optional().describe("Only runs in this state"),
      cursor: z.number().int().min(1).optional().describe("next_cursor from the previous page"),
    },
    async ({ tenantId, client }, { repository: repo, test, state, cursor }) => {
      const params = new URLSearchParams();
      if (repo) params.set("repository_id", (await resolveTestRepository(client, tenantId, repo, noRemote)).id);
      if (test) params.set("test", test);
      if (state) params.set("state", state);
      if (cursor) params.set("cursor", String(cursor));
      const qs = params.toString();
      return client.get(`/tenants/${tenantId}/test-runs${qs ? `?${qs}` : ""}`);
    });

  tool("get_test_run", "Get one test run with its jobs: state, steps, exit codes and errors",
    { run },
    async ({ tenantId, client }, { run: ref }) => client.get(`/tenants/${tenantId}/test-runs/${await resolveTestRun(client, tenantId, ref)}`));

  tool("get_test_job_logs",
    "Read the output of one job in a test run. Pass the returned next_after_seq as after_seq to read on while the job runs.",
    {
      run,
      job: z.string().min(1).optional().describe("Job key from the test file; optional when the run has one job"),
      after_seq: z.number().int().min(-1).optional().describe("Read lines after this sequence number (default: from the start)"),
      limit: z.number().int().min(1).max(LOG_PAGE_MAX).optional().describe("Max lines (default 500)"),
    },
    async ({ tenantId, client }, { run: ref, job, after_seq, limit }) => {
      const runId = await resolveTestRun(client, tenantId, ref);
      const detail = await client.get<TestRunDetail>(`/tenants/${tenantId}/test-runs/${runId}`);
      const found = job === undefined && detail.jobs.length === 1 ? detail.jobs[0] : detail.jobs.find((j) => j.key === job || j.id === job);
      if (!found) {
        throw exitError(`pass job as one of: ${detail.jobs.map((j) => j.key).join(", ")}`, EXIT.MISUSE);
      }
      const page = await client.get<TestLogPage>(
        `/tenants/${tenantId}/test-runs/${runId}/jobs/${found.id}/logs?after_seq=${after_seq ?? -1}&limit=${limit ?? 500}`,
      );
      return { job: found.key, job_state: found.state, run_state: detail.state, ...page };
    });

  tool("cancel_test_run", "Cancel a queued or running test run", { run },
    async ({ tenantId, client }, { run: ref }) => client.post(`/tenants/${tenantId}/test-runs/${await resolveTestRun(client, tenantId, ref)}/cancel`));

  tool("rerun_test_run", "Start a new run of the same test at the same commit as an earlier run", { run },
    async ({ tenantId, client }, { run: ref }) => client.post(`/tenants/${tenantId}/test-runs/${await resolveTestRun(client, tenantId, ref)}/rerun`));

  tool("validate_test_file",
    "Check the text of a test file against the API, without running it. Answers valid with a summary of the test, or the error. warnings lists what would still stop a run: a missing pool, a pool without the bucket a job needs, or, when repository is given, a repository with tests disabled.",
    {
      name: z.string().min(1).describe("Test name, the file name without .yml"),
      content: z.string().describe("The file's text"),
      repository: repository.optional(),
    },
    async ({ tenantId, client }, { name, content, repository: repo }) => {
      const found = repo === undefined ? undefined : await resolveTestRepository(client, tenantId, repo, noRemote);
      return client.post(`/tenants/${tenantId}/tests/validate`, { name, content, ...(found ? { repository_id: found.id } : {}) });
    });
}
