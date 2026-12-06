import type { Command } from "commander";
import { resolveOrgOverride } from "../config/org-resolve";
import { readProjectConfig } from "../config/project-config";
import { resolveProfileName } from "../config/profile-resolve";
import { loadConfig } from "../config/store";
import { connectToDaemon, DaemonError } from "../tunnels/control-client";
import {
  globalOutput,
  printList,
  printObject,
  resolveFormat,
  type OutputFormat,
} from "../ui/output";
import type { VpnStatus } from "../vpn/status";
import { VpnError } from "../vpn/status";
import { UsageError } from "./tunnel-saved";

export function printVpn(status: VpnStatus, format: OutputFormat): void {
  if (format !== "text") return printObject({ ...status }, format);
  process.stdout.write(`VPN: ${status.state}${status.org ? ` (${status.org})` : ""}\n`);
  if (status.error) process.stdout.write(`${status.error}\n`);
  if (status.device) process.stdout.write(`${status.device.name}: ${status.device.address}\n`);
  if (!status.helper.installed || !status.helper.mesh)
    process.stdout.write("Run reoclo hosts setup to enable VPN support.\n");
  if (status.servers.length) {
    printList(
      status.servers.map((s) => ({
        name: s.name,
        address: s.address,
        path: s.relayed ? "relay" : "direct",
        health: s.health,
        last_handshake: s.last_handshake_at ?? "never",
      })),
      ["name", "address", "path", "health", "last_handshake"],
      "text",
    );
  }
}

export function registerVpn(program: Command): void {
  const vpn = program
    .command("vpn")
    .description("connect this device to its organization's WireGuard mesh");
  const perform = async (
    action: "up" | "down" | "status",
    options: { name?: string; forget?: boolean },
  ): Promise<void> => {
    const format = resolveFormat(globalOutput(program));
    try {
      if (process.platform !== "darwin" && process.platform !== "linux")
        throw new VpnError("unsupported_platform", "VPN is supported on macOS and Linux only");
      const flags = program.opts<{ org?: string; profile?: string }>();
      const config = await loadConfig();
      const project = readProjectConfig();
      const profile = resolveProfileName({
        flagProfile: flags.profile,
        envProfile: process.env.REOCLO_PROFILE,
        projectProfile: project?.profile,
        activeProfile: config.active_profile,
      });
      const org =
        resolveOrgOverride({
          flagOrg: flags.org,
          envOrg: process.env.REOCLO_ORG,
          projectOrg: project?.org,
        }) ?? config.profiles[profile]?.tenant_slug;
      if (action === "up" && !org)
        throw new UsageError("select an organization with --org, or sign in with reoclo login");
      const client = await connectToDaemon({ identity: { profile } });
      let status: VpnStatus;
      switch (action) {
        case "up":
          if (!org) throw new UsageError("select an organization with --org");
          status = await client.vpnUp({ org, ...(options.name ? { name: options.name } : {}) });
          break;
        case "down":
          if (flags.org) {
            const current = await client.vpnStatus();
            if (current.org && current.org !== flags.org)
              throw new UsageError(
                `the active VPN belongs to ${current.org}; select that organization to disconnect it`,
              );
          }
          status = await client.vpnDown(options.forget ?? false);
          break;
        case "status":
          status = await client.vpnStatus();
          break;
      }
      printVpn(status, format);
      if (status.state === "error") process.exitCode = 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : "VPN command failed";
      const code = err instanceof DaemonError || err instanceof VpnError ? err.code : "invalid";
      process.stderr.write(
        format === "json"
          ? JSON.stringify({ error: { code, message } }) + "\n"
          : `vpn: ${message}\n`,
      );
      process.exitCode = err instanceof UsageError ? 2 : 1;
    }
  };
  vpn
    .command("up")
    .description("enrol this machine and connect the VPN")
    .option("--name <device>", "device name, defaults to the host name")
    .action((options: { name?: string }) => perform("up", options));
  vpn
    .command("down")
    .description("disconnect the VPN, retaining its enrolment")
    .option("--forget", "revoke the device and remove its local key")
    .action((options: { forget?: boolean }) => perform("down", options));
  vpn
    .command("status")
    .description("show VPN state and server link health")
    .action(() => perform("status", {}));
}
