import { z } from "zod";
import { bootstrap, requireTenantId } from "../client/bootstrap";
import { ApiError } from "../client/errors";
import { deriveDirectUrl } from "../commands/tunnel";
import { DeviceAddress, MeshEndpoint, OverlayRoute, WireGuardKey } from "../hostsd/mesh-protocol";
import type { VpnTarget } from "./store";

export const DeviceConfigSchema = z.object({
  device_id: z.string().uuid(),
  address: DeviceAddress,
  peers: z
    .array(
      z
        .object({
          server_id: z.string().uuid(),
          name: z.string(),
          public_key: WireGuardKey,
          endpoint: MeshEndpoint.nullable(),
          allowed_ips: z.array(OverlayRoute).min(1).max(16),
          persistent_keepalive: z.number().int().min(0).max(65535),
          needs_relay: z.boolean(),
          ports: z.array(
            z.object({
              port: z.number().int().min(1).max(65535),
              protocol: z.enum(["tcp", "udp"]),
            }),
          ),
        })
        .refine((p) => p.needs_relay || p.endpoint !== null, "a direct peer needs an endpoint"),
    )
    .max(1024),
});
export type DeviceConfig = z.infer<typeof DeviceConfigSchema>;
const CreatedSchema = z
  .object({
    device: z.object({ id: z.string().uuid(), name: z.string() }),
    config: DeviceConfigSchema,
  })
  .refine((v) => v.device.id === v.config.device_id, "device id differs from its config");
/**
 * The 409 codes of an enrolment. The HTTP client reduces `{detail: {code}}` to the code, so the
 * error message is the code itself.
 */
export function enrolConflict(err: unknown): "device_revoked" | "key_in_use" | undefined {
  if (!(err instanceof ApiError) || err.status !== 409) return undefined;
  return err.message === "device_revoked" || err.message === "key_in_use" ? err.message : undefined;
}
export interface VpnApi {
  tenantId: string;
  profile: string;
  origin: string;
  create(name: string, publicKey: string): Promise<z.infer<typeof CreatedSchema>>;
  config(deviceId: string): Promise<DeviceConfig>;
  remove(deviceId: string): Promise<void>;
  credentials(refresh: boolean): Promise<{ url: string; token: string }>;
}
export async function vpnApi(target: VpnTarget, directUrl?: string): Promise<VpnApi> {
  const ctx = await bootstrap({ org: target.org, profile: target.profile });
  const tenantId = await requireTenantId(ctx);
  const base = `/tenants/${encodeURIComponent(tenantId)}/mesh/devices`;
  return {
    tenantId,
    profile: ctx.profileName,
    origin: ctx.api,
    create: async (name, publicKey) =>
      CreatedSchema.parse(await ctx.client.post(base, { name, public_key: publicKey })),
    config: async (id) =>
      DeviceConfigSchema.parse(await ctx.client.get(`${base}/${encodeURIComponent(id)}/config`)),
    remove: async (id) => {
      await ctx.client.del(`${base}/${encodeURIComponent(id)}`);
    },
    async credentials(refresh) {
      const fresh = await bootstrap({ org: target.org, profile: ctx.profileName });
      const token =
        refresh && fresh.refresh
          ? ((await fresh.refresh(fresh.token)) ?? fresh.token)
          : fresh.token;
      return {
        url: directUrl ?? process.env["REOCLO_DIRECT_URL"] ?? deriveDirectUrl(fresh.streamsUrl),
        token,
      };
    },
  };
}
