// src/commands/test-pools.ts
import { Option, type Command } from "commander";
import { bootstrap, requireTenantId } from "../client/bootstrap";
import { EXIT } from "../client/exit-codes";
import type { HttpClient } from "../client/http";
import { exitError } from "../client/repo-deploy";
import {
  hasStorageChanges,
  listRegistryCredentials,
  poolStorageBody,
  resolveRegistryCredentials,
  resolveTestPool,
  type StorageChanges,
  type TestMachine,
  type TestPool,
  type TestPoolStorage,
  type TestVariable,
} from "../client/testing";
import type { PaginatedResponse } from "../client/types";
import type { Server } from "../client/types";
import { globalOutput, printList, printMutation, printObject, resolveFormat, type OutputFormat } from "../ui/output";
import { confirmOrExit } from "../ui/prompt";
import { formatMinor, parseMoney } from "../util/ephemeral-pool";
import { badUsage, parseEnum, parseIntFlag } from "../util/parse-flag";
import { parseLimit, parseOffset } from "../util/parse-limit";
import { parseUnsetKeys, parseVariables } from "../util/test-vars";
import { resolveServerIds } from "./build-pools";

const HARD_LIMIT = 100;
const PROVIDERS = ["hetzner", "aws"] as const;
const MARKETS = ["on_demand", "spot"] as const;
// An always-on pool is `persistent` in the API.
const MODES = ["ephemeral", "persistent", "always-on"] as const;
const MAX_POOL_SERVERS = 50;
// What an always-on pool does not have: its machines are your own servers.
const CLOUD_FIELDS = [
  "provider", "cloud_credential_id", "location", "server_type", "fallback_server_types", "arch", "market", "image", "stock_image",
  "volume_gb", "max_machines", "live_machines", "monthly_budget_cents", "budget_currency", "month_cost_cents", "month_cost_mixed_currency",
] as const;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LOCATION = /^[a-z0-9-]{1,50}$/;
const SERVER_TYPE = /^[a-z][a-z0-9.-]{1,49}$/;
const STOCK_IMAGE = /^[a-z0-9.-]{1,80}$/;
const CURRENCY = /^[A-Z]{3}$/;

interface PoolFlags {
  name?: string;
  mode?: string;
  server: string[];
  provider?: string;
  credential?: string;
  location?: string;
  serverType?: string;
  fallbackType: string[];
  arch?: string;
  market?: string;
  registry: string[];
  image?: string;
  stockImage?: string;
  volume?: string;
  maxMachines?: string;
  jobTimeLimit?: string;
  budget?: string;
  budgetCurrency?: string;
  var: string[];
  secret: string[];
  storageCredential?: string;
  storageBucket?: string;
  storageRegion?: string;
  storagePrefix?: string;
  cacheRetention?: string;
  artifactRetention?: string;
}

interface CloudCredential { id: string; label: string; provider: string }

const collect = (val: string, prev: string[]): string[] => [...prev, val];

function addPoolOptions(cmd: Command): Command {
  return cmd
    .option("--credential <idOrLabel>", "cloud credential (AWS or Hetzner) that machines are created with")
    .option("--location <loc>", "Hetzner location such as fsn1, or an AWS region such as us-east-1")
    .option("--server-type <type>", "machine type, such as cx33 on Hetzner or m7i.large on AWS")
    .option("--fallback-type <type>", "fallback machine type, tried in order (repeatable, up to 10)", collect, [] as string[])
    .option("--arch <arch>", "amd64 (default) or arm64")
    .option("--market <market>", "on_demand (default) or spot; spot is AWS only")
    .option("--registry <nameOrId>", "registry credential jobs pull images with (repeatable; edit replaces the pool's list)", collect, [] as string[])
    .option("--image <id>", "Hetzner snapshot id or AWS AMI id (edit: 'none' goes back to the stock image)")
    .option("--stock-image <name>", "stock image when no --image is set (default ubuntu-24.04)")
    .option("--volume <gb>", "root volume in GB, 20-500 (default 50)")
    .option("--max-machines <n>", "machines the pool runs at once, 1-50 (default 2)")
    .option("--job-time-limit <minutes>", "longest a job may run, 5-7200 (default 360)")
    .option("--budget <amount>", "monthly net budget, e.g. 25 or 25.50")
    .option("--budget-currency <code>", "budget currency (default EUR on Hetzner, USD on AWS)")
    .option("--var <KEY=VALUE>", "plain variable passed to every job (repeatable)", collect, [] as string[])
    .option("--secret <KEY=VALUE>", "write-only secret variable, never shown again (repeatable)", collect, [] as string[])
    .option("--storage-credential <nameOrId>", "storage credential that reaches the bucket for caches and artifacts")
    .option("--storage-bucket <name>", "bucket for caches and artifacts")
    .option("--storage-region <region>", "bucket region, such as eu-central-1 (auto on Cloudflare R2)")
    .option("--storage-prefix <prefix>", "key prefix inside the bucket (default: none)")
    .option("--cache-retention <days>", "days a cache is kept, 1-365 (default 7)")
    .option("--artifact-retention <days>", "days artifacts are kept, 1-365 (default 30)");
}

function storageChanges(f: PoolFlags): StorageChanges {
  return {
    credential: f.storageCredential,
    bucket: f.storageBucket,
    region: f.storageRegion,
    prefix: f.storagePrefix,
    cacheRetentionDays: f.cacheRetention === undefined ? undefined : parseIntFlag(f.cacheRetention, "--cache-retention", 1, 365),
    artifactRetentionDays: f.artifactRetention === undefined ? undefined : parseIntFlag(f.artifactRetention, "--artifact-retention", 1, 365),
  };
}

/** The pool's mode in the API's words; `always-on` is the dashboard's name for `persistent`. */
function parseMode(raw: string | undefined): "ephemeral" | "persistent" {
  return parseEnum(raw ?? "ephemeral", MODES, "--mode") === "ephemeral" ? "ephemeral" : "persistent";
}

const modeLabel = (mode: string | undefined): string => (mode === "persistent" ? "always-on" : "ephemeral");

function checkServerCount(f: PoolFlags): void {
  if (f.server.length > MAX_POOL_SERVERS) throw badUsage(`at most ${MAX_POOL_SERVERS} --server values`);
}

/** Servers by slug, name or id, each id once and in the order given. */
async function resolveMembers(client: HttpClient, tid: string, refs: string[]): Promise<string[]> {
  return [...new Set(await resolveServerIds(client, tid, refs))];
}

/** An always-on pool takes no cloud settings or budget; say which flag is wrong before calling the API. */
function rejectCloudFlags(f: PoolFlags): void {
  const given = ([
    ["--provider", f.provider], ["--credential", f.credential], ["--location", f.location], ["--server-type", f.serverType],
    ["--fallback-type", f.fallbackType.length > 0 ? f.fallbackType : undefined], ["--arch", f.arch], ["--market", f.market],
    ["--image", f.image], ["--stock-image", f.stockImage], ["--volume", f.volume], ["--max-machines", f.maxMachines],
    ["--budget", f.budget], ["--budget-currency", f.budgetCurrency],
  ] as const).filter(([, value]) => value !== undefined).map(([flag]) => flag);
  if (given.length > 0) throw badUsage(`${given.join(", ")}: an always-on pool runs jobs on your own servers and takes no cloud settings or budget`);
}

function matching(raw: string, pattern: RegExp, flag: string): string {
  if (!pattern.test(raw)) throw badUsage(`invalid ${flag}: '${raw}'`);
  return raw;
}

function poolFields(f: PoolFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (f.name !== undefined) body["name"] = f.name;
  if (f.location !== undefined) body["location"] = matching(f.location, LOCATION, "--location");
  if (f.serverType !== undefined) body["server_type"] = matching(f.serverType, SERVER_TYPE, "--server-type");
  if (f.fallbackType.length > 0) {
    if (f.fallbackType.length > 10) throw badUsage("at most 10 --fallback-type values");
    body["fallback_server_types"] = f.fallbackType.map((t) => matching(t, SERVER_TYPE, "--fallback-type"));
  }
  if (f.arch !== undefined) body["arch"] = parseEnum(f.arch, ["amd64", "arm64"] as const, "--arch");
  if (f.market !== undefined) body["market"] = parseEnum(f.market, MARKETS, "--market");
  if (f.image !== undefined) body["image"] = f.image === "none" ? null : f.image;
  if (f.stockImage !== undefined) body["stock_image"] = matching(f.stockImage, STOCK_IMAGE, "--stock-image");
  if (f.volume !== undefined) body["volume_gb"] = parseIntFlag(f.volume, "--volume", 20, 500);
  if (f.maxMachines !== undefined) body["max_machines"] = parseIntFlag(f.maxMachines, "--max-machines", 1, 50);
  if (f.jobTimeLimit !== undefined) body["job_time_limit_minutes"] = parseIntFlag(f.jobTimeLimit, "--job-time-limit", 5, 7200);
  if (f.budget !== undefined) body["monthly_budget_cents"] = parseMoney(f.budget, "--budget");
  if (f.budgetCurrency !== undefined) body["budget_currency"] = matching(f.budgetCurrency.toUpperCase(), CURRENCY, "--budget-currency");
  return body;
}

async function resolveCredential(client: HttpClient, tid: string, ref: string, provider: string | undefined): Promise<CloudCredential> {
  const all = await client.get<CloudCredential[]>(`/tenants/${tid}/cloud-credentials`);
  const matches = all.filter(
    (c) => (c.id === ref || c.label === ref) && (provider === undefined || c.provider === provider) && c.provider !== "cloudflare",
  );
  const [only] = matches;
  if (matches.length === 1 && only) return only;
  if (matches.length > 1) throw badUsage(`credential '${ref}' matches several providers; pass --provider hetzner or aws`);
  throw exitError(`${provider ?? "cloud"} credential '${ref}' not found`, EXIT.NOT_FOUND);
}

function describeVariables(vars: TestVariable[]): string {
  return vars.map((v) => (v.secret ? `${v.key} (secret)` : `${v.key}=${v.value ?? ""}`)).join(", ");
}

function describeStorage(storage: TestPoolStorage | null | undefined): string {
  if (!storage) return "none (jobs with a cache or artifacts cannot run)";
  const place = storage.prefix ? `${storage.bucket}/${storage.prefix}` : storage.bucket;
  return `${place} in ${storage.region} with ${storage.credential_name ?? storage.credential_id}, caches ${storage.cache_retention_days} d, artifacts ${storage.artifact_retention_days} d`;
}

function describeRegistries(ids: string[] | undefined, names: Map<string, string>): string {
  return ids && ids.length > 0 ? ids.map((id) => names.get(id) ?? id).join(", ") : "none";
}

function poolRow(p: TestPool, fmt: OutputFormat): Record<string, unknown> {
  return {
    ...p,
    type: p.mode === "persistent" ? "-" : `${p.server_type} ${p.location}`,
    machines: `${p.live_machines}/${p.max_machines}`,
    budget: formatMinor(p.monthly_budget_cents, p.budget_currency),
    ...(fmt === "text" ? { mode: modeLabel(p.mode), provider: p.provider ?? "-" } : {}),
  };
}

/** A pool's servers by slug, so the table names what `--server` takes. */
async function describeServers(client: HttpClient, tid: string, ids: string[]): Promise<string> {
  const slugs = new Map((await client.get<Server[]>(`/tenants/${tid}/servers/`)).map((s) => [s.id, s.slug]));
  return ids.map((id) => slugs.get(id) ?? id).join(", ");
}

export function registerTestPools(program: Command): void {
  const g = program.command("test-pools").description("manage test pools (machines that run your test files)");

  g.command("ls")
    .description("list test pools")
    .option("--skip <n>", "pagination skip", "0")
    .option("--limit <n>", "pagination limit", "20")
    .action(async (opts: { skip: string; limit: string }) => {
      const fmt = resolveFormat(globalOutput(program));
      const skip = parseOffset(opts.skip);
      const limit = parseLimit(opts.limit, HARD_LIMIT);
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const res = await ctx.client.get<PaginatedResponse<TestPool>>(`/tenants/${tid}/test-pools?skip=${skip}&limit=${limit}`);
      printList(
        res.items.map((p) => poolRow(p, fmt)),
        [
          { key: "slug", label: "SLUG" },
          { key: "name", label: "NAME" },
          { key: "mode", label: "MODE" },
          { key: "provider", label: "PROVIDER" },
          { key: "type", label: "TYPE" },
          { key: "machines", label: "MACHINES" },
          { key: "budget", label: "BUDGET" },
          { key: "id", label: "ID" },
        ],
        fmt,
      );
    });

  g.command("get <pool>")
    .description("show one test pool (pool slug or id; secret values are never shown)")
    .action(async (ref: string) => {
      const fmt = resolveFormat(globalOutput(program));
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const id = await resolveTestPool(ctx.client, tid, ref);
      const pool = await ctx.client.get<TestPool>(`/tenants/${tid}/test-pools/${id}`);
      if (fmt !== "text") {
        printObject({ ...pool }, fmt);
        return;
      }
      const { registry_credential_ids: registryIds, server_ids: serverIds = [], ...rest } = pool;
      const names = new Map((registryIds?.length ? await listRegistryCredentials(ctx.client, tid) : []).map((c) => [c.id, c.name]));
      const shared = { variables: describeVariables(pool.variables), storage: describeStorage(pool.storage), registries: describeRegistries(registryIds, names) };
      if (pool.mode !== "persistent") {
        printObject({ ...rest, mode: modeLabel(pool.mode), ...shared }, fmt);
        return;
      }
      const members = Object.fromEntries(Object.entries(rest).filter(([key]) => !(CLOUD_FIELDS as readonly string[]).includes(key)));
      printObject(
        {
          ...members,
          mode: modeLabel(pool.mode),
          servers: await describeServers(ctx.client, tid, serverIds),
          busy: `${pool.live_machines} of ${serverIds.length}`,
          ...shared,
        },
        fmt,
      );
    });

  addPoolOptions(
    g
      .command("create")
      .description("create a test pool: ephemeral (machines Reoclo creates in your cloud account) or always-on (your own servers)")
      .requiredOption("--name <name>", "pool name")
      .option("--mode <mode>", "ephemeral (default) or always-on")
      .option("--server <idOrSlug>", "always-on: server that runs jobs (repeatable, at least one; build or both role, connected by the runner)", collect, [] as string[])
      .option("--slug <slug>", "slug test files select the pool with (default: from the name; cannot change later)")
      .option("--provider <provider>", "hetzner or aws (default: the credential's provider)"),
  )
    .addHelpText(
      "after",
      `
Examples:
  $ reoclo test-pools create --name CI --credential hetzner-main --location fsn1 --server-type cx33
  $ reoclo test-pools create --name CI --mode always-on --server build-1 --server build-2
`,
    )
    .action(async (opts: PoolFlags & { name: string; slug?: string }) => {
    const mode = parseMode(opts.mode);
    if (mode === "persistent") {
      if (opts.server.length === 0) throw badUsage("at least one --server is required for an always-on pool");
      checkServerCount(opts);
      rejectCloudFlags(opts);
    } else {
      if (opts.server.length > 0) throw badUsage("--server is for always-on pools; an ephemeral pool creates its machines on demand");
      for (const [flag, value] of [["--credential", opts.credential], ["--location", opts.location], ["--server-type", opts.serverType]] as const) {
        if (value === undefined) throw badUsage(`${flag} is required`);
      }
    }
    const provider = opts.provider === undefined ? undefined : parseEnum(opts.provider, PROVIDERS, "--provider");
    const slug = opts.slug === undefined ? undefined : matching(opts.slug, SLUG, "--slug");
    const fields = poolFields(opts);
    const variables = parseVariables(opts.var, opts.secret);
    const storage = storageChanges(opts);
    const ctx = await bootstrap();
    const tid = await requireTenantId(ctx);
    const placement =
      mode === "persistent"
        ? { mode, server_ids: await resolveMembers(ctx.client, tid, opts.server) }
        : await resolveCredential(ctx.client, tid, opts.credential ?? "", provider).then((c) => ({ provider: c.provider, cloud_credential_id: c.id }));
    if (opts.registry.length > 0) fields["registry_credential_ids"] = await resolveRegistryCredentials(ctx.client, tid, opts.registry);
    const body = {
      ...fields,
      ...(slug === undefined ? {} : { slug }),
      ...placement,
      variables,
      ...(hasStorageChanges(storage) ? { storage: await poolStorageBody(ctx.client, tid, storage, null) } : {}),
    };
    const pool = await ctx.client.post<TestPool>(`/tenants/${tid}/test-pools`, body);
    printMutation(program, { ...pool }, `✓ test pool created: ${pool.name} (slug: ${pool.slug}, id: ${pool.id})`);
  });

  addPoolOptions(
    g
      .command("edit <pool>")
      .description("update a test pool (the slug, provider and mode cannot change)")
      .option("--name <name>", "new name")
      .option("--server <idOrSlug>", "always-on: server that runs jobs (repeatable; replaces the pool's list)", collect, [] as string[])
      .addOption(new Option("--mode <mode>").hideHelp())
      .option("--unset-var <KEY>", "delete a variable (repeatable)", collect, [] as string[])
      .option("--no-storage", "remove the pool's bucket (jobs with a cache or artifacts then cannot run)")
      .option("--no-registries", "remove every registry credential from the pool"),
  ).action(async (ref: string, opts: PoolFlags & { unsetVar: string[]; storage: boolean; registries: boolean }) => {
    if (opts.mode !== undefined) throw badUsage("a pool's mode is set when it is created and cannot change; create a new pool instead");
    checkServerCount(opts);
    const fields = poolFields(opts);
    const set = parseVariables(opts.var, opts.secret);
    const unset = parseUnsetKeys(opts.unsetVar, set);
    const storage = storageChanges(opts);
    const changesStorage = hasStorageChanges(storage);
    if (!opts.storage && changesStorage) throw badUsage("--no-storage cannot be combined with the other storage options");
    if (!opts.registries && opts.registry.length > 0) throw badUsage("--no-registries cannot be combined with --registry");
    const changesRegistries = !opts.registries || opts.registry.length > 0;
    if (
      Object.keys(fields).length === 0 && set.length === 0 && unset.length === 0 && opts.credential === undefined && opts.server.length === 0 &&
      opts.storage && !changesStorage && !changesRegistries
    ) {
      throw badUsage("no fields to update");
    }
    const ctx = await bootstrap();
    const tid = await requireTenantId(ctx);
    const id = await resolveTestPool(ctx.client, tid, ref);
    const current = await ctx.client.get<TestPool>(`/tenants/${tid}/test-pools/${id}`);
    if (current.mode === "persistent") {
      rejectCloudFlags(opts);
    } else if (opts.server.length > 0) {
      throw badUsage("--server is for always-on pools; this pool is ephemeral and creates its machines on demand");
    }
    if (opts.server.length > 0) fields["server_ids"] = await resolveMembers(ctx.client, tid, opts.server);
    if (opts.credential !== undefined) {
      fields["cloud_credential_id"] = (await resolveCredential(ctx.client, tid, opts.credential, current.provider ?? undefined)).id;
    }
    if (!opts.storage) fields["storage"] = null;
    if (changesRegistries) fields["registry_credential_ids"] = opts.registries ? await resolveRegistryCredentials(ctx.client, tid, opts.registry) : [];
    if (changesStorage) fields["storage"] = await poolStorageBody(ctx.client, tid, storage, current?.storage);
    const variables: Record<string, { value: string; secret: boolean } | null> = {};
    for (const v of set) variables[v.key] = { value: v.value, secret: v.secret };
    for (const key of unset) variables[key] = null;
    const body = set.length + unset.length > 0 ? { ...fields, variables } : fields;
    const pool = await ctx.client.patch<TestPool>(`/tenants/${tid}/test-pools/${id}`, body);
    printMutation(program, { ...pool }, `✓ test pool updated: ${pool.name} (slug: ${pool.slug}, id: ${pool.id})`);
  });

  g.command("rm <pool>")
    .description("delete a test pool (it must have no live machines or active runs)")
    .option("--yes", "skip confirmation prompt")
    .action(async (ref: string, opts: { yes?: boolean }) => {
      await confirmOrExit(`delete test pool ${ref}? [y/N]: `, opts.yes);
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const id = await resolveTestPool(ctx.client, tid, ref);
      await ctx.client.del<void>(`/tenants/${tid}/test-pools/${id}`);
      process.stdout.write(`✓ test pool removed: ${ref}\n`);
    });

  g.command("machines <pool>")
    .description("list the machines a test pool has created, newest first")
    .option("--skip <n>", "pagination skip", "0")
    .option("--limit <n>", "pagination limit", "20")
    .action(async (ref: string, opts: { skip: string; limit: string }) => {
      const fmt = resolveFormat(globalOutput(program));
      const skip = parseOffset(opts.skip);
      const limit = parseLimit(opts.limit, HARD_LIMIT);
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const id = await resolveTestPool(ctx.client, tid, ref);
      const res = await ctx.client.get<PaginatedResponse<TestMachine>>(`/tenants/${tid}/test-pools/${id}/machines?skip=${skip}&limit=${limit}`);
      const rows = res.items.map((m) => ({
        ...m,
        cost: m.cost ? formatMinor(m.cost.net_minor_units, m.cost.currency) : "-",
        deleted_at: m.deleted_at ?? "",
        error_code: m.error_code ?? "",
      }));
      printList(
        rows as unknown as Array<Record<string, unknown>>,
        [
          { key: "id", label: "ID" },
          { key: "state", label: "STATE" },
          { key: "server_type", label: "TYPE" },
          { key: "location", label: "LOCATION" },
          { key: "created_at", label: "CREATED" },
          { key: "deleted_at", label: "DELETED" },
          { key: "cost", label: "COST" },
          { key: "error_code", label: "ERROR" },
        ],
        fmt,
      );
    });
}
