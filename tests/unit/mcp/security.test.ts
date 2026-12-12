import { expect, test } from "bun:test";
import { z } from "zod";
import { registerSecurityTools } from "../../../src/mcp/tools/security";
import type { McpRegistrationContext, OrgScope } from "../../../src/mcp/tools/context";

type Registered = {
  name: string;
  schema: Record<string, z.ZodType>;
  cb: (args: Record<string, unknown>) => Promise<unknown>;
};

function harness(): { registry: Registered[]; gets: string[] } {
  const registry: Registered[] = [];
  const server = {
    tool(name: string, ...rest: unknown[]) {
      const cb = rest[rest.length - 1] as Registered["cb"];
      const schema = (rest.find(
        (r) => r && typeof r === "object" && !Array.isArray(r) && typeof r !== "function",
      ) ?? {}) as Registered["schema"];
      registry.push({ name, schema, cb });
    },
  };
  const gets: string[] = [];
  const client = {
    get: (path: string) => {
      gets.push(path);
      return Promise.resolve({ items: [], next_cursor: null });
    },
  } as unknown as McpRegistrationContext["client"];
  const ctx: McpRegistrationContext = {
    client,
    orgParam: { organization: z.string().min(1) },
    resolveOrg: (): Promise<OrgScope> => Promise.resolve({ tenantId: "T-ACME", client }),
  };
  registerSecurityTools(server as never, ctx);
  return { registry, gets };
}

function tool(registry: Registered[], name: string): Registered {
  const found = registry.find((t) => t.name === name);
  if (!found) throw new Error(`${name} not registered`);
  return found;
}

test("registers the four read-only security tools, each taking organization", () => {
  const { registry } = harness();
  expect(registry.map((t) => t.name).sort()).toEqual([
    "get_security_overview",
    "list_security_alerts",
    "list_security_events",
    "list_security_findings",
  ]);
  for (const t of registry) {
    expect(Object.keys(t.schema), `${t.name} must expose organization`).toContain("organization");
  }
});

test("alerts and findings ask for open items unless all is set", async () => {
  const { registry, gets } = harness();
  await tool(registry, "list_security_alerts").cb({ organization: "acme" });
  await tool(registry, "list_security_alerts").cb({ organization: "acme", all: true, server_id: "S1", limit: 5 });
  await tool(registry, "list_security_findings").cb({ organization: "acme", severity: "high" });
  await tool(registry, "list_security_findings").cb({ organization: "acme", all: true, cursor: "c2" });
  expect(gets).toEqual([
    "/tenants/T-ACME/security/alerts?state=open",
    "/tenants/T-ACME/security/alerts?state=all&server_id=S1&limit=5",
    "/tenants/T-ACME/security/findings?status=open&severity=high",
    "/tenants/T-ACME/security/findings?status=all&cursor=c2",
  ]);
});

test("events pass every filter through and the overview takes none", async () => {
  const { registry, gets } = harness();
  await tool(registry, "list_security_events").cb({
    organization: "acme",
    server_id: "S1",
    kind: "ssh_login",
    outcome: "alerted",
    since: "2026-12-07T00:00:00Z",
    limit: 20,
  });
  await tool(registry, "list_security_events").cb({ organization: "acme" });
  await tool(registry, "get_security_overview").cb({ organization: "acme" });
  expect(gets).toEqual([
    "/tenants/T-ACME/security/events?server_id=S1&kind=ssh_login&outcome=alerted&since=2026-12-07T00%3A00%3A00Z&limit=20",
    "/tenants/T-ACME/security/events",
    "/tenants/T-ACME/security/overview",
  ]);
});
