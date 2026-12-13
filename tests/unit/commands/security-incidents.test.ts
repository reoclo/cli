import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Command } from "commander";
import { registerSecurity } from "../../../src/commands/security";
import { getRequiredCapability } from "../../../src/client/command-meta";
import { NotFoundError } from "../../../src/client/errors";
import { EXIT } from "../../../src/client/exit-codes";

const INCIDENT = {
  id: "INC-1",
  title: "Same SSH key used on 2 servers",
  severity: "critical",
  state: "open",
  servers: [
    { server_id: "S1", server_name: "web-01" },
    { server_id: "S2", server_name: null },
  ],
  keys: ["key:SHA256:abc", "address:203.0.113.7"],
  alert_count: 2,
  alert_instance_id: "AL-0",
  opened_at: "2026-12-13T10:00:00Z",
  updated_at: "2026-12-13T10:30:00Z",
  resolved_at: null,
  resolved_by: null,
  resolved_by_name: null,
  resolution_note: null,
};
const RESOLVED = { ...INCIDENT, id: "INC-2", title: "Old incident", state: "resolved", severity: "warn" };
const DETAIL = {
  ...INCIDENT,
  alerts: [
    { id: "AL-1", severity: "critical", state: "open", alert_code: "security.ssh_login", server_name: "web-01", fired_at: "2026-12-13T10:00:00Z" },
    { id: "AL-2", severity: "warn", state: "open", alert_code: "security.ssh_login", server_name: "db-01", fired_at: "2026-12-13T10:20:00Z" },
  ],
};
const TIMELINE = {
  items: [
    { at: "2026-12-13T10:00:00Z", kind: "incident", server_id: "S1", server_name: "web-01", severity: "critical", title: "Incident opened", detail: "first alert", refs: {} },
    { at: "2026-12-13T10:05:00Z", kind: "event", server_id: "S1", server_name: "web-01", severity: "warn", title: "SSH login from 203.0.113.7", detail: "key abc", refs: {} },
    { at: "2026-12-13T10:20:00Z", kind: "alert", server_id: "S2", server_name: "db-01", severity: "critical", title: "Alert fired", detail: "same key", refs: {} },
  ],
};
const MARKDOWN = "# Incident INC-1\n\nSame SSH key used on 2 servers\n";
const REPORT_JSON = { incident: { id: "INC-1" }, timeline: [] };

type Route = (url: URL) => Response | undefined;

let tmp: string;
let calls: URL[];
let stdout: string;
let stderr: string;
let routes: Route[];
const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function fakeApi(): void {
  routes = [
    (u) => (u.pathname.endsWith("/auth/me") ? jsonResponse({ tenant_id: "T1", tenant_slug: "acme" }) : undefined),
    (u) => (u.pathname.endsWith("/auth/me/capabilities") ? jsonResponse({ capabilities: [] }) : undefined),
    (u) => {
      if (!u.pathname.endsWith("/tenants/T1/security/incidents")) return undefined;
      return jsonResponse({
        items: u.searchParams.get("state") === "all" ? [INCIDENT, RESOLVED] : [INCIDENT],
        next_cursor: null,
      });
    },
    (u) => (u.pathname.endsWith("/security/incidents/INC-1") ? jsonResponse(DETAIL) : undefined),
    (u) => (u.pathname.endsWith("/security/incidents/INC-1/timeline") ? jsonResponse(TIMELINE) : undefined),
    (u) => {
      if (!u.pathname.endsWith("/security/incidents/INC-1/report")) return undefined;
      return u.searchParams.get("format") === "json"
        ? jsonResponse(REPORT_JSON)
        : new Response(MARKDOWN, { headers: { "content-type": "text/markdown; charset=utf-8" } });
    },
  ];
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sec-incidents-"));
  process.env.REOCLO_CONFIG_DIR = tmp;
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_test";
  process.env.REOCLO_API_URL = "https://api.test";
  delete process.env.REOCLO_AUTOMATION_KEY;
  calls = [];
  stdout = "";
  stderr = "";
  fakeApi();
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    url.pathname = url.pathname.replace(/^\/mcp(?=\/)/, "");
    calls.push(url);
    for (const route of routes) {
      const res = route(url);
      if (res) return Promise.resolve(res);
    }
    return Promise.resolve(jsonResponse({ detail: "Not Found" }, 404));
  }) as unknown as typeof fetch;
  spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.REOCLO_CONFIG_DIR;
  delete process.env.REOCLO_MACHINE_TOKEN;
  delete process.env.REOCLO_API_URL;
  (process.stdout.write as unknown as { mockRestore?: () => void }).mockRestore?.();
  (process.stderr.write as unknown as { mockRestore?: () => void }).mockRestore?.();
});

async function runRaw(...args: string[]): Promise<void> {
  const program = new Command().option("-o, --output <fmt>", "output format", "text");
  registerSecurity(program);
  await program.parseAsync(args, { from: "user" });
}

async function run(...args: string[]): Promise<void> {
  await runRaw("-o", "text", ...args);
}

async function failure(...args: string[]): Promise<{ message: string; exitCode?: number }> {
  try {
    await run(...args);
  } catch (e) {
    return e as { message: string; exitCode?: number };
  }
  throw new Error("expected the command to fail");
}

function securityCmd(): Command {
  const p = new Command();
  registerSecurity(p);
  return p.commands.find((c) => c.name() === "security")!;
}

describe("reoclo security incidents and incident: registration", () => {
  test("both need security:read", () => {
    for (const name of ["incidents", "incident"]) {
      const cmd = securityCmd().commands.find((c) => c.name() === name)!;
      expect(getRequiredCapability(cmd)).toBe("security:read");
    }
  });
});

describe("reoclo security incidents", () => {
  test("lists open incidents as a table with servers, alerts and title", async () => {
    await run("security", "incidents");
    expect(calls.at(-1)!.pathname).toBe("/tenants/T1/security/incidents");
    expect(calls.at(-1)!.searchParams.get("state")).toBe("open");
    expect(stdout).toContain("ID");
    expect(stdout).toContain("SEVERITY");
    expect(stdout).toContain("INC-1");
    expect(stdout).toContain("web-01, S2");
    expect(stdout).toContain("Same SSH key used on 2 servers");
    expect(stdout).not.toContain("INC-2");
  });

  test("--all asks for every state and lists resolved incidents too", async () => {
    await run("security", "incidents", "--all");
    expect(calls.at(-1)!.searchParams.get("state")).toBe("all");
    expect(stdout).toContain("INC-1");
    expect(stdout).toContain("INC-2");
  });

  test("--limit is sent and capped at 100", async () => {
    await run("security", "incidents", "--limit", "7");
    expect(calls.at(-1)!.searchParams.get("limit")).toBe("7");
    const err = await failure("security", "incidents", "--limit", "101");
    expect(err.exitCode).toBe(4);
  });

  test("--json prints one incident per line with the API's fields", async () => {
    await runRaw("security", "incidents", "--all", "--json");
    const lines = stdout.trim().split("\n").map((l) => JSON.parse(l) as typeof INCIDENT);
    expect(lines.map((l) => l.id)).toEqual(["INC-1", "INC-2"]);
    expect(lines[0]!.servers[1]!.server_name).toBeNull();
  });

  test("says when more incidents exist than were listed", async () => {
    routes.unshift((u) =>
      u.pathname.endsWith("/tenants/T1/security/incidents")
        ? jsonResponse({ items: [INCIDENT], next_cursor: "c2" })
        : undefined,
    );
    await run("security", "incidents");
    expect(stderr).toContain("showing the first 1 incidents");
  });

  test("a plan without intrusion detection is a not found error that says so", async () => {
    routes.unshift((u) =>
      u.pathname.endsWith("/tenants/T1/security/incidents") ? jsonResponse({ detail: "Not Found" }, 404) : undefined,
    );
    const err = await failure("security", "incidents");
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toContain("intrusion detection is not available");
    expect(err.exitCode).toBe(EXIT.NOT_FOUND);
  });

  test("a user who cannot view servers gets the same hint on 403", async () => {
    routes.unshift((u) =>
      u.pathname.endsWith("/tenants/T1/security/incidents") ? jsonResponse({ detail: "forbidden" }, 403) : undefined,
    );
    const err = await failure("security", "incidents");
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toContain("you cannot view servers");
  });
});

describe("reoclo security incident <id>", () => {
  test("shows the incident with its servers, keys and member alerts", async () => {
    await run("security", "incident", "INC-1");
    expect(calls.at(-1)!.pathname).toBe("/tenants/T1/security/incidents/INC-1");
    expect(stdout).toContain("Same SSH key used on 2 servers");
    expect(stdout).toContain("web-01, S2");
    expect(stdout).toContain("key:SHA256:abc, address:203.0.113.7");
    expect(stdout).toContain("AL-1");
    expect(stdout).toContain("AL-2");
    expect(stdout).toContain("security.ssh_login");
  });

  test("--json prints the incident with its alerts as one object", async () => {
    await runRaw("security", "incident", "INC-1", "--json");
    const body = JSON.parse(stdout) as typeof DETAIL;
    expect(body.id).toBe("INC-1");
    expect(body.alerts.map((a) => a.id)).toEqual(["AL-1", "AL-2"]);
  });

  test("--timeline prints the entries in the order the API sent them", async () => {
    await run("security", "incident", "INC-1", "--timeline");
    expect(calls.at(-1)!.pathname).toBe("/tenants/T1/security/incidents/INC-1/timeline");
    const opened = stdout.indexOf("Incident opened");
    const login = stdout.indexOf("SSH login from 203.0.113.7");
    const fired = stdout.indexOf("Alert fired");
    expect(opened).toBeGreaterThan(-1);
    expect(login).toBeGreaterThan(opened);
    expect(fired).toBeGreaterThan(login);
    expect(stdout).toContain("WHEN");
  });

  test("--timeline --json prints one entry per line", async () => {
    await runRaw("security", "incident", "INC-1", "--timeline", "--json");
    const entries = stdout.trim().split("\n").map((l) => JSON.parse(l) as { kind: string });
    expect(entries.map((e) => e.kind)).toEqual(["incident", "event", "alert"]);
  });

  test("--report markdown prints the downloaded report to stdout", async () => {
    await run("security", "incident", "INC-1", "--report", "markdown");
    expect(calls.at(-1)!.pathname).toBe("/tenants/T1/security/incidents/INC-1/report");
    expect(calls.at(-1)!.searchParams.get("format")).toBe("markdown");
    expect(stdout).toBe(MARKDOWN);
  });

  test("--report json prints the JSON report", async () => {
    await run("security", "incident", "INC-1", "--report", "json");
    expect(calls.at(-1)!.searchParams.get("format")).toBe("json");
    expect(JSON.parse(stdout)).toEqual(REPORT_JSON);
  });

  test("--out writes the report to the file and prints nothing else to stdout", async () => {
    const file = join(tmp, "incident.md");
    await run("security", "incident", "INC-1", "--report", "markdown", "--out", file);
    expect(readFileSync(file, "utf8")).toBe(MARKDOWN);
    expect(stdout).toBe("");
    expect(stderr).toContain(`wrote ${file}`);
  });

  test("--output <file> reaches the same file, even though the root program owns --output", async () => {
    const file = join(tmp, "incident.json");
    await runRaw("security", "incident", "INC-1", "--report", "json", "--output", file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(REPORT_JSON);
    expect(stdout).toBe("");
  });

  test("--report and --timeline cannot be combined, and nothing is requested", async () => {
    const err = await failure("security", "incident", "INC-1", "--timeline", "--report", "markdown");
    expect(err.message).toContain("cannot be combined");
    expect(err.exitCode).toBe(4);
    expect(calls).toEqual([]);
  });

  test("an unknown report format is a usage error", async () => {
    const err = await failure("security", "incident", "INC-1", "--report", "pdf");
    expect(err.exitCode).toBe(4);
    expect(calls).toEqual([]);
  });

  test("--out without --report is a usage error and writes no file", async () => {
    const file = join(tmp, "never.md");
    const err = await failure("security", "incident", "INC-1", "--out", file);
    expect(err.message).toContain("--out needs --report");
    expect(err.exitCode).toBe(4);
    expect(existsSync(file)).toBe(false);
  });

  test("an unknown incident is a not found error naming the id", async () => {
    const err = await failure("security", "incident", "INC-404");
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toContain("INC-404");
    expect(err.exitCode).toBe(EXIT.NOT_FOUND);
  });

  test("a missing report is also reported as not found and writes no file", async () => {
    const file = join(tmp, "missing.md");
    const err = await failure("security", "incident", "INC-404", "--report", "markdown", "--out", file);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(existsSync(file)).toBe(false);
  });

  test("a user without the servers view permission gets the permission hint", async () => {
    routes.unshift((u) =>
      u.pathname.includes("/security/incidents/INC-1") ? jsonResponse({ detail: "forbidden" }, 403) : undefined,
    );
    const err = await failure("security", "incident", "INC-1", "--timeline");
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toContain("you cannot view servers");
  });

  test("an id with a slash cannot reach another route", async () => {
    await failure("security", "incident", "../alerts");
    expect(calls.at(-1)!.pathname).toBe("/tenants/T1/security/incidents/..%2Falerts");
  });
});
