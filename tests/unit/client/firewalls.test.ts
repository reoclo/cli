import { describe, expect, test } from "bun:test";
import {
  addRules,
  machineRuleBody,
  parseRuleSpec,
  parseRulesFile,
  removeRules,
  type CloudFirewallRule,
} from "../../../src/client/firewalls";
import { explainFirewallConflict } from "../../../src/commands/servers-firewall";
import { ApiError } from "../../../src/client/errors";

const exitCodeOf = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (e: unknown) {
    return (e as { exitCode?: number }).exitCode;
  }
  return undefined;
};

const rule = (over: Partial<CloudFirewallRule>): CloudFirewallRule => ({
  direction: "in",
  protocol: "tcp",
  port: "22",
  addresses: ["0.0.0.0/0", "::/0"],
  description: null,
  ...over,
});

describe("parseRuleSpec", () => {
  test.each([
    ["in:tcp:22", rule({})],
    ["in:tcp:8000-8100@10.0.0.0/8", rule({ port: "8000-8100", addresses: ["10.0.0.0/8"] })],
    ["in:icmp", rule({ protocol: "icmp", port: null })],
    ["out:any@0.0.0.0/0,::/0", rule({ direction: "out", protocol: "any", port: null })],
    ["in:udp:1-65535@203.0.113.9", rule({ protocol: "udp", port: null, addresses: ["203.0.113.9/32"] })],
    ["in:tcp:443-443@2001:db8::/32,2001:db8::/32", rule({ port: "443", addresses: ["2001:db8::/32"] })],
    ["in:tcp:22@::/0,10.0.0.1/8,192.0.2.7", rule({ addresses: ["10.0.0.0/8", "192.0.2.7/32", "::/0"] })],
    ["in:tcp:22@2001:DB8:0:0:0:0:0:1", rule({ addresses: ["2001:db8::1/128"] })],
    ["in:tcp:22@2001:db8:0:1:0:0:0:1,2001:db8:1::abcd/64", rule({ addresses: ["2001:db8:0:1::1/128", "2001:db8:1::/64"] })],
  ])("%s", (spec, expected) => {
    expect(parseRuleSpec(spec)).toEqual(expected);
  });

  test.each([
    "inbound:tcp:22",
    "in:http:80",
    "in:icmp:8",
    "in:any:22",
    "in:tcp:",
    "in:tcp:0",
    "in:tcp:70000",
    "in:tcp:100-90",
    "in:tcp:22:23",
    "in:tcp:22@",
    "in:tcp:22@10.0.0.0/33",
    "in:tcp:22@10.0.0.300",
    "in:tcp:22@example.com",
    "in:tcp:22@10.0.0.0/8@x",
  ])("rejects %s with exit 2", (spec) => {
    expect(exitCodeOf(() => parseRuleSpec(spec))).toBe(2);
  });

  test("the error names the rule and the syntax", () => {
    expect(() => parseRuleSpec("in:icmp:8")).toThrow(/invalid rule 'in:icmp:8': only tcp and udp rules take a port \(syntax: <in\|out>/);
  });
});

describe("parseRulesFile", () => {
  test("reads rule objects, normalizes them, and keeps descriptions", () => {
    const text = JSON.stringify([
      { direction: "in", protocol: "tcp", port: "22", addresses: ["10.0.0.1"], description: "ssh" },
      { direction: "out", protocol: "any", addresses: ["0.0.0.0/0"] },
    ]);
    expect(parseRulesFile(text, "rules.json")).toEqual([
      rule({ addresses: ["10.0.0.1/32"], description: "ssh" }),
      rule({ direction: "out", protocol: "any", port: null, addresses: ["0.0.0.0/0"] }),
    ]);
  });

  test.each([
    ["not json", "{"],
    ["not a list", JSON.stringify({ rules: [] })],
    ["an unknown field", JSON.stringify([{ ...rule({}), action: "allow" }])],
    ["no addresses", JSON.stringify([rule({ addresses: [] })])],
    ["a port on icmp", JSON.stringify([rule({ protocol: "icmp" })])],
  ])("rejects %s with exit 2 and the file name", (_label, text) => {
    expect(exitCodeOf(() => parseRulesFile(text, "rules.json"))).toBe(2);
    expect(() => parseRulesFile(text, "rules.json")).toThrow(/rules\.json/);
  });
});

describe("addRules", () => {
  test("joins addresses to the rule for the same traffic and appends new traffic", () => {
    const current = [rule({ addresses: ["10.0.0.0/8"], description: "office" }), rule({ port: "443" })];
    const added = [rule({ addresses: ["10.0.0.0/8", "192.168.0.0/16"] }), rule({ protocol: "udp", port: "51820" })];
    expect(addRules(current, added)).toEqual([
      rule({ addresses: ["10.0.0.0/8", "192.168.0.0/16"], description: "office" }),
      rule({ port: "443" }),
      rule({ protocol: "udp", port: "51820" }),
    ]);
  });

  test("keeps the merged addresses in the API's order, IPv4 first", () => {
    const current = [rule({ addresses: ["::/0"] })];
    expect(addRules(current, [parseRuleSpec("in:tcp:22@10.0.0.0/8")])).toEqual([rule({ addresses: ["10.0.0.0/8", "::/0"] })]);
  });

  test("leaves the input untouched", () => {
    const current = [rule({ addresses: ["10.0.0.0/8"] })];
    addRules(current, [rule({})]);
    expect(current).toEqual([rule({ addresses: ["10.0.0.0/8"] })]);
  });
});

describe("removeRules", () => {
  const ssh = rule({ addresses: ["0.0.0.0/0", "10.0.0.0/8", "::/0"] });
  const https = rule({ port: "443" });
  const outbound = rule({ direction: "out", protocol: "any", port: null, addresses: ["10.0.0.0/8"] });
  const current = [ssh, https, outbound];

  test("takes the given addresses off and keeps the rest of the rule", () => {
    expect(removeRules(current, [rule({})])).toEqual([rule({ addresses: ["10.0.0.0/8"] }), https, outbound]);
  });

  test("matches a block however it was typed", () => {
    const stored = [rule({ addresses: ["10.0.0.0/8", "2001:db8::/32"] })];
    expect(removeRules(stored, [parseRuleSpec("in:tcp:22@10.0.0.1/8,2001:0DB8:0:0::/32")])).toEqual([]);
  });

  test("drops a rule left with no addresses", () => {
    expect(removeRules(current, [https, outbound])).toEqual([ssh]);
  });

  test("an address no rule for that traffic admits exits 5 and names what is admitted", () => {
    const remove = (): unknown => removeRules(current, [rule({ addresses: ["192.168.0.0/16"] })]);
    expect(exitCodeOf(remove)).toBe(5);
    expect(remove).toThrow("no inbound tcp 22 rule admits 192.168.0.0/16. That traffic is admitted from 0.0.0.0/0, 10.0.0.0/8, ::/0");
    expect(() => removeRules(current, [rule({ protocol: "udp" })])).toThrow("no inbound udp 22 rule admits 0.0.0.0/0, ::/0");
  });
});

describe("machineRuleBody", () => {
  test("sends only what was given, and limit as the action", () => {
    expect(machineRuleBody("22", {})).toEqual({ action: "allow", port: "22" });
    expect(machineRuleBody("8000:8100", { proto: "udp", from: " 10.0.0.0/8 ", limit: true })).toEqual({
      action: "limit",
      port: "8000:8100",
      protocol: "udp",
      source: "10.0.0.0/8",
    });
  });

  test.each([
    ["a range without --proto", "8000:8100", {}],
    ["a list without --proto", "80,443", {}],
    ["a dash range without --proto", "8000-8100", {}],
    ["a port that is not ufw syntax", "ssh", { proto: "tcp" as const }],
    ["a bad --from", "22", { from: "anywhere" }],
  ])("rejects %s with exit 2", (_label, port, opts) => {
    expect(exitCodeOf(() => machineRuleBody(port, opts))).toBe(2);
  });
});

describe("explainFirewallConflict", () => {
  test.each(["server_tunnels_only", "runner_required", "firewall_helper_missing", "ufw_missing"])("explains %s", (code) => {
    const explained = explainFirewallConflict(new ApiError(409, code, "/p"), "web-1");
    expect(explained?.status).toBe(409);
    expect(explained?.message).not.toBe(code);
  });

  test("leaves other errors alone", () => {
    expect(explainFirewallConflict(new ApiError(409, "firewall is still attached", "/p"), "web-1")).toBeUndefined();
    expect(explainFirewallConflict(new ApiError(400, "runner_required", "/p"), "web-1")).toBeUndefined();
  });
});
