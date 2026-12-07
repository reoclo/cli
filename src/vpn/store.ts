import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MeshError, WireGuardKey } from "../hostsd/mesh-protocol";

export const VpnTargetSchema = z
  .object({
    org: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    profile: z.string().min(1).max(100).optional(),
    name: z.string().trim().min(1).max(60).optional(),
  })
  .strict();
export type VpnTarget = z.infer<typeof VpnTargetSchema>;
const DeviceSchema = z
  .object({
    device_id: z.string().uuid(),
    profile: z.string(),
    api: z.string().url(),
    name: z.string().optional(),
  })
  .strict();
export type Enrolment = z.infer<typeof DeviceSchema>;

export class VpnStore {
  private readonly dir: string;
  constructor(state: string) {
    this.dir = join(state, "vpn");
  }
  private path(org: string, ext: string): string {
    VpnTargetSchema.shape.org.parse(org);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.dir).isDirectory())
      throw new MeshError("VPN state directory must not be a symlink");
    chmodSync(this.dir, 0o700);
    return join(this.dir, `${org}.${ext}`);
  }
  private read(path: string): string | undefined {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
      throw err;
    }
    try {
      if (!fstatSync(fd).isFile()) throw new MeshError("VPN state must be a regular file");
      fchmodSync(fd, 0o600);
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }
  private write(path: string, data: string): void {
    const tmp = `${path}.${randomUUID()}`;
    try {
      writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  keys(org: string): { privateKey: string; publicKey: string } {
    const path = this.path(org, "key");
    let key = this.read(path)?.trim();
    if (key === undefined) {
      if (this.device(org))
        throw new MeshError(
          "the VPN private key is missing; forget this enrolment before creating a new key",
        );
      const generated = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" });
      if (!generated.d) throw new MeshError("could not generate the WireGuard key");
      key = Buffer.from(generated.d, "base64url").toString("base64");
      this.write(path, key + "\n");
    }
    if (!WireGuardKey.safeParse(key).success)
      throw new MeshError("the saved VPN key is invalid; refusing to replace it");
    // RFC 8410 PKCS#8 wrapper around the 32-byte X25519 private scalar.
    const privateKey = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b656e04220420", "hex"),
        Buffer.from(key, "base64"),
      ]),
      format: "der",
      type: "pkcs8",
    });
    const publicJwk = createPublicKey(privateKey).export({ format: "jwk" });
    if (!publicJwk.x) throw new MeshError("could not derive the WireGuard public key");
    return { privateKey: key, publicKey: Buffer.from(publicJwk.x, "base64url").toString("base64") };
  }
  hasKey(org: string): boolean {
    return this.read(this.path(org, "key")) !== undefined;
  }
  device(org: string): Enrolment | undefined {
    const raw = this.read(this.path(org, "json"));
    return raw === undefined ? undefined : DeviceSchema.parse(JSON.parse(raw));
  }
  save(org: string, device: Enrolment): void {
    this.write(this.path(org, "json"), JSON.stringify(DeviceSchema.parse(device)) + "\n");
  }
  forget(org: string): void {
    for (const ext of ["key", "json"]) rmSync(this.path(org, ext), { force: true });
  }
  target(): VpnTarget | undefined {
    const file = join(this.dir, "target.json");
    if (!existsSync(file)) return undefined;
    const raw = this.read(file);
    return raw === undefined ? undefined : VpnTargetSchema.parse(JSON.parse(raw));
  }
  remember(target: VpnTarget): void {
    this.path(target.org, "key");
    this.write(join(this.dir, "target.json"), JSON.stringify(target) + "\n");
  }
  clearTarget(): void {
    rmSync(join(this.dir, "target.json"), { force: true });
  }
}
