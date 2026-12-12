// src/commands/security.ts
//
// Intrusion detection (Phase 1): what each server's runner reports about SSH
// logins, suspicious processes, changed sensitive files and dangerous
// configuration. Security alerts are ordinary alerts too, so `alerts ack` and
// `alerts resolve` act on them; these commands read the security view.
import type { Command } from "commander";
import { bootstrap, requireTenantId } from "../client/bootstrap";
import { requireCapability, withCompletion } from "../client/command-meta";
import { ApiError, NotFoundError } from "../client/errors";
import { resolveServer } from "../client/resolve";
import { globalOutput, printList, resolveFormat } from "../ui/output";

const CAPABILITY = "security:read";
const LIMIT_MAX = 200;

// Mirror the API's event kinds, evaluation outcomes and finding severities.
export const EVENT_KINDS = [
  "ssh_login",
  "process_suspicious",
  "file_changed",
  "postgres_auth_failures",
  "runner_stopping",
  "runner_started",
  "runner_silent",
  "log_tampered",
];
export const EVENT_OUTCOMES = ["alerted", "attributed", "baselined", "recorded"];
const FINDING_SEVERITIES = ["high", "medium", "low"];

interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

/** The security routes answer 403 or 404 when the organization's plan does not include intrusion detection. */
async function withSecurityHint<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
      const notFound = new NotFoundError(
        "intrusion detection is not available for this organization, or you cannot view servers",
        e.path,
      );
      notFound.hint = "Security events need the intrusion detection feature and runner 1.61.0 or later.";
      throw notFound;
    }
    throw e;
  }
}

function usageError(message: string): Error {
  const e = new Error(message) as Error & { exitCode: number };
  e.exitCode = 4;
  return e;
}

function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) {
    throw usageError(`invalid --limit '${raw}' (expected 1-${LIMIT_MAX})`);
  }
  return limit;
}

const DURATION_UNITS_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** `--since` takes a duration back from now (30m, 24h, 7d) or an ISO 8601 time. */
export function sinceToIso(raw: string, now: Date = new Date()): string {
  const match = /^(\d+)([mhd])$/.exec(raw.trim());
  if (match) {
    const [, amount, unit] = match;
    return new Date(now.getTime() - Number(amount) * DURATION_UNITS_MS[unit!]!).toISOString();
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw usageError(`invalid --since '${raw}' (expected a duration like 30m, 24h, 7d, or an ISO time)`);
  }
  return parsed.toISOString();
}

function query(params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function warnMore(fmt: string, page: Page<unknown>, what: string): void {
  if (fmt === "text" && page.next_cursor) {
    process.stderr.write(`showing the first ${page.items.length} ${what}; narrow with --server or raise --limit\n`);
  }
}

export function registerSecurity(program: Command): void {
  const g = program
    .command("security")
    .description("intrusion detection: security alerts, findings and events per server");

  const overviewCmd = g
    .command("overview")
    .description("each server's monitoring coverage with its open alerts and findings")
    .action(async () => {
      const fmt = resolveFormat(globalOutput(program));
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const overview = await withSecurityHint(() =>
        ctx.client.get<{ servers: Array<Record<string, unknown>> }>(`/tenants/${tid}/security/overview`),
      );
      if (fmt !== "text") {
        printList(overview.servers, [], fmt);
        return;
      }
      const rows = overview.servers.map((s) => {
        const alerts = (s["open_alerts"] ?? {}) as Record<string, number>;
        const findings = (s["open_findings"] ?? {}) as Record<string, number>;
        return {
          server: s["server_name"],
          mode: s["runner_mode"] ?? "",
          monitoring: s["monitoring"],
          critical: alerts["critical"] ?? 0,
          warn: alerts["warn"] ?? 0,
          findings: (findings["high"] ?? 0) + (findings["medium"] ?? 0) + (findings["low"] ?? 0),
          last_event_at: s["last_event_at"] ?? "",
        };
      });
      printList(
        rows,
        [
          { key: "server", label: "SERVER" },
          { key: "mode", label: "RUNNER" },
          { key: "monitoring", label: "MONITORING" },
          { key: "critical", label: "CRITICAL" },
          { key: "warn", label: "WARN" },
          { key: "findings", label: "FINDINGS" },
          { key: "last_event_at", label: "LAST EVENT" },
        ],
        fmt,
      );
    });
  requireCapability(overviewCmd, CAPABILITY);

  const alertsCmd = g
    .command("alerts")
    .description("security alerts (open ones by default); act on them with 'reoclo alerts ack|resolve'")
    .option("--server <server>", "only this server (slug, name or id)")
    .option("--all", "include acknowledged and resolved alerts")
    .option("--limit <n>", `most alerts to list (max ${LIMIT_MAX})`)
    .action(async (opts: { server?: string; all?: boolean; limit?: string }) => {
      const fmt = resolveFormat(globalOutput(program));
      const limit = parseLimit(opts.limit);
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const params = new URLSearchParams({ state: opts.all ? "all" : "open" });
      if (opts.server) params.set("server_id", await resolveServer(ctx.client, tid, opts.server));
      if (limit !== null) params.set("limit", String(limit));
      const page = await withSecurityHint(() =>
        ctx.client.get<Page<Record<string, unknown>>>(`/tenants/${tid}/security/alerts${query(params)}`),
      );
      printList(
        page.items,
        [
          { key: "id", label: "ID" },
          { key: "severity", label: "SEVERITY" },
          { key: "state", label: "STATE" },
          { key: "alert_code", label: "CODE" },
          { key: "server_name", label: "SERVER" },
          { key: "fired_at", label: "FIRED" },
        ],
        fmt,
      );
      warnMore(fmt, page, "alerts");
    });
  requireCapability(alertsCmd, CAPABILITY);
  withCompletion(alertsCmd, { flags: { "--server": "servers" } });

  const eventsCmd = g
    .command("events")
    .description("security events newest first, with what each one led to")
    .option("--server <server>", "only this server (slug, name or id)")
    .option("--kind <kind>", `only this kind (${EVENT_KINDS.join("|")})`)
    .option("--outcome <outcome>", `only this outcome (${EVENT_OUTCOMES.join("|")})`)
    .option("--since <since>", "earliest time: a duration like 30m, 24h, 7d, or an ISO time")
    .option("--limit <n>", `most events to list (max ${LIMIT_MAX})`)
    .action(
      async (opts: { server?: string; kind?: string; outcome?: string; since?: string; limit?: string }) => {
        const fmt = resolveFormat(globalOutput(program));
        const limit = parseLimit(opts.limit);
        if (opts.kind && !EVENT_KINDS.includes(opts.kind)) {
          throw usageError(`invalid --kind '${opts.kind}' (expected ${EVENT_KINDS.join(", ")})`);
        }
        if (opts.outcome && !EVENT_OUTCOMES.includes(opts.outcome)) {
          throw usageError(`invalid --outcome '${opts.outcome}' (expected ${EVENT_OUTCOMES.join(", ")})`);
        }
        const since = opts.since ? sinceToIso(opts.since) : null;
        const ctx = await bootstrap();
        const tid = await requireTenantId(ctx);
        const params = new URLSearchParams();
        if (opts.server) params.set("server_id", await resolveServer(ctx.client, tid, opts.server));
        if (opts.kind) params.set("kind", opts.kind);
        if (opts.outcome) params.set("outcome", opts.outcome);
        if (since) params.set("since", since);
        if (limit !== null) params.set("limit", String(limit));
        const page = await withSecurityHint(() =>
          ctx.client.get<Page<Record<string, unknown>>>(`/tenants/${tid}/security/events${query(params)}`),
        );
        printList(
          page.items,
          [
            { key: "occurred_at", label: "WHEN" },
            { key: "server_name", label: "SERVER" },
            { key: "kind", label: "KIND" },
            { key: "outcome", label: "OUTCOME" },
            { key: "summary", label: "SUMMARY" },
          ],
          fmt,
        );
        warnMore(fmt, page, "events");
      },
    );
  requireCapability(eventsCmd, CAPABILITY);
  withCompletion(eventsCmd, {
    flags: { "--server": "servers", "--kind": { enum: EVENT_KINDS }, "--outcome": { enum: EVENT_OUTCOMES } },
  });

  const findingsCmd = g
    .command("findings")
    .description("dangerous configuration found on servers (open ones by default)")
    .option("--server <server>", "only this server (slug, name or id)")
    .option("--severity <severity>", `only this severity (${FINDING_SEVERITIES.join("|")})`)
    .option("--all", "include resolved and expected findings")
    .action(async (opts: { server?: string; severity?: string; all?: boolean }) => {
      const fmt = resolveFormat(globalOutput(program));
      if (opts.severity && !FINDING_SEVERITIES.includes(opts.severity)) {
        throw usageError(`invalid --severity '${opts.severity}' (expected ${FINDING_SEVERITIES.join(", ")})`);
      }
      const ctx = await bootstrap();
      const tid = await requireTenantId(ctx);
      const params = new URLSearchParams({ status: opts.all ? "all" : "open" });
      if (opts.server) params.set("server_id", await resolveServer(ctx.client, tid, opts.server));
      if (opts.severity) params.set("severity", opts.severity);
      const page = await withSecurityHint(() =>
        ctx.client.get<Page<Record<string, unknown>>>(`/tenants/${tid}/security/findings${query(params)}`),
      );
      printList(
        page.items,
        [
          { key: "severity", label: "SEVERITY" },
          { key: "status", label: "STATUS" },
          { key: "server_name", label: "SERVER" },
          { key: "rule", label: "RULE" },
          { key: "title", label: "TITLE" },
        ],
        fmt,
      );
      warnMore(fmt, page, "findings");
    });
  requireCapability(findingsCmd, CAPABILITY);
  withCompletion(findingsCmd, {
    flags: { "--server": "servers", "--severity": { enum: FINDING_SEVERITIES } },
  });
}
