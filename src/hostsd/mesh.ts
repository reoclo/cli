import { realRunner, type CommandRunner } from "../tunnels/command-runner";
import { MeshError, parseUapi, renderUapi, type MeshStatus, type MeshUp } from "./mesh-protocol";
import { launchWireGuard, type WireGuardProcess } from "./wireguard";

export interface MeshInterfaceOptions {
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  launch?: () => Promise<WireGuardProcess>;
  binary?: string;
}

/** Owns the device interface and only the host routes it successfully added. */
export class MeshInterface {
  private process?: WireGuardProcess;
  private address?: string;
  private readonly routes = new Set<string>();
  private readonly platform: NodeJS.Platform;
  private readonly run: CommandRunner;
  constructor(private readonly opts: MeshInterfaceOptions) {
    this.platform = opts.platform ?? process.platform;
    this.run = opts.run ?? realRunner;
  }
  private async command(cmd: string, args: string[]): Promise<void> {
    const result = await this.run(cmd, args);
    if (result.code !== 0)
      throw new MeshError(`${cmd} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  private route(action: "add" | "delete", route: string, name: string): Promise<void> {
    return this.platform === "darwin"
      ? this.command("route", ["-n", action, "-host", route.slice(0, -3), "-interface", name])
      : this.command("ip", ["route", action === "delete" ? "del" : "add", route, "dev", name]);
  }
  async up(config: MeshUp): Promise<MeshStatus> {
    if (this.platform !== "linux" && this.platform !== "darwin")
      throw new MeshError("VPN is supported on macOS and Linux only");
    if (this.process && (!this.process.alive() || this.address !== config.address))
      await this.down();
    try {
      if (!this.process) {
        this.process = await (this.opts.launch?.() ??
          launchWireGuard(this.opts.binary ?? "", this.platform));
        const name = this.process.name;
        if (this.platform === "darwin") {
          await this.command("ifconfig", [
            name,
            "inet",
            config.address,
            config.address,
            "netmask",
            "255.255.255.255",
            "mtu",
            "1420",
            "up",
          ]);
        } else {
          await this.command("ip", ["address", "replace", `${config.address}/32`, "dev", name]);
          await this.command("ip", ["link", "set", "dev", name, "mtu", "1420", "up"]);
        }
        this.address = config.address;
      }
      parseUapi(await this.process.exchange(renderUapi(config)));
      const wanted = new Set(config.peers.flatMap((p) => p.allowed_ips));
      for (const route of this.routes) {
        if (!wanted.has(route)) {
          await this.route("delete", route, this.process.name);
          this.routes.delete(route);
        }
      }
      for (const route of wanted) {
        if (!this.routes.has(route)) {
          await this.route("add", route, this.process.name);
          this.routes.add(route);
        }
      }
      return await this.status();
    } catch (err) {
      await this.down();
      throw err;
    }
  }
  async status(): Promise<MeshStatus> {
    if (!this.process) return { running: false, peers: [] };
    if (!this.process.alive()) throw new MeshError("wireguard-go stopped");
    return {
      running: true,
      interface: this.process.name,
      ...parseUapi(await this.process.exchange("get=1\n\n")),
    };
  }
  async down(): Promise<MeshStatus> {
    const child = this.process;
    if (!child) return { running: false, peers: [] };
    const errors: unknown[] = [];
    for (const route of this.routes) {
      try {
        await this.route("delete", route, child.name);
      } catch (err) {
        if (child.alive()) errors.push(err);
      }
    }
    // Closing the TUN removes its remaining routes even if a delete command failed.
    await child.stop();
    this.process = undefined;
    this.address = undefined;
    this.routes.clear();
    if (errors.length)
      throw new MeshError("could not remove a VPN route; the WireGuard interface was stopped");
    return { running: false, peers: [] };
  }
}
