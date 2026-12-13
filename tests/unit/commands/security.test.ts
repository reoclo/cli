import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { EVENT_KINDS, EVENT_OUTCOMES, registerSecurity, sinceToIso } from "../../../src/commands/security";
import { getCompletionSpec, getRequiredCapability } from "../../../src/client/command-meta";

function securityCmd(): Command {
  const p = new Command();
  registerSecurity(p);
  return p.commands.find((c) => c.name() === "security")!;
}

function sub(name: string): Command {
  return securityCmd().commands.find((c) => c.name() === name)!;
}

describe("reoclo security", () => {
  test("registers overview, alerts, events, findings, incidents and incident", () => {
    const names = securityCmd().commands.map((c) => c.name()).sort();
    expect(names).toEqual(["alerts", "events", "findings", "incident", "incidents", "overview"]);
  });

  test("every command needs security:read", () => {
    for (const name of ["overview", "alerts", "events", "findings", "incidents", "incident"]) {
      expect(getRequiredCapability(sub(name))).toBe("security:read");
    }
  });

  test("events filter by server, kind, outcome, since and limit", () => {
    const flags = sub("events").options.map((o) => o.long);
    for (const flag of ["--server", "--kind", "--outcome", "--since", "--limit"]) {
      expect(flags).toContain(flag);
    }
  });

  test("events complete kinds, outcomes and servers", () => {
    const spec = getCompletionSpec(sub("events"));
    expect(spec?.flags?.["--kind"]).toEqual({ enum: EVENT_KINDS });
    expect(spec?.flags?.["--outcome"]).toEqual({ enum: EVENT_OUTCOMES });
    expect(spec?.flags?.["--server"]).toBe("servers");
  });

  test("findings complete severities", () => {
    expect(getCompletionSpec(sub("findings"))?.flags?.["--severity"]).toEqual({
      enum: ["high", "medium", "low"],
    });
  });
});

describe("sinceToIso", () => {
  const now = new Date("2026-12-11T12:00:00.000Z");

  test("turns a duration into a time that far back", () => {
    expect(sinceToIso("30m", now)).toBe("2026-12-11T11:30:00.000Z");
    expect(sinceToIso("24h", now)).toBe("2026-12-10T12:00:00.000Z");
    expect(sinceToIso("7d", now)).toBe("2026-12-04T12:00:00.000Z");
  });

  test("passes an ISO time through", () => {
    expect(sinceToIso("2026-12-07T08:15:00Z", now)).toBe("2026-12-07T08:15:00.000Z");
  });

  test("rejects anything else with the usage exit code", () => {
    let caught: unknown;
    try {
      sinceToIso("yesterday", now);
    } catch (e) {
      caught = e;
    }
    expect((caught as { exitCode?: number }).exitCode).toBe(4);
  });
});
