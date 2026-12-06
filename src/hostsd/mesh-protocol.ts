import { isIPv4 } from "node:net";
import { z } from "zod";

export const WireGuardKey = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/)
  .refine(
    (s) =>
      Buffer.from(s, "base64").length === 32 && Buffer.from(s, "base64").toString("base64") === s,
    "expected a canonical 32-byte base64 key",
  );

function overlay(ip: string, device = false): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b !== undefined && (device ? b >= 80 && b < 96 : b >= 64 && b < 128);
}

export const DeviceAddress = z
  .string()
  .refine((s) => overlay(s, true), "expected a device address in 100.80.0.0/12");
export const OverlayRoute = z
  .string()
  .refine((s) => s.endsWith("/32") && overlay(s.slice(0, -3)), "expected a /32 in 100.64.0.0/10");
export const MeshEndpoint = z.string().refine((s) => {
  const [ip, port, extra] = s.split(":");
  return (
    extra === undefined &&
    ip !== undefined &&
    port !== undefined &&
    isIPv4(ip) &&
    /^[1-9]\d{0,4}$/.test(port) &&
    Number(port) <= 65535
  );
}, "expected an IPv4 address and port");
export const MeshPeerSchema = z
  .object({
    public_key: WireGuardKey,
    endpoint: MeshEndpoint,
    allowed_ips: z.array(OverlayRoute).min(1).max(16),
    persistent_keepalive: z.number().int().min(0).max(65535),
  })
  .strict();
export const MeshUpSchema = z
  .object({
    op: z.literal("mesh_up"),
    address: DeviceAddress,
    private_key: WireGuardKey,
    listen_port: z.number().int().min(1024).max(65535),
    peers: z.array(MeshPeerSchema).max(1024),
  })
  .strict()
  .refine((c) => {
    const keys = c.peers.map((p) => p.public_key);
    const routes = c.peers.flatMap((p) => p.allowed_ips);
    return (
      new Set(keys).size === keys.length &&
      new Set(routes).size === routes.length &&
      !routes.includes(`${c.address}/32`)
    );
  }, "peer keys and routes must be unique and must not route the device address");
export const MeshRequestSchema = z.union([
  MeshUpSchema,
  z.object({ op: z.literal("mesh_down") }).strict(),
  z.object({ op: z.literal("mesh_status") }).strict(),
]);
export type MeshUp = z.infer<typeof MeshUpSchema>;
export interface MeshLink {
  public_key: string;
  latest_handshake: number;
  rx_bytes: number;
  tx_bytes: number;
}
export interface MeshStatus {
  running: boolean;
  interface?: string;
  listen_port?: number;
  peers: MeshLink[];
}
export interface MeshSink {
  meshUp(config: Omit<MeshUp, "op">): Promise<MeshStatus>;
  meshDown(): Promise<MeshStatus>;
  meshStatus(): Promise<MeshStatus>;
}

export class MeshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MeshError";
  }
}

export function renderUapi(config: MeshUp): string {
  const hex = (key: string): string => Buffer.from(key, "base64").toString("hex");
  const lines = [
    "set=1",
    `private_key=${hex(config.private_key)}`,
    `listen_port=${config.listen_port}`,
    "replace_peers=true",
  ];
  for (const p of config.peers) {
    lines.push(
      `public_key=${hex(p.public_key)}`,
      "replace_allowed_ips=true",
      `endpoint=${p.endpoint}`,
      `persistent_keepalive_interval=${p.persistent_keepalive}`,
      ...p.allowed_ips.map((ip) => `allowed_ip=${ip}`),
    );
  }
  return lines.join("\n") + "\n\n";
}

/** Only public observations leave the helper. UAPI get also contains the private key. */
export function parseUapi(text: string): { listen_port?: number; peers: MeshLink[] } {
  if (!text.endsWith("\n\n") || !/(?:^|\n)errno=0\n\n$/.test(text))
    throw new MeshError("WireGuard UAPI request failed");
  const peers: MeshLink[] = [];
  let peer: MeshLink | undefined;
  let listenPort: number | undefined;
  for (const line of text.trimEnd().split("\n")) {
    const [field, value] = line.split("=");
    if (field === "public_key" && value && /^[a-f0-9]{64}$/.test(value)) {
      peer = {
        public_key: Buffer.from(value, "hex").toString("base64"),
        latest_handshake: 0,
        rx_bytes: 0,
        tx_bytes: 0,
      };
      peers.push(peer);
    } else if (
      value !== undefined &&
      field !== undefined &&
      ["listen_port", "last_handshake_time_sec", "rx_bytes", "tx_bytes"].includes(field) &&
      /^\d+$/.test(value)
    ) {
      const n = Number(value);
      if (!Number.isSafeInteger(n)) throw new MeshError("WireGuard returned an invalid counter");
      if (field === "listen_port") listenPort = n;
      if (peer && field === "last_handshake_time_sec") peer.latest_handshake = n;
      if (peer && field === "rx_bytes") peer.rx_bytes = n;
      if (peer && field === "tx_bytes") peer.tx_bytes = n;
    }
  }
  return { ...(listenPort === undefined ? {} : { listen_port: listenPort }), peers };
}
