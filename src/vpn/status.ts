import type { DeviceConfig } from "./api";
import type { MeshStatus } from "../hostsd/mesh-protocol";

export interface VpnStatus {
  /** `removed`: the device was removed from the mesh; it stays off until an explicit `up`. */
  state: "off" | "connecting" | "on" | "error" | "removed";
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
      | "device_removed"
      | "key_in_use"
      | "api_error",
    message: string,
  ) {
    super(message);
    this.name = "VpnError";
  }
}
export const DEVICE_REMOVED_MESSAGE =
  "This device was removed from the mesh. Run reoclo vpn up to add it again.";
export const KEY_IN_USE_MESSAGE =
  "This machine's VPN key is already registered to a different device in this organization, so it cannot be enrolled again. Run reoclo vpn down --forget to discard the local key, then reoclo vpn up to enrol with a new one.";

export const RELAY_DOWN_MESSAGE =
  "the VPN relay is disconnected, so relayed servers are unreachable until it reconnects";

/** While the relay is down a relayed server's old handshake says nothing about reaching it. */
export function serverStatus(
  config: DeviceConfig,
  observed: MeshStatus,
  now: number,
  relayUp = true,
): VpnStatus["servers"] {
  return config.peers.map((p) => {
    const handshake =
      observed.peers.find((link) => link.public_key === p.public_key)?.latest_handshake ?? 0;
    return {
      name: p.name,
      address: (p.allowed_ips[0] ?? "").slice(0, -3),
      relayed: p.needs_relay,
      last_handshake_at: handshake ? new Date(handshake * 1000).toISOString() : null,
      health:
        handshake === 0
          ? "never"
          : (p.needs_relay && !relayUp) || now - handshake * 1000 > 300_000
            ? "stale"
            : "healthy",
    };
  });
}
