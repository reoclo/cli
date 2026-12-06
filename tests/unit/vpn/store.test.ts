import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VpnStore } from "../../../src/vpn/store";

const dirs: string[] = [];
function store(): { dir: string; store: VpnStore } {
  const dir = mkdtempSync(join(tmpdir(), "reoclo-vpn-store-"));
  dirs.push(dir);
  return { dir, store: new VpnStore(dir) };
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { force: true, recursive: true });
});
const org = "acme";
it("makes and reuses a private X25519 key with mode 0600", () => {
  const { dir, store: s } = store();
  const keys = s.keys(org);
  expect(Buffer.from(keys.privateKey, "base64")).toHaveLength(32);
  expect(Buffer.from(keys.publicKey, "base64")).toHaveLength(32);
  expect(s.keys(org)).toEqual(keys);
  expect(readFileSync(join(dir, "vpn/acme.key"), "utf8").trim()).toBe(keys.privateKey);
  expect(statSync(join(dir, "vpn/acme.key")).mode & 0o777).toBe(0o600);
});
it("persists device identity without secrets and forgets both files", () => {
  const { dir, store: s } = store();
  s.keys(org);
  s.save(org, {
    device_id: "00000000-0000-4000-8000-000000000001",
    profile: "default",
    api: "https://api.example.test",
  });
  expect(s.device(org)?.device_id).toBe("00000000-0000-4000-8000-000000000001");
  expect(statSync(join(dir, "vpn/acme.json")).mode & 0o777).toBe(0o600);
  s.forget(org);
  expect(existsSync(join(dir, "vpn/acme.key"))).toBe(false);
  expect(s.device(org)).toBeUndefined();
});
it("refuses path traversal and corrupt saved keys instead of replacing them", () => {
  const { dir, store: s } = store();
  expect(() => s.keys("../elsewhere")).toThrow();
  s.keys(org);
  writeFileSync(join(dir, "vpn/acme.key"), "broken");
  expect(() => s.keys(org)).toThrow();
  expect(readFileSync(join(dir, "vpn/acme.key"), "utf8")).toBe("broken");
});
it("does not replace a missing private key while its enrolment remains", () => {
  const { dir, store: s } = store();
  s.keys(org);
  s.save(org, {
    device_id: "00000000-0000-4000-8000-000000000001",
    profile: "default",
    api: "https://api.example.test",
  });
  rmSync(join(dir, "vpn/acme.key"));
  expect(() => s.keys(org)).toThrow(/missing/);
  expect(existsSync(join(dir, "vpn/acme.key"))).toBe(false);
});
