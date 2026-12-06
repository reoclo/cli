import type { DeviceConfig } from "./api";
import type { MeshStatus } from "../hostsd/mesh-protocol";

export interface VpnStatus {
  state: "off" | "connecting" | "on" | "error";
  error: string | null;
  org: string | null;
  device: { id: string; name: string; address: string } | null;
  helper: { installed: boolean; mesh: boolean };
  servers: {
    name: string;
    address: string;
    relayed: boolean;
    last_handshake_at: string | null;
    health: "healthy" | "stale" | "never";
  }[];
}
export class VpnError extends Error {
  constructor(
    readonly code:
      | "helper_missing"
      | "helper_without_mesh"
      | "not_signed_in"
      | "unsupported_platform"
      | "api_error",
    message: string,
  ) {
    super(message);
    this.name = "VpnError";
  }
}
export function serverStatus(
  config: DeviceConfig,
  observed: MeshStatus,
  now: number,
): VpnStatus["servers"] {
  return config.peers.map((p) => {
    const handshake =
      observed.peers.find((link) => link.public_key === p.public_key)?.latest_handshake ?? 0;
    return {
      name: p.name,
      address: (p.allowed_ips[0] ?? "").slice(0, -3),
      relayed: p.needs_relay,
      last_handshake_at: handshake ? new Date(handshake * 1000).toISOString() : null,
      health: handshake === 0 ? "never" : now - handshake * 1000 <= 300_000 ? "healthy" : "stale",
    };
  });
}
