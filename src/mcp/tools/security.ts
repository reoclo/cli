/**
 * Intrusion detection tools: each server's monitoring coverage, security
 * alerts, dangerous configuration findings, the raw security events and the
 * incidents that tie alerts on several servers together.
 * Read-only; acknowledging or resolving an alert or incident stays a CLI/app action.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { McpRegistrationContext } from "./context";
import { asToolError, asToolResult } from "./common";

const EVENT_KINDS = [
  "ssh_login",
  "process_suspicious",
  "file_changed",
  "postgres_auth_failures",
  "runner_stopping",
  "runner_started",
  "runner_silent",
  "log_tampered",
] as const;
const EVENT_OUTCOMES = ["alerted", "attributed", "baselined", "recorded"] as const;

const limitParam = z
  .number()
  .int()
  .min(1)
  .max(200)
  .optional()
  .describe("Most items to return (max 200)");
const incidentLimitParam = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe("Most incidents to return (max 100)");
const cursorParam = z
  .string()
  .optional()
  .describe("next_cursor from the previous page; leave out for the first page");

function withQuery(path: string, params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function registerSecurityTools(
  server: McpServer,
  ctx: McpRegistrationContext,
): void {
  server.tool(
    "get_security_overview",
    "Intrusion detection overview for an organization: per server, whether its runner monitors as root or rootless, which checks run and why some cannot, and its open security alerts and findings",
    { ...ctx.orgParam },
    async (args) => {
      try {
        const { tenantId, client } = await ctx.resolveOrg(args.organization);
        return asToolResult(await client.get(`/tenants/${tenantId}/security/overview`));
      } catch (error: unknown) {
        return asToolError(error);
      }
    },
  );

  server.tool(
    "list_security_alerts",
    "List security alerts (unfamiliar SSH logins, lateral movement, suspicious processes, changed sensitive files, PostgreSQL login bursts, runner tampering), open ones unless all is set. Each has what happened, why it matters and what to do.",
    {
      ...ctx.orgParam,
      server_id: z.string().optional().describe("Only alerts for this server ID"),
      all: z.boolean().optional().describe("Include acknowledged and resolved alerts"),
      limit: limitParam,
      cursor: cursorParam,
    },
    async ({ server_id, all, limit, cursor, ...args }) => {
      try {
        const { tenantId, client } = await ctx.resolveOrg(args.organization);
        const params = new URLSearchParams({ state: all ? "all" : "open" });
        if (server_id) params.set("server_id", server_id);
        if (limit !== undefined) params.set("limit", String(limit));
        if (cursor) params.set("cursor", cursor);
        return asToolResult(await client.get(withQuery(`/tenants/${tenantId}/security/alerts`, params)));
      } catch (error: unknown) {
        return asToolError(error);
      }
    },
  );

  server.tool(
    "list_security_events",
    "List security events newest first (SSH logins, suspicious processes, file changes, PostgreSQL failed logins, runner stops, cleared logs), each with its outcome: alerted, attributed to Reoclo, already known, or recorded",
    {
      ...ctx.orgParam,
      server_id: z.string().optional().describe("Only events from this server ID"),
      kind: z.enum(EVENT_KINDS).optional().describe("Only events of this kind"),
      outcome: z.enum(EVENT_OUTCOMES).optional().describe("Only events with this outcome"),
      since: z.string().optional().describe("Earliest time, ISO 8601"),
      until: z.string().optional().describe("Latest time, ISO 8601"),
      limit: limitParam,
      cursor: cursorParam,
    },
    async ({ server_id, kind, outcome, since, until, limit, cursor, ...args }) => {
      try {
        const { tenantId, client } = await ctx.resolveOrg(args.organization);
        const params = new URLSearchParams();
        if (server_id) params.set("server_id", server_id);
        if (kind) params.set("kind", kind);
        if (outcome) params.set("outcome", outcome);
        if (since) params.set("since", since);
        if (until) params.set("until", until);
        if (limit !== undefined) params.set("limit", String(limit));
        if (cursor) params.set("cursor", cursor);
        return asToolResult(await client.get(withQuery(`/tenants/${tenantId}/security/events`, params)));
      } catch (error: unknown) {
        return asToolError(error);
      }
    },
  );

  server.tool(
    "list_security_findings",
    "List dangerous configuration found on servers (privileged containers, mounted Docker sockets, host namespaces, a Docker API on TCP, sudo rules that amount to root, PostgreSQL open to any address or without connection logging), open ones unless all is set",
    {
      ...ctx.orgParam,
      server_id: z.string().optional().describe("Only findings for this server ID"),
      severity: z.enum(["high", "medium", "low"]).optional().describe("Only findings of this severity"),
      all: z.boolean().optional().describe("Include resolved and expected findings"),
      limit: limitParam,
      cursor: cursorParam,
    },
    async ({ server_id, severity, all, limit, cursor, ...args }) => {
      try {
        const { tenantId, client } = await ctx.resolveOrg(args.organization);
        const params = new URLSearchParams({ status: all ? "all" : "open" });
        if (server_id) params.set("server_id", server_id);
        if (severity) params.set("severity", severity);
        if (limit !== undefined) params.set("limit", String(limit));
        if (cursor) params.set("cursor", cursor);
        return asToolResult(await client.get(withQuery(`/tenants/${tenantId}/security/findings`, params)));
      } catch (error: unknown) {
        return asToolError(error);
      }
    },
  );

  server.tool(
    "list_security_incidents",
    "List security incidents: alerts that share an SSH key, address, file hash or behaviour across servers, grouped into one incident with its servers, keys and severity. Open incidents first; state all adds resolved ones.",
    {
      ...ctx.orgParam,
      state: z.enum(["open", "all"]).optional().describe("open (default) or all"),
      limit: incidentLimitParam,
      cursor: cursorParam,
    },
    async ({ state, limit, cursor, ...args }) => {
      try {
        const { tenantId, client } = await ctx.resolveOrg(args.organization);
        const params = new URLSearchParams({ state: state ?? "open" });
        if (limit !== undefined) params.set("limit", String(limit));
        if (cursor) params.set("cursor", cursor);
        return asToolResult(await client.get(withQuery(`/tenants/${tenantId}/security/incidents`, params)));
      } catch (error: unknown) {
        return asToolError(error);
      }
    },
  );

  server.tool(
    "get_security_incident",
    "Get one security incident: its servers, keys and member alerts (each with what happened, why it matters and what to do), plus its timeline in time order: the incident's own changes, each alert's lifecycle and the events behind each alert.",
    {
      ...ctx.orgParam,
      incident_id: z.string().min(1).describe("Incident ID from list_security_incidents"),
    },
    async ({ incident_id, ...args }) => {
      try {
        const { tenantId, client } = await ctx.resolveOrg(args.organization);
        const base = `/tenants/${tenantId}/security/incidents/${encodeURIComponent(incident_id)}`;
        const [incident, timeline] = await Promise.all([
          client.get<Record<string, unknown>>(base),
          client.get<{ items: unknown[] }>(`${base}/timeline`),
        ]);
        return asToolResult({ ...incident, timeline: timeline.items });
      } catch (error: unknown) {
        return asToolError(error);
      }
    },
  );
}
