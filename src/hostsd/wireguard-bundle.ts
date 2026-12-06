import { embeddedWireguard } from "./wireguard-asset";
import { MeshError } from "./mesh-protocol";

export async function wireguardAsset(): Promise<Uint8Array> {
  const path = process.env["REOCLO_WIREGUARD_GO"] ?? embeddedWireguard;
  if (!path)
    throw new MeshError(
      "this CLI has no bundled wireguard-go; build with bun run build or set REOCLO_WIREGUARD_GO for development",
    );
  return new Uint8Array(await Bun.file(path).arrayBuffer());
}
