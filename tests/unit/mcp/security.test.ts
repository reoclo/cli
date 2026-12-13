import { expect, test } from "bun:test";
import { z } from "zod";
import { NotFoundError } from "../../../src/client/errors";
import { registerSecurityTools } from "../../../src/mcp/tools/security";
import type { McpRegistrationContext, OrgScope } from "../../../src/mcp/tools/context";

type Registered = {
  name: string;
  schema: Record<string, z.ZodType>;
  cb: (args: Record<string, unknown>) => Promise<unknown>;
};

function harness(respond: (path: string) => unknown = () => ({ items: [], next_cursor: null })): {
  registry: Registered[];
  gets: string[];
} {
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
      return Promise.resolve(respond(path));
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

test("registers the six read-only security tools, each taking organization", () => {
  const { registry } = harness();
  expect(registry.map((t) => t.name).sort()).toEqual([
    "get_security_incident",
    "get_security_overview",
    "list_security_alerts",
    "list_security_events",
    "list_security_findings",
    "list_security_incidents",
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

test("incidents ask for open ones unless state is all, and pass limit and cursor through", async () => {
  const { registry, gets } = harness();
  await tool(registry, "list_security_incidents").cb({ organization: "acme" });
  await tool(registry, "list_security_incidents").cb({ organization: "acme", state: "all", limit: 10, cursor: "c9" });
  expect(gets).toEqual([
    "/tenants/T-ACME/security/incidents?state=open",
    "/tenants/T-ACME/security/incidents?state=all&limit=10&cursor=c9",
  ]);
});

test("incident limit is capped at 100 and state is open or all", () => {
  const { registry } = harness();
  const schema = tool(registry, "list_security_incidents").schema;
  expect(schema.limit!.safeParse(100).success).toBe(true);
  expect(schema.limit!.safeParse(101).success).toBe(false);
  expect(schema.state!.safeParse("resolved").success).toBe(false);
});

test("get_security_incident returns the incident with its timeline", async () => {
  const incident = { id: "I1", title: "Same SSH key used on 2 servers", alerts: [{ id: "A1" }] };
  const timelineItems = [{ at: "2026-12-13T10:00:00Z", kind: "incident", title: "opened" }];
  const { registry, gets } = harness((path) =>
    path.endsWith("/timeline") ? { items: timelineItems } : incident,
  );
  const result = (await tool(registry, "get_security_incident").cb({
    organization: "acme",
    incident_id: "I1",
  })) as { content: Array<{ text: string }> };
  expect(gets.sort()).toEqual([
    "/tenants/T-ACME/security/incidents/I1",
    "/tenants/T-ACME/security/incidents/I1/timeline",
  ]);
  expect(JSON.parse(result.content[0]!.text)).toEqual({ ...incident, timeline: timelineItems });
});

test("get_security_incident reports an API failure as a tool error", async () => {
  const { registry } = harness((path) => {
    throw new NotFoundError("incident not found", path);
  });
  const result = (await tool(registry, "get_security_incident").cb({
    organization: "acme",
    incident_id: "nope",
  })) as { isError?: boolean; content: Array<{ text: string }> };
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({
    status: 404,
    message: "incident not found",
    path: "/tenants/T-ACME/security/incidents/nope",
  });
});
