// src/commands/firewalls.ts
//
// `firewalls`: the firewalls a cloud account keeps in front of its servers
// (Hetzner Cloud firewalls, AWS security groups). Each command names the cloud
// credential the firewall lives under, plus the region for AWS. `attach` and
// `detach` work from the server's side, through its cloud provider link.
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { bootstrap, requireTenantId } from "../client/bootstrap";
import { findCloudCredential } from "../client/cloud-credentials";
import { withCompletion } from "../client/command-meta";
import { ApiError } from "../client/errors";
import {
  addRules,
  parseRuleSpec,
  parseRulesFile,
  removeRules,
  RULE_SYNTAX,
  type CloudFirewall,
  type CloudFirewallRule,
  type ServerCloudFirewalls,
} from "../client/firewalls";
import type { HttpClient } from "../client/http";
import { resolveServer } from "../client/resolve";
import { globalOutput, printList, printMutation, printObject, resolveFormat } from "../ui/output";
import { confirmOrExit } from "../ui/prompt";
import { badUsage } from "../util/parse-flag";

const collect = (value: string, previous: string[]): string[] => [...previous, value];

const RULE_HELP = `
Rule SPEC: ${RULE_SYNTAX}
  Addresses default to 0.0.0.0/0,::/0 (anywhere). Only tcp and udp rules take a port.

Examples:
  $ reoclo firewalls create web --credential hetzner-main --rule in:tcp:22@203.0.113.0/24 --rule in:tcp:443
  $ reoclo firewalls rules rm sg-0abc --credential aws-prod --region eu-west-1 --rule in:tcp:22@0.0.0.0/0`;

interface CredentialOpts { credential: string; region?: string }
interface RuleOpts extends CredentialOpts { rule: string[]; rulesFile?: string }

/** Where one credential's firewalls live, and the region AWS needs on every call. */
interface FirewallScope { client: HttpClient; base: string; region: string | undefined }

async function firewallScope(opts: CredentialOpts): Promise<FirewallScope> {
  const ctx = await bootstrap();
  const tid = await requireTenantId(ctx);
  const credential = await findCloudCredential(ctx.client, tid, opts.credential, { ambiguous: "pass its id instead" });
  if (credential.provider === "aws" && opts.region === undefined) {
    throw badUsage(`--region is required: '${opts.credential}' is an AWS credential, and a security group lives in one region`);
  }
  return { client: ctx.client, base: `/tenants/${tid}/cloud-credentials/${credential.id}/firewalls`, region: opts.region };
}

function firewallPath(scope: FirewallScope, id?: string, tail = ""): string {
  const query = scope.region === undefined ? "" : `?region=${encodeURIComponent(scope.region)}`;
  return `${scope.base}${id === undefined ? "" : `/${encodeURIComponent(id)}`}${tail}${query}`;
}

function withCredential(cmd: Command): Command {
  return cmd
    .requiredOption("--credential <ref>", "cloud credential (label or id) the firewall belongs to")
    .option("--region <region>", "region of the security group (AWS only, where it is required)");
}

function givenRules(opts: RuleOpts): CloudFirewallRule[] {
  const fromFile = opts.rulesFile === undefined ? [] : parseRulesFile(readFileSync(opts.rulesFile, "utf8"), opts.rulesFile);
  return [...fromFile, ...opts.rule.map(parseRuleSpec)];
}

function requireSpecs(specs: string[]): CloudFirewallRule[] {
  if (specs.length === 0) throw badUsage("pass at least one --rule");
  return specs.map(parseRuleSpec);
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function ruleRows(rules: readonly CloudFirewallRule[]): Array<Record<string, unknown>> {
  return rules.map((r) => ({
    direction: r.direction,
    protocol: r.protocol,
    port: r.port ?? (r.protocol === "tcp" || r.protocol === "udp" ? "all" : ""),
    addresses: r.addresses.join(", "),
    description: r.description ?? "",
  }));
}

/** The text view of one firewall: details, then its rules as a table, the provider rules Reoclo
 *  leaves alone, and the instances it applies to. */
export function printFirewallText(fw: CloudFirewall): void {
  const summary: Record<string, unknown> = { id: fw.id, name: fw.name, provider: fw.provider };
  if (fw.region) summary["region"] = fw.region;
  if (fw.network_id) summary["vpc"] = fw.network_id;
  if (fw.description) summary["description"] = fw.description;
  const labels = Object.entries(fw.labels);
  if (labels.length > 0) summary["labels"] = labels.map(([k, v]) => `${k}=${v}`).join(", ");
  printObject(summary, "text");

  process.stdout.write("\nrules:\n");
  if (fw.rules.length > 0) {
    printList(
      ruleRows(fw.rules),
      [
        { key: "direction", label: "DIR" },
        { key: "protocol", label: "PROTO" },
        { key: "port", label: "PORT" },
        { key: "addresses", label: "ADDRESSES" },
        { key: "description", label: "DESCRIPTION" },
      ],
      "text",
    );
  }
  if (!fw.rules.some((r) => r.direction === "in")) process.stdout.write("No inbound rules: no inbound traffic is admitted.\n");
  if (!fw.rules.some((r) => r.direction === "out")) process.stdout.write("No outbound rules: all outbound traffic is allowed.\n");

  if (fw.other_rules.length > 0) {
    process.stdout.write("\nother rules (Reoclo shows these and never changes them):\n");
    for (const rule of fw.other_rules) process.stdout.write(`  ${rule}\n`);
  }
  process.stdout.write(`\napplied to: ${fw.instance_ids.length > 0 ? fw.instance_ids.join(", ") : "no instances"}\n`);
}

const attachedLine = (res: ServerCloudFirewalls): string =>
  `It now has ${plural(res.firewalls.length, "firewall")}${res.firewalls.length > 0 ? `: ${res.firewalls.map((f) => f.name).join(", ")}` : ""}.`;

export function registerFirewalls(program: Command): void {
  const g = program
    .command("firewalls")
    .description("manage provider firewalls: Hetzner Cloud firewalls and AWS security groups")
    .addHelpText("after", RULE_HELP);

  const rulesLine = (fw: CloudFirewall): string => `✓ ${fw.name} (${fw.id}) now has ${plural(fw.rules.length, "rule")}`;

  withCredential(g.command("ls").description("list the firewalls in a cloud account")).action(async (opts: CredentialOpts) => {
    const fmt = resolveFormat(globalOutput(program));
    const scope = await firewallScope(opts);
    const list = await scope.client.get<CloudFirewall[]>(firewallPath(scope));
    const rows =
      fmt === "text"
        ? list.map((f) => ({ id: f.id, name: f.name, region: f.region ?? "", rules: f.rules.length, instances: f.instance_ids.length }))
        : list;
    printList(
      rows as unknown as Array<Record<string, unknown>>,
      [
        { key: "id", label: "ID" },
        { key: "name", label: "NAME" },
        { key: "region", label: "REGION" },
        { key: "rules", label: "RULES" },
        { key: "instances", label: "INSTANCES" },
      ],
      fmt,
    );
  });

  withCredential(g.command("get <firewall-id>").description("show a firewall's rules and the instances it applies to")).action(
    async (id: string, opts: CredentialOpts) => {
      const fmt = resolveFormat(globalOutput(program));
      const scope = await firewallScope(opts);
      const fw = await scope.client.get<CloudFirewall>(firewallPath(scope, id));
      if (fmt === "text") printFirewallText(fw);
      else printObject(fw as unknown as Record<string, unknown>, fmt);
    },
  );

  withCredential(g.command("create <name>").description("create a firewall in a cloud account"))
    .option("--vpc <id>", "AWS VPC for the security group (the default VPC when omitted)")
    .option("--description <text>", "description")
    .option("--rule <spec>", "rule to start with (repeatable)", collect, [] as string[])
    .option("--rules-file <path>", "JSON array of rules, as 'firewalls get -o json' prints them")
    .addHelpText("after", RULE_HELP)
    .action(async (name: string, opts: RuleOpts & { vpc?: string; description?: string }) => {
      const rules = givenRules(opts);
      const scope = await firewallScope(opts);
      const body: Record<string, unknown> = { name, rules };
      if (opts.description !== undefined) body["description"] = opts.description;
      if (opts.vpc !== undefined) body["network_id"] = opts.vpc;
      if (opts.region !== undefined) body["region"] = opts.region;
      const fw = await scope.client.post<CloudFirewall>(scope.base, body);
      printMutation(program, fw as unknown as Record<string, unknown>, `✓ created firewall ${fw.name} (${fw.id}) with ${plural(fw.rules.length, "rule")}`);
    });

  const rules = g.command("rules").description("change a firewall's rules").addHelpText("after", RULE_HELP);

  withCredential(rules.command("set <firewall-id>").description("replace a firewall's whole rule set; rules left out are removed"))
    .option("--rule <spec>", "rule to keep or add (repeatable)", collect, [] as string[])
    .option("--rules-file <path>", "JSON array of rules, as 'firewalls get -o json' prints them")
    .option("--yes", "skip the confirmation prompt")
    .action(async (id: string, opts: RuleOpts & { yes?: boolean }) => {
      if (opts.rule.length === 0 && opts.rulesFile === undefined) throw badUsage("pass --rule or --rules-file");
      const wanted = givenRules(opts);
      await confirmOrExit(
        `Replace every rule on firewall ${id} with these ${plural(wanted.length, "rule")}? Rules not listed are removed. [y/N] `,
        opts.yes,
      );
      const scope = await firewallScope(opts);
      const fw = await scope.client.put<CloudFirewall>(firewallPath(scope, id, "/rules"), { rules: wanted });
      printMutation(program, fw as unknown as Record<string, unknown>, rulesLine(fw));
    });

  const editRules = async (id: string, opts: RuleOpts, edit: (current: CloudFirewallRule[], given: CloudFirewallRule[]) => CloudFirewallRule[]): Promise<void> => {
    const given = requireSpecs(opts.rule);
    const scope = await firewallScope(opts);
    const current = await scope.client.get<CloudFirewall>(firewallPath(scope, id));
    const fw = await scope.client.put<CloudFirewall>(firewallPath(scope, id, "/rules"), { rules: edit(current.rules, given) });
    printMutation(program, fw as unknown as Record<string, unknown>, rulesLine(fw));
  };

  withCredential(rules.command("add <firewall-id>").description("add rules, or add addresses to the rule for the same traffic"))
    .option("--rule <spec>", "rule to add (repeatable)", collect, [] as string[])
    .action((id: string, opts: RuleOpts) => editRules(id, opts, addRules));

  withCredential(rules.command("rm <firewall-id>").description("take addresses off the rule for the same traffic, dropping a rule left with none"))
    .option("--rule <spec>", "rule to remove (repeatable)", collect, [] as string[])
    .action((id: string, opts: RuleOpts) => editRules(id, opts, removeRules));

  withCredential(g.command("rm <firewall-id>").description("delete a firewall (detach it from every server first)"))
    .option("--yes", "skip the confirmation prompt")
    .action(async (id: string, opts: CredentialOpts & { yes?: boolean }) => {
      await confirmOrExit(`Delete firewall ${id}? [y/N] `, opts.yes);
      const scope = await firewallScope(opts);
      try {
        await scope.client.del<void>(firewallPath(scope, id));
      } catch (error: unknown) {
        if (error instanceof ApiError && error.status === 409) {
          throw new ApiError(409, error.message, error.path, `Detach it from each server first: reoclo firewalls detach ${id} <server>`);
        }
        throw error;
      }
      printMutation(program, { id, deleted: true }, `✓ deleted firewall ${id}`);
    });

  const serverFirewalls = async (server: string): Promise<{ client: HttpClient; path: string }> => {
    const ctx = await bootstrap();
    const tid = await requireTenantId(ctx);
    const sid = await resolveServer(ctx.client, tid, server);
    return { client: ctx.client, path: `/tenants/${tid}/servers/${sid}/cloud/firewalls` };
  };

  withCompletion(
    g
      .command("attach <firewall-id> <server>")
      .description("apply a firewall to a server through its cloud provider link")
      .action(async (id: string, server: string) => {
        const { client, path } = await serverFirewalls(server);
        const res = await client.post<ServerCloudFirewalls>(path, { firewall_id: id });
        printMutation(program, res as unknown as Record<string, unknown>, `✓ attached firewall ${id} to ${server}. ${attachedLine(res)}`);
      }),
    { args: [{ slot: 1, resource: "servers" }] },
  );

  withCompletion(
    g
      .command("detach <firewall-id> <server>")
      .description("stop applying a firewall to a server")
      .action(async (id: string, server: string) => {
        const { client, path } = await serverFirewalls(server);
        const res = await client.del<ServerCloudFirewalls>(`${path}/${encodeURIComponent(id)}`);
        printMutation(program, res as unknown as Record<string, unknown>, `✓ detached firewall ${id} from ${server}. ${attachedLine(res)}`);
      }),
    { args: [{ slot: 1, resource: "servers" }] },
  );
}
