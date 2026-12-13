// src/client/testing.ts
//
// Test servers: wire types, identifier resolution and the helpers shared by the
// `test-pools` and `tests` commands and by the MCP tools.
import type { ApiClient } from "./api-client";
import { EXIT } from "./exit-codes";
import type { HttpClient } from "./http";
import { isUuid, resolveServerIds } from "./resolve";
import { exitError, listRepositories } from "./repo-deploy";
import type { PaginatedResponse, Server } from "./types";
import { parseGitRemote } from "../util/git-remote";
import { badUsage, parseEnum } from "../util/parse-flag";

export const RUN_STATES = ["queued", "running", "passed", "failed", "cancelling", "cancelled", "errored"] as const;
export type RunState = (typeof RUN_STATES)[number];

const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(["passed", "failed", "cancelled", "errored"]);
const TERMINAL_JOB_STATES: ReadonlySet<string> = new Set(["passed", "failed", "cancelled", "skipped", "errored"]);

export const TEST_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const isTerminalRun = (state: string): boolean => TERMINAL_RUN_STATES.has(state);
export const isTerminalJob = (state: string): boolean => TERMINAL_JOB_STATES.has(state);

/** Exit code a gating pipeline sees: 0 passed, 1 failed, 2 errored or cancelled. Null while the run is live. */
export function runExitCode(state: string): number | null {
  if (state === "passed") return EXIT.SUCCESS;
  if (state === "failed") return EXIT.GENERIC;
  if (state === "errored" || state === "cancelled") return EXIT.MISUSE;
  return null;
}

export interface TestVariable { key: string; secret: boolean; value: string | null }

export interface TestPool {
  id: string;
  name: string;
  slug: string;
  /** `ephemeral` (the default when absent) or `persistent`, shown as Always-on. */
  mode?: string;
  /** Always-on pools only: the registered servers that run the jobs. */
  server_ids?: string[];
  /** The cloud fields are null on an always-on pool. */
  provider: string | null;
  cloud_credential_id: string | null;
  location: string | null;
  server_type: string | null;
  fallback_server_types: string[];
  arch: string;
  market?: string;
  registry_credential_ids?: string[];
  image: string | null;
  stock_image: string;
  volume_gb: number;
  max_machines: number;
  job_time_limit_minutes: number;
  monthly_budget_cents: number | null;
  budget_currency: string;
  variables: TestVariable[];
  storage?: TestPoolStorage | null;
  live_machines: number;
  month_cost_cents: number | null;
}

/** The pool's bucket for caches and artifacts. The secret key is never returned. */
export interface TestPoolStorage {
  credential_id: string;
  credential_name?: string | null;
  region: string;
  bucket: string;
  prefix: string;
  cache_retention_days: number;
  artifact_retention_days: number;
}

/** What a caller changes about a pool's bucket; anything left out keeps the pool's current value. */
export interface StorageChanges {
  /** Storage credential name or id. */
  credential?: string;
  bucket?: string;
  region?: string;
  prefix?: string;
  cacheRetentionDays?: number;
  artifactRetentionDays?: number;
}

interface StorageCredential { id: string; name: string }

export async function resolveStorageCredential(client: ApiClient, tid: string, ref: string): Promise<string> {
  if (isUuid(ref)) return ref;
  const all: StorageCredential[] = [];
  for (let skip = 0; ; skip += POOL_PAGE) {
    const res = await client.get<PaginatedResponse<StorageCredential>>(`/tenants/${tid}/storage-credentials?skip=${skip}&limit=${POOL_PAGE}`);
    all.push(...res.items);
    if (res.items.length < POOL_PAGE) break;
  }
  const found = all.find((c) => c.name === ref);
  if (found) return found.id;
  const available = all.map((c) => c.name).join(", ");
  throw exitError(
    `storage credential '${ref}' not found${available ? `. available: ${available}` : ". The organization has none yet; an admin adds one under Settings, Storage credentials"}`,
    EXIT.NOT_FOUND,
  );
}

interface RegistryCredentialRef { id: string; name: string }

export async function listRegistryCredentials(client: ApiClient, tid: string): Promise<RegistryCredentialRef[]> {
  return client.get<RegistryCredentialRef[]>(`/tenants/${tid}/registry-credentials`);
}

/** Registry credential ids for names or ids, each id once and in the order given. */
export async function resolveRegistryCredentials(client: ApiClient, tid: string, refs: readonly string[]): Promise<string[]> {
  const all = await listRegistryCredentials(client, tid);
  const ids = refs.map((ref) => {
    const found = all.find((c) => c.id === ref) ?? all.find((c) => c.name === ref);
    if (found) return found.id;
    const available = all.map((c) => c.name).join(", ");
    throw exitError(`registry credential '${ref}' not found${available ? `. available: ${available}` : ""}`, EXIT.NOT_FOUND);
  });
  return [...new Set(ids)];
}

/** The whole `storage` object the API takes: the changes laid over the pool's current bucket. */
export async function poolStorageBody(
  client: ApiClient,
  tid: string,
  changes: StorageChanges,
  current: TestPoolStorage | null | undefined,
): Promise<Record<string, unknown>> {
  const credentialId = changes.credential === undefined ? current?.credential_id : await resolveStorageCredential(client, tid, changes.credential);
  const bucket = changes.bucket ?? current?.bucket;
  const region = changes.region ?? current?.region;
  const missing = ([[credentialId, "storage credential"], [bucket, "bucket"], [region, "region"]] as const)
    .filter(([value]) => value === undefined)
    .map(([, label]) => label);
  if (missing.length > 0) throw badUsage(`the pool has no storage bucket yet, so it also needs a ${missing.join(", ")}`);
  const cacheDays = changes.cacheRetentionDays ?? current?.cache_retention_days;
  const artifactDays = changes.artifactRetentionDays ?? current?.artifact_retention_days;
  return {
    credential_id: credentialId,
    bucket,
    region,
    prefix: changes.prefix ?? current?.prefix ?? "",
    ...(cacheDays === undefined ? {} : { cache_retention_days: cacheDays }),
    ...(artifactDays === undefined ? {} : { artifact_retention_days: artifactDays }),
  };
}

export function hasStorageChanges(changes: StorageChanges): boolean {
  return Object.values(changes).some((value) => value !== undefined);
}

// An always-on pool is `persistent` in the API.
export const POOL_MODES = ["ephemeral", "persistent", "always-on"] as const;
export type PoolMode = "ephemeral" | "persistent";
export const MAX_POOL_SERVERS = 50;
export const POOL_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const POOL_LOCATION = /^[a-z0-9-]{1,50}$/;
export const POOL_SERVER_TYPE = /^[a-z][a-z0-9.-]{1,49}$/;
export const MODE_FIXED = "a pool's mode is set when it is created and cannot change; create a new pool instead";

/** The pool's mode in the API's words; `always-on` is the dashboard's name for `persistent`. */
export function parsePoolMode(raw: string | undefined): PoolMode {
  return parseEnum(raw ?? "ephemeral", POOL_MODES, "--mode") === "ephemeral" ? "ephemeral" : "persistent";
}

export const poolModeLabel = (mode: string | undefined): string => (mode === "persistent" ? "always-on" : "ephemeral");

/** `input` is how the caller names the servers: a flag on the command line, a field in a tool. */
export function checkServerCount(count: number, input: string): void {
  if (count > MAX_POOL_SERVERS) throw badUsage(`at most ${MAX_POOL_SERVERS} ${input} values`);
}

/** Each setting a pool needs but the caller left out, named. */
export function requireSettings(settings: ReadonlyArray<readonly [name: string, value: unknown]>): void {
  for (const [name, value] of settings) {
    if (value === undefined) throw badUsage(`${name} is required`);
  }
}

/** An always-on pool takes no cloud settings or budget; say which ones are wrong before calling the API. */
function rejectCloudSettings(given: readonly string[]): void {
  if (given.length > 0) throw badUsage(`${given.join(", ")}: an always-on pool runs jobs on your own servers and takes no cloud settings or budget`);
}

function rejectServers(input: string, existing: boolean): never {
  throw badUsage(`${input} is for always-on pools; ${existing ? "this pool is ephemeral and creates" : "an ephemeral pool creates"} its machines on demand`);
}

/** The rules for a new pool: always-on needs 1 to 50 servers and no cloud settings, ephemeral takes no servers. */
export function checkNewPool(mode: PoolMode, servers: number, cloudGiven: readonly string[], input: string): void {
  if (mode === "ephemeral") {
    if (servers > 0) rejectServers(input, false);
    return;
  }
  if (servers === 0) throw badUsage(`at least one ${input} is required for an always-on pool`);
  checkServerCount(servers, input);
  rejectCloudSettings(cloudGiven);
}

/** The rules for changing a pool whose current mode is known (the mode itself cannot change). */
export function checkPoolEdit(mode: string | undefined, servers: number, cloudGiven: readonly string[], input: string): void {
  if (mode === "persistent") rejectCloudSettings(cloudGiven);
  else if (servers > 0) rejectServers(input, true);
}

/** Server ids for slugs, names or ids, each id once and in the order given. */
export async function resolvePoolServers(client: HttpClient, tid: string, refs: readonly string[]): Promise<string[]> {
  return [...new Set(await resolveServerIds(client, tid, refs))];
}

/** A pool's servers by slug, so a result names what `servers` takes. */
export async function poolServerSlugs(client: HttpClient, tid: string, ids: readonly string[]): Promise<string[]> {
  const slugs = new Map((await client.get<Server[]>(`/tenants/${tid}/servers/`)).map((s) => [s.id, s.slug]));
  return ids.map((id) => slugs.get(id) ?? id);
}

interface CloudCredential { id: string; label: string; provider: string }

/** The AWS or Hetzner credential for a label or id; `providerInput` names the provider setting in the error. */
export async function resolvePoolCredential(
  client: ApiClient,
  tid: string,
  ref: string,
  provider: string | undefined,
  providerInput: string,
): Promise<CloudCredential> {
  const all = await client.get<CloudCredential[]>(`/tenants/${tid}/cloud-credentials`);
  const matches = all.filter(
    (c) => (c.id === ref || c.label === ref) && (provider === undefined || c.provider === provider) && c.provider !== "cloudflare",
  );
  const [only] = matches;
  if (matches.length === 1 && only) return only;
  if (matches.length > 1) throw badUsage(`credential '${ref}' matches several providers; pass ${providerInput} hetzner or aws`);
  throw exitError(`${provider ?? "cloud"} credential '${ref}' not found`, EXIT.NOT_FOUND);
}

export interface TestMachine {
  id: string;
  state: string;
  server_type: string;
  location: string | null;
  created_at: string;
  deleted_at: string | null;
  error_code: string | null;
  cost?: { currency: string; net_minor_units: number } | null;
}

export interface TestStepResult {
  index: number;
  name: string;
  state: string;
  exit_code: number | null;
}

export interface TestJob {
  id: string;
  run_id: string;
  key: string;
  needs: string[];
  image: string;
  state: string;
  wait_reason: string | null;
  exit_code: number | null;
  error: string | null;
  step_results: TestStepResult[];
  started_at: string | null;
  finished_at: string | null;
}

export interface TestRun {
  id: string;
  number: number;
  repository_id: string;
  test_name: string;
  commit_sha: string;
  ref: string;
  trigger: string;
  state: RunState;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface TestRunDetail extends TestRun { jobs: TestJob[] }
export interface TestRunPage { items: TestRun[]; next_cursor: number | null }

export interface TestLogLine { step: number; seq: number; ts: string; stream: string; text: string }
export interface TestLogPage { items: TestLogLine[]; next_after_seq: number }

export interface TestDefinition {
  name: string;
  path: string;
  sha: string;
  validation_error: string | null;
  spec: { pool?: string; on?: { manual?: boolean | { inputs?: Record<string, unknown> }; push?: { branches: string[] } | null; pull_request?: { branches: string[] } | null }; jobs?: Record<string, unknown> } | null;
}
export interface TestsOverview { tests_enabled: boolean; definitions: TestDefinition[] }

export interface ValidatedTest {
  name: string;
  pool: string;
  on: { manual: boolean; push: { branches: string[] } | null; pull_request?: { branches: string[] } | null };
  inputs?: Array<{ name: string }>;
  jobs: Array<{ key: string; image: string; needs: string[]; steps: number }>;
  order: string[];
}
/** `warnings` (API 1.353.0 and later): why a valid file still could not start a run, such as a missing pool. */
export interface TestValidation { valid: boolean; error: string | null; test: ValidatedTest | null; warnings?: string[] }

interface TriggerSet {
  manual: boolean;
  inputs: readonly string[];
  push?: { branches: string[] } | null;
  pull_request?: { branches: string[] } | null;
}

/** Every trigger a test file has, as short phrases: manual (with input names), push and pull_request (with branches). */
export function triggerList(on: TriggerSet): string[] {
  return [
    ...(on.manual ? [on.inputs.length > 0 ? `manual (inputs ${on.inputs.join(" ")})` : "manual"] : []),
    ...(on.push ? [`push ${on.push.branches.join(" ")}`] : []),
    ...(on.pull_request ? [`pull_request ${on.pull_request.branches.join(" ")}`] : []),
  ];
}

export const LOG_START = -1;
const LOG_PAGE = 5000;
const POOL_PAGE = 100;

export async function listTestPools(client: ApiClient, tid: string): Promise<TestPool[]> {
  const out: TestPool[] = [];
  for (let skip = 0; ; skip += POOL_PAGE) {
    const res = await client.get<PaginatedResponse<TestPool>>(`/tenants/${tid}/test-pools?skip=${skip}&limit=${POOL_PAGE}`);
    out.push(...res.items);
    if (res.items.length < POOL_PAGE) return out;
  }
}

/** A test pool by id, slug or name. */
export async function resolveTestPool(client: ApiClient, tid: string, ref: string): Promise<string> {
  if (isUuid(ref)) return ref;
  const pools = await listTestPools(client, tid);
  const found = pools.find((p) => p.slug === ref) ?? pools.find((p) => p.name === ref);
  if (found) return found.id;
  const available = pools.map((p) => p.slug).join(", ");
  throw exitError(`test pool '${ref}' not found${available ? `. available: ${available}` : ""}`, EXIT.NOT_FOUND);
}

export interface TestRepository { id: string; label: string }

/** A linked repository from --repo (owner/name or id), or from the git origin remote when omitted. */
export async function resolveTestRepository(
  client: ApiClient,
  tid: string,
  repo: string | undefined,
  readRemote: () => string | null,
): Promise<TestRepository> {
  let wanted = repo;
  if (wanted === undefined) {
    const remote = readRemote();
    if (remote === null) {
      throw exitError("no git 'origin' remote found here. Run this inside a checkout or pass --repo <owner/name>.", EXIT.MISUSE);
    }
    wanted = parseGitRemote(remote) ?? undefined;
    if (wanted === undefined) {
      throw exitError(`cannot read a repository name from the origin remote '${remote}'. Pass --repo <owner/name>.`, EXIT.MISUSE);
    }
  }
  if (isUuid(wanted)) return { id: wanted, label: wanted };
  const lower = wanted.toLowerCase();
  const repos = await listRepositories(client, tid, lower.split("/").pop());
  const byName = wanted.includes("/") ? [] : repos.filter((r) => r.name.toLowerCase() === lower);
  const found = repos.find((r) => r.full_name.toLowerCase() === lower) ?? (byName.length === 1 ? byName[0] : undefined);
  if (!found) {
    const hint = wanted.includes("/") ? wanted : "<owner/name>";
    throw exitError(`repository '${wanted}' is not linked to Reoclo. Link it first with 'reoclo repos link ${hint}'.`, EXIT.NOT_FOUND);
  }
  return { id: found.id, label: found.full_name };
}

/** A test run by id or by its number (#12 or 12). */
export async function resolveTestRun(client: ApiClient, tid: string, ref: string): Promise<string> {
  if (isUuid(ref)) return ref;
  const match = /^#?(\d+)$/.exec(ref.trim());
  const number = match ? Number(match[1]) : 0;
  if (number < 1) throw badUsage(`invalid run '${ref}' (expected a run id or number)`);
  const page = await client.get<TestRunPage>(`/tenants/${tid}/test-runs?cursor=${number + 1}`);
  const run = page.items[0];
  if (run?.number === number) return run.id;
  throw exitError(`test run #${number} not found`, EXIT.NOT_FOUND);
}

/** The job named by `ref` (key or id), or every job of the run when `ref` is omitted. */
export function pickJobs(run: TestRunDetail, ref: string | undefined): TestJob[] {
  if (ref === undefined) return run.jobs;
  const job = run.jobs.find((j) => j.key === ref || j.id === ref);
  if (job) return [job];
  throw exitError(`job '${ref}' not found in run #${run.number}. jobs: ${run.jobs.map((j) => j.key).join(", ")}`, EXIT.NOT_FOUND);
}

/** Read every log line after `afterSeq`, page by page. Returns the cursor to resume from. */
export async function drainJobLogs(
  client: ApiClient,
  tid: string,
  job: Pick<TestJob, "id" | "run_id">,
  afterSeq: number,
  onLine: (line: TestLogLine) => void,
): Promise<number> {
  let cursor = afterSeq;
  for (;;) {
    const page = await client.get<TestLogPage>(
      `/tenants/${tid}/test-runs/${job.run_id}/jobs/${job.id}/logs?after_seq=${cursor}&limit=${LOG_PAGE}`,
    );
    for (const line of page.items) onLine(line);
    cursor = page.next_after_seq;
    if (page.items.length < LOG_PAGE) return cursor;
  }
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Elapsed time between two ISO timestamps as 1m05s, or an empty string while unknown. */
export function elapsed(start: string | null, end: string | null, now: number = Date.now()): string {
  if (start === null) return "";
  const seconds = Math.max(0, Math.round(((end === null ? now : Date.parse(end)) - Date.parse(start)) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}
