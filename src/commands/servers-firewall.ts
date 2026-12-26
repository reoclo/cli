// src/commands/servers-firewall.ts
//
// `servers firewall show|allow|rm`: a server's firewalls at both layers. `show`
// reads the provider firewalls applied through the server's cloud link next to
// the machine's own ufw rules; `allow` and `rm` change the ufw rules through the
// runner. Provider firewalls change with `reoclo firewalls`.
import type { Command } from "commander";
import { bootstrap, requireTenantId } from "../client/bootstrap";
import { withCompletion } from "../client/command-meta";
import { ApiError } from "../client/errors";
import { EXIT } from "../client/exit-codes";
import { machineRuleBody, type MachineFirewall, type ServerCloudFirewalls } from "../client/firewalls";
import { exitError } from "../client/repo-deploy";
import { resolveServer } from "../client/resolve";
import { globalOutput, printList, printMutation, printObject, resolveFormat } from "../ui/output";
import { confirmOrExit } from "../ui/prompt";
import { badUsage, parseEnum } from "../util/parse-flag";
import { printFirewallText } from "./firewalls";

const tunnelsOnlyText = (server: string): string =>
  `'${server}' is tunnels-only, so network access owns its firewall. ` +
  `Run 'reoclo servers network set ${server} public' before changing ufw rules.`;

const CONFLICT_TEXT: Record<string, (server: string) => string> = {
  server_tunnels_only: tunnelsOnlyText,
  runner_required: () =>
    "the machine firewall is read and changed through the runner, and this server connects over SSH. Install the runner first.",
  firewall_helper_missing: () =>
    "this server's runner was installed without the firewall helper. Reinstall the runner on the server to add it.",
  ufw_missing: (server) => `ufw is not installed on this server. Install it, or run 'reoclo servers harden ${server}', which sets it up.`,
};

/** The actionable form of the machine firewall's coded 409s; undefined for any other error. */
export function explainFirewallConflict(error: unknown, server: string): ApiError | undefined {
  if (!(error instanceof ApiError) || error.status !== 409) return undefined;
  const text = CONFLICT_TEXT[error.message]?.(server);
  return text === undefined ? undefined : new ApiError(409, text, error.path);
}

interface ShowOpts { upstreamOnly?: boolean; machineOnly?: boolean }

// The API's reasons a server's provider firewalls cannot be read: no cloud link or no credential
// for it (400), an inactive credential (409), a provider Reoclo does not manage firewalls for (422).
const UNREADABLE_UPSTREAM: ReadonlySet<number> = new Set([400, 409, 422]);

function printMachineText(server: string, fw: MachineFirewall): void {
  const defaults = [
    fw.default_incoming ? `incoming ${fw.default_incoming}` : null,
    fw.default_outgoing ? `outgoing ${fw.default_outgoing}` : null,
  ].filter((d) => d !== null);
  process.stdout.write(`machine firewall (${fw.backend}): ${fw.active ? "active" : "inactive"}${defaults.length > 0 ? `, ${defaults.join(", ")}` : ""}\n`);
  if (!fw.writable) process.stdout.write(`read-only: ${tunnelsOnlyText(server)}\n`);
  if (fw.rules.length === 0) {
    process.stdout.write("no rules\n");
    return;
  }
  printList(
    fw.rules.map((r) => ({ ...r, comment: r.comment ?? "", managed_by: r.managed_by ?? "", removable: r.removable ? "yes" : "no" })),
    [
      { key: "rule", label: "RULE" },
      { key: "direction", label: "DIR" },
      { key: "comment", label: "COMMENT" },
      { key: "managed_by", label: "MANAGED BY" },
      { key: "removable", label: "REMOVABLE" },
    ],
    "text",
  );
}

export function registerServersFirewall(program: Command, serversGroup: Command): void {
  const firewall = serversGroup
    .command("firewall")
    .description("show a server's provider firewalls and its machine firewall (ufw), and change the ufw rules");

  const machinePath = async (server: string): Promise<{ ctx: Awaited<ReturnType<typeof bootstrap>>; base: string }> => {
    const ctx = await bootstrap();
    const tid = await requireTenantId(ctx);
    const sid = await resolveServer(ctx.client, tid, server);
    return { ctx, base: `/tenants/${tid}/servers/${sid}` };
  };

  withCompletion(
    firewall
      .command("show <server>")
      .description("show the provider firewalls applied to a server and the machine's ufw rules")
      .option("--upstream-only", "show only the provider firewalls")
      .option("--machine-only", "show only the machine firewall")
      .action(async (server: string, opts: ShowOpts) => {
        if (opts.upstreamOnly && opts.machineOnly) throw badUsage("pass --upstream-only or --machine-only, not both");
        const fmt = resolveFormat(globalOutput(program));
        const { ctx, base } = await machinePath(server);
        const notes: string[] = [];
        const readUpstream = async (): Promise<ServerCloudFirewalls | null> => {
          try {
            return await ctx.client.get<ServerCloudFirewalls>(`${base}/cloud/firewalls`);
          } catch (error: unknown) {
            if (!(error instanceof ApiError) || !UNREADABLE_UPSTREAM.has(error.status)) throw error;
            notes.push(`upstream firewalls: not shown. ${error.message}`);
            return null;
          }
        };
        const readMachine = async (): Promise<MachineFirewall | null> => {
          try {
            return await ctx.client.get<MachineFirewall>(`${base}/firewall`);
          } catch (error: unknown) {
            const conflict = explainFirewallConflict(error, server);
            if (conflict === undefined) throw error;
            notes.push(`machine firewall: ${conflict.message}`);
            return null;
          }
        };
        const [upstream, machine] = await Promise.all([
          opts.machineOnly ? null : readUpstream(),
          opts.upstreamOnly ? null : readMachine(),
        ]);

        if (fmt === "json" || fmt === "yaml") {
          for (const note of notes) process.stderr.write(`${note}\n`);
          printObject({ upstream, machine }, fmt);
          return;
        }
        if (upstream) {
          process.stdout.write(
            `upstream firewalls on ${upstream.provider} instance ${upstream.instance_id}: ${upstream.firewalls.length === 0 ? "none applied" : `${upstream.firewalls.length} applied`}\n`,
          );
          for (const fw of upstream.firewalls) {
            process.stdout.write("\n");
            printFirewallText(fw);
          }
        }
        if (machine) {
          if (upstream) process.stdout.write("\n");
          printMachineText(server, machine);
        }
        for (const note of notes) process.stdout.write(`${note}\n`);
      }),
    { args: [{ slot: 0, resource: "servers" }] },
  );

  withCompletion(
    firewall
      .command("allow <server> <port>")
      .description("open a port in the machine firewall (ufw port syntax, such as 22 or 8000:8100)")
      .option("--proto <proto>", "tcp or udp; required for a range or a list of ports")
      .option("--from <cidr>", "admit only this address or CIDR block (default: anywhere)")
      .option("--limit", "rate-limit new connections, as 'ufw limit' does, instead of a plain allow")
      .action(async (server: string, port: string, opts: { proto?: string; from?: string; limit?: boolean }) => {
        const proto = opts.proto === undefined ? undefined : parseEnum(opts.proto, ["tcp", "udp"] as const, "--proto");
        const body = machineRuleBody(port, { proto, from: opts.from, limit: opts.limit });
        const { ctx, base } = await machinePath(server);
        let res: MachineFirewall;
        try {
          res = await ctx.client.post<MachineFirewall>(`${base}/firewall/rules`, body);
        } catch (error: unknown) {
          throw explainFirewallConflict(error, server) ?? error;
        }
        const what = `${body.action} ${body.port}${body.protocol ? `/${body.protocol}` : ""}${body.source ? ` from ${body.source}` : ""}`;
        printMutation(program, res as unknown as Record<string, unknown>, `✓ added '${what}' on ${server}`);
      }),
    { args: [{ slot: 0, resource: "servers" }], flags: { "--proto": { enum: ["tcp", "udp"] } } },
  );

  withCompletion(
    firewall
      .command("rm <server> <rule>")
      .description("remove a machine firewall rule, written as 'servers firewall show' lists it")
      .option("--yes", "skip the confirmation prompt")
      .action(async (server: string, rule: string, opts: { yes?: boolean }) => {
        const { ctx, base } = await machinePath(server);
        let current: MachineFirewall;
        try {
          current = await ctx.client.get<MachineFirewall>(`${base}/firewall`);
        } catch (error: unknown) {
          throw explainFirewallConflict(error, server) ?? error;
        }
        const listed = current.rules.find((r) => r.rule === rule);
        if (listed === undefined) {
          const rules = current.rules.map((r) => r.rule);
          throw exitError(`no rule '${rule}' on ${server}${rules.length > 0 ? `. Its rules: ${rules.join("; ")}` : ""}`, EXIT.NOT_FOUND);
        }
        if (!current.writable) throw badUsage(tunnelsOnlyText(server));
        if (!listed.removable) {
          throw badUsage(
            listed.managed_by === "mesh"
              ? `'${rule}' belongs to Reoclo's mesh and changes only with the mesh`
              : `'${rule}' cannot be removed from the CLI`,
          );
        }
        await confirmOrExit(`Remove '${rule}' from the firewall on '${server}'? [y/N] `, opts.yes);
        let res: MachineFirewall;
        try {
          res = await ctx.client.del<MachineFirewall>(`${base}/firewall/rules?rule=${encodeURIComponent(rule)}`);
        } catch (error: unknown) {
          throw explainFirewallConflict(error, server) ?? error;
        }
        printMutation(program, res as unknown as Record<string, unknown>, `✓ removed '${rule}' from ${server}`);
      }),
    { args: [{ slot: 0, resource: "servers" }] },
  );
}
