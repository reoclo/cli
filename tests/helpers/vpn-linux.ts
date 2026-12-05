// Compiled and run by scripts/test-vpn-linux.ts inside an isolated privileged container.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHostsd } from "../../src/hostsd/main";
import { HostsClient } from "../../src/tunnels/hosts-client";
import { realRunner } from "../../src/tunnels/command-runner";

const dir = mkdtempSync("/tmp/vpn-real-");
const config = join(dir, "hostsd.json");
const hosts = join(dir, "hosts");
const socket = join(dir, "run/hostsd.sock");
writeFileSync(
  config,
  JSON.stringify({ version: 2, uid: 0, mesh: { wireguard_go: "/usr/local/bin/wireguard-go" } }),
);
writeFileSync(hosts, "127.0.0.1 localhost\n");
const helper = await startHostsd({
  configFile: config,
  hostsFile: hosts,
  socketPath: socket,
  version: "integration",
});
const client = new HostsClient(socket, 20_000);
const key = Buffer.alloc(32, 1).toString("base64");
const publicKey = Buffer.alloc(32, 2).toString("base64");
let checks = 0;
function check(value: unknown, message: string): void {
  assert(value, message);
  checks++;
}
try {
  check((await client.status()).mesh, "helper must advertise mesh");
  const up = await client.meshUp({
    address: "100.80.0.1",
    private_key: key,
    listen_port: 51821,
    peers: [
      {
        public_key: publicKey,
        endpoint: "127.0.0.1:45678",
        allowed_ips: ["100.64.0.1/32"],
        persistent_keepalive: 25,
      },
    ],
  });
  check(up.running && up.interface === "reoclo0", "real interface must run");
  check(up.peers[0]?.public_key === publicKey, "UAPI must read the peer key back");
  check(up.listen_port === 51821, "UAPI must read the listen port back");
  check(!JSON.stringify(up).includes(key), "private key must not leave helper in status");
  const address = await realRunner("ip", ["address", "show", "dev", "reoclo0"]);
  check(
    address.code === 0 && address.stdout.includes("100.80.0.1/32"),
    "device must have only /32 address",
  );
  const routes = await realRunner("ip", ["route", "show", "dev", "reoclo0"]);
  check(routes.stdout.includes("100.64.0.1"), "peer host route must exist");
  check(
    !routes.stdout.includes("/10") && !routes.stdout.includes("/12"),
    "no aggregate mesh routes",
  );
  await client.meshUp({ address: "100.80.0.1", private_key: key, listen_port: 51821, peers: [] });
  check((await client.meshStatus()).peers.length === 0, "removed peer must leave UAPI");
  check(
    !(await realRunner("ip", ["route", "show", "dev", "reoclo0"])).stdout.includes("100.64.0.1"),
    "removed route must leave kernel",
  );
  check(!readFileSync(config, "utf8").includes(key), "helper config must not contain private key");
  check(!readFileSync(hosts, "utf8").includes(key), "hosts file must not contain private key");
  check(!(await client.meshDown()).running, "down must report off");
  check(
    (await realRunner("ip", ["link", "show", "dev", "reoclo0"])).code !== 0,
    "down must remove the real TUN",
  );
  console.log(`VPN_LINUX_PASS: ${checks} assertions`);
} finally {
  await helper.stop();
  rmSync(dir, { force: true, recursive: true });
}
