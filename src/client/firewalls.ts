// src/client/firewalls.ts
//
// Firewalls at both layers: the provider's (Hetzner Cloud firewalls and AWS
// security groups, one rule shape for both) and the machine's own (ufw, through
// the runner). Wire types, the rule SPEC syntax the commands take, and the
// read, modify, write merges behind `firewalls rules add|rm`. Pure: the
// commands fetch and send.
import { isIP } from "node:net";
import { z } from "zod";
import { EXIT } from "./exit-codes";
import { exitError } from "./repo-deploy";
import { badUsage } from "../util/parse-flag";

export const DIRECTIONS = ["in", "out"] as const;
export const PROTOCOLS = ["tcp", "udp", "icmp", "any"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type Protocol = (typeof PROTOCOLS)[number];

export const ANYWHERE: readonly string[] = ["0.0.0.0/0", "::/0"];
export const RULE_SYNTAX = "<in|out>:<tcp|udp|icmp|any>[:<port>][@<cidr>[,<cidr>...]]";

export interface CloudFirewallRule {
  direction: Direction;
  protocol: Protocol;
  /** `22` or `8000-8100` for tcp and udp; null means every port. */
  port: string | null;
  /** Sources of an inbound rule, destinations of an outbound one. */
  addresses: string[];
  description: string | null;
}

export interface CloudFirewall {
  id: string;
  name: string;
  provider: string;
  region: string | null;
  network_id: string | null;
  description: string | null;
  rules: CloudFirewallRule[];
  /** Provider rules Reoclo cannot express; shown, never changed. */
  other_rules: string[];
  instance_ids: string[];
  labels: Record<string, string>;
}

export interface ServerCloudFirewalls {
  provider: string;
  instance_id: string;
  region: string | null;
  firewalls: CloudFirewall[];
}

export interface MachineFirewallRule {
  /** The ufw arguments, such as `allow 22/tcp`; what `servers firewall rm` takes. */
  rule: string;
  action: "allow" | "limit" | "deny" | "reject";
  direction: Direction;
  comment: string | null;
  managed_by: "mesh" | null;
  removable: boolean;
}

export interface MachineFirewall {
  server_id: string;
  backend: "ufw";
  active: boolean;
  default_incoming: string | null;
  default_outgoing: string | null;
  rules: MachineFirewallRule[];
  network_access_mode: "public" | "tunnels_only";
  writable: boolean;
  read_at: string;
}

export interface MachineRuleCreate {
  action: "allow" | "limit";
  port: string;
  protocol?: "tcp" | "udp";
  source?: string;
}

type Fail = (reason: string) => never;

const PORT_RANGE = /^(\d{1,5})(?:-(\d{1,5}))?$/;

/** The port as the API stores it: null when it covers every port, one number for a one-port range. */
function normalizePort(raw: string, fail: Fail): string | null {
  const match = PORT_RANGE.exec(raw);
  const first = Number(match?.[1]);
  const last = Number(match?.[2] ?? match?.[1]);
  if (match === null || first < 1 || first > last || last > 65535) {
    fail(`'${raw}' is not a port from 1 to 65535 or a range such as 8000-8100`);
  }
  if (first === 1 && last === 65535) return null;
  return first === last ? String(first) : `${first}-${last}`;
}

interface Block {
  text: string;
  version: 4 | 6;
  network: bigint;
  prefix: number;
}

const ipv4Value = (address: string): bigint =>
  address.split(".").reduce((n, octet) => (n << 8n) | BigInt(Number(octet)), 0n);

function ipv6Value(address: string): bigint {
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4Value(tail);
    text = `${text.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head = "", rest] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = rest === undefined || rest === "" ? [] : rest.split(":");
  const fill = rest === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].reduce((n, hextet) => (n << 16n) | BigInt(parseInt(hextet, 16)), 0n);
}

const formatIpv4 = (n: bigint): string => [24n, 16n, 8n, 0n].map((shift) => String((n >> shift) & 255n)).join(".");

/** RFC 5952, as the API writes it: lowercase, no leading zeros, the first longest run of two or
 *  more zero groups as `::`. */
function formatIpv6(n: bigint): string {
  const hextets = Array.from({ length: 8 }, (_, i) => ((n >> BigInt((7 - i) * 16)) & 0xffffn).toString(16));
  let best = -1;
  let bestLength = 1;
  for (let i = 0; i < 8; ) {
    let j = i;
    while (j < 8 && hextets[j] === "0") j++;
    if (j - i > bestLength) [best, bestLength] = [i, j - i];
    i = j === i ? i + 1 : j;
  }
  if (best === -1) return hextets.join(":");
  return `${hextets.slice(0, best).join(":")}::${hextets.slice(best + bestLength).join(":")}`;
}

/** An address or CIDR block as the API stores it: host bits cleared, a bare address as its
 *  one-address block, IPv6 written in its canonical form. */
function toBlock(raw: string, fail: Fail): Block {
  const [address = "", prefix, extra] = raw.trim().split("/");
  const family = address.includes("%") ? 0 : isIP(address);
  const max = family === 4 ? 32 : 128;
  const bits = prefix === undefined ? max : Number(prefix);
  if (family === 0 || extra !== undefined || (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) || bits > max) {
    fail(`'${raw}' is not an IP address or a CIDR block such as 10.0.0.0/8`);
  }
  const version = family === 4 ? 4 : 6;
  const value = version === 4 ? ipv4Value(address) : ipv6Value(address);
  const hostBits = BigInt(max - bits);
  const network = (value >> hostBits) << hostBits;
  const text = `${version === 4 ? formatIpv4(network) : formatIpv6(network)}/${bits}`;
  return { text, version, network, prefix: bits };
}

const normalizeCidr = (raw: string, fail: Fail): string => toBlock(raw, fail).text;

/** Each block once, IPv4 first, then by address and prefix: the order the API returns. */
function canonicalAddresses(addresses: readonly string[], fail: Fail): string[] {
  const blocks = new Map(addresses.map((a) => toBlock(a, fail)).map((b) => [b.text, b]));
  return [...blocks.values()]
    .sort(
      (a, b) =>
        a.version - b.version ||
        (a.network < b.network ? -1 : a.network > b.network ? 1 : 0) ||
        a.prefix - b.prefix,
    )
    .map((b) => b.text);
}

const rejectStoredAddress: Fail = (reason) => {
  throw new Error(`the API returned an address the CLI cannot read: ${reason}`);
};

/** Check an address or CIDR flag value, such as `--from`. */
export function checkAddress(raw: string, flag: string): string {
  return normalizeCidr(raw, (reason) => {
    throw badUsage(`invalid ${flag}: ${reason}`);
  });
}

interface RuleFields {
  direction: Direction;
  protocol: Protocol;
  port?: string | null | undefined;
  addresses: readonly string[];
  description?: string | null | undefined;
}

function buildRule(fields: RuleFields, fail: Fail): CloudFirewallRule {
  const takesPort = fields.protocol === "tcp" || fields.protocol === "udp";
  if (!takesPort && fields.port != null) fail("only tcp and udp rules take a port");
  if (fields.addresses.length === 0) fail("a rule needs at least one address");
  const addresses = canonicalAddresses(fields.addresses, fail);
  return {
    direction: fields.direction,
    protocol: fields.protocol,
    port: fields.port == null ? null : normalizePort(fields.port, fail),
    addresses,
    description: fields.description ?? null,
  };
}

function isOneOf<T extends string>(allowed: readonly T[], value: string | undefined): value is T {
  return allowed.some((a) => a === value);
}

/** Parse one `--rule` SPEC, such as `in:tcp:22` or `out:any@10.0.0.0/8`. Addresses default to anywhere. */
export function parseRuleSpec(spec: string): CloudFirewallRule {
  const fail: Fail = (reason) => {
    throw badUsage(`invalid rule '${spec}': ${reason} (syntax: ${RULE_SYNTAX})`);
  };
  const [head = "", addressList, ...extraAt] = spec.trim().split("@");
  const [direction, protocol, port, ...extraColon] = head.split(":");
  if (extraAt.length > 0 || extraColon.length > 0) fail("too many parts");
  if (!isOneOf(DIRECTIONS, direction)) fail("the direction is in or out");
  if (!isOneOf(PROTOCOLS, protocol)) fail("the protocol is tcp, udp, icmp or any");
  if (port === "") fail("the port is empty");
  return buildRule(
    { direction, protocol, port, addresses: addressList === undefined ? ANYWHERE : addressList.split(",") },
    fail,
  );
}

const RulesFileSchema = z.array(
  z.strictObject({
    direction: z.enum(DIRECTIONS),
    protocol: z.enum(PROTOCOLS),
    port: z.string().nullish(),
    addresses: z.array(z.string()),
    description: z.string().nullish(),
  }),
);

/** Parse a `--rules-file`: a JSON array of rule objects, the shape `firewalls get -o json` prints. */
export function parseRulesFile(text: string, path: string): CloudFirewallRule[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) throw badUsage(`${path} is not valid JSON: ${error.message}`);
    throw error;
  }
  const parsed = RulesFileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
    throw badUsage(`${path} is not a list of rules${where}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data.map((fields, i) =>
    buildRule(fields, (reason) => {
      throw badUsage(`${path}, rule ${i + 1}: ${reason}`);
    }),
  );
}

const sameTraffic = (a: CloudFirewallRule, b: CloudFirewallRule): boolean =>
  a.direction === b.direction && a.protocol === b.protocol && a.port === b.port;

/** `inbound tcp 22`, `outbound any`: the traffic a rule covers. */
export function describeTraffic(rule: CloudFirewallRule): string {
  return `${rule.direction === "in" ? "inbound" : "outbound"} ${rule.protocol}${rule.port === null ? "" : ` ${rule.port}`}`;
}

/** `rules add`: each rule's addresses join the first rule for the same traffic, or the rule is appended. */
export function addRules(current: readonly CloudFirewallRule[], added: readonly CloudFirewallRule[]): CloudFirewallRule[] {
  return added.reduce<CloudFirewallRule[]>((rules, rule) => {
    const at = rules.findIndex((r) => sameTraffic(r, rule));
    if (at === -1) return [...rules, rule];
    return rules.map((r, i) =>
      i === at ? { ...r, addresses: canonicalAddresses([...r.addresses, ...rule.addresses], rejectStoredAddress) } : r,
    );
  }, [...current]);
}

/** `rules rm`: take the given addresses off every rule for the same traffic and drop a rule left with
 *  none. An address no such rule admits is an error, so a typo never reads as done. */
export function removeRules(current: readonly CloudFirewallRule[], removed: readonly CloudFirewallRule[]): CloudFirewallRule[] {
  const stored = current.map((r) => ({ ...r, addresses: canonicalAddresses(r.addresses, rejectStoredAddress) }));
  return removed.reduce<CloudFirewallRule[]>((rules, rule) => {
    const matching = rules.filter((r) => sameTraffic(r, rule));
    const missing = rule.addresses.filter((a) => !matching.some((r) => r.addresses.includes(a)));
    if (missing.length > 0) {
      const admitted = [...new Set(matching.flatMap((r) => r.addresses))];
      throw exitError(
        `no ${describeTraffic(rule)} rule admits ${missing.join(", ")}` +
          (admitted.length > 0 ? `. That traffic is admitted from ${admitted.join(", ")}` : ""),
        EXIT.NOT_FOUND,
      );
    }
    return rules.flatMap((r) => {
      if (!sameTraffic(r, rule)) return [r];
      const left = r.addresses.filter((a) => !rule.addresses.includes(a));
      return left.length === 0 ? [] : [{ ...r, addresses: left }];
    });
  }, stored);
}

const UFW_PORTS = /^\d{1,5}([:-]\d{1,5})?(,\d{1,5}([:-]\d{1,5})?)*$/;

/** The body of `servers firewall allow`. ufw needs the protocol for a range or a list of ports. */
export function machineRuleBody(
  port: string,
  opts: { proto?: "tcp" | "udp" | undefined; from?: string | undefined; limit?: boolean | undefined },
): MachineRuleCreate {
  if (!UFW_PORTS.test(port)) {
    throw badUsage(`invalid port '${port}': use a port such as 22 or a range such as 8000:8100, separated by commas for several`);
  }
  if (/[:,-]/.test(port) && opts.proto === undefined) {
    throw badUsage("a range or a list of ports needs --proto tcp or --proto udp");
  }
  if (opts.from !== undefined) checkAddress(opts.from, "--from");
  return {
    action: opts.limit ? "limit" : "allow",
    port,
    ...(opts.proto === undefined ? {} : { protocol: opts.proto }),
    ...(opts.from === undefined ? {} : { source: opts.from.trim() }),
  };
}
