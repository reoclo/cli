import { describe, expect, it } from "bun:test";
import { MeshRequestSchema, renderUapi, parseUapi } from "../../../src/hostsd/mesh-protocol";
import { MeshInterface } from "../../../src/hostsd/mesh";
import type { CommandRunner } from "../../../src/tunnels/command-runner";

const key = Buffer.alloc(32, 1).toString("base64");
const peerKey = Buffer.alloc(32, 2).toString("base64");
const config = {
  op: "mesh_up" as const,
  address: "100.80.0.1",
  private_key: key,
  listen_port: 51821,
  peers: [
    {
      public_key: peerKey,
      endpoint: "127.0.0.1:12345",
      allowed_ips: ["100.64.0.1/32"],
      persistent_keepalive: 25,
    },
  ],
};

describe("mesh helper boundary", () => {
  it("accepts device addresses and individual overlay routes", () => {
    expect(MeshRequestSchema.parse(config)).toEqual(config);
    expect(MeshRequestSchema.parse({ op: "mesh_down" })).toEqual({ op: "mesh_down" });
    expect(MeshRequestSchema.parse({ op: "mesh_status" })).toEqual({ op: "mesh_status" });
  });
  it.each(["100.64.0.1", "100.96.0.1", "127.0.0.1", "100.80.0.1/12", "100.080.0.1"])(
    "refuses device address %s",
    (address) => {
      expect(MeshRequestSchema.safeParse({ ...config, address }).success).toBe(false);
    },
  );
  it.each(["100.64.0.0/10", "0.0.0.0/0", "192.168.0.1/32", "100.128.0.1/32", "100.64.0.1/31"])(
    "refuses route %s",
    (route) => {
      expect(
        MeshRequestSchema.safeParse({
          ...config,
          peers: [{ ...config.peers[0], allowed_ips: [route] }],
        }).success,
      ).toBe(false);
    },
  );
  it.each([
    "localhost:80",
    "1.2.3.4:0",
    "1.2.3.4:65536",
    "[::1]:1234",
    "1.2.3.4:80:extra",
    "1.2.3.4:80\nprivate_key=bad",
  ])("refuses endpoint %s", (endpoint) => {
    expect(
      MeshRequestSchema.safeParse({ ...config, peers: [{ ...config.peers[0], endpoint }] }).success,
    ).toBe(false);
  });
  it("refuses unknown fields, invalid keys and duplicate routes or keys", () => {
    for (const body of [
      { ...config, interface: "eth0" },
      { ...config, private_key: Buffer.alloc(31).toString("base64") },
      { ...config, listen_port: 0 },
      { ...config, peers: [config.peers[0], config.peers[0]] },
      { op: "mesh_down", path: "/etc/hosts" },
      { ...config, peers: [{ ...config.peers[0], persistent_keepalive: -1 }] },
    ])
      expect(MeshRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("WireGuard UAPI", () => {
  it("replaces the complete peer set with hex keys and a terminating empty line", () => {
    expect(renderUapi(config)).toBe(
      `set=1\nprivate_key=${"01".repeat(32)}\nlisten_port=51821\nreplace_peers=true\npublic_key=${"02".repeat(32)}\nreplace_allowed_ips=true\nendpoint=127.0.0.1:12345\npersistent_keepalive_interval=25\nallowed_ip=100.64.0.1/32\n\n`,
    );
  });
  it("extracts peer counters and handshakes without returning the private key", () => {
    expect(
      parseUapi(
        `private_key=${"01".repeat(32)}\nlisten_port=51821\npublic_key=${"02".repeat(32)}\nlast_handshake_time_sec=123\nrx_bytes=456\ntx_bytes=789\nerrno=0\n\n`,
      ),
    ).toEqual({
      listen_port: 51821,
      peers: [{ public_key: peerKey, latest_handshake: 123, rx_bytes: 456, tx_bytes: 789 }],
    });
  });
  it("rejects missing or failed UAPI receipts", () => {
    expect(() => parseUapi("errno=5\n\n")).toThrow();
    expect(() => parseUapi("listen_port=1\n")).toThrow();
  });
});

describe("mesh interface commands", () => {
  for (const platform of ["linux", "darwin"] as const) {
    it(`converges only host routes on ${platform} and removes them on down`, async () => {
      const calls: string[] = [];
      const run: CommandRunner = (cmd, args) => {
        calls.push([cmd, ...args].join(" "));
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      };
      const name = platform === "darwin" ? "utun7" : "reoclo0";
      let stopped = false;
      const configs: string[] = [];
      const mesh = new MeshInterface({
        platform,
        run,
        launch: () =>
          Promise.resolve({
            name,
            alive: () => !stopped,
            exchange: (body) => {
              configs.push(body);
              return Promise.resolve(
                body === "get=1\n\n" ? "listen_port=51821\nerrno=0\n\n" : "errno=0\n\n",
              );
            },
            stop: () => {
              stopped = true;
              return Promise.resolve();
            },
          }),
      });
      await mesh.up(config);
      await mesh.up({ ...config, peers: [] });
      await mesh.down();
      expect(stopped).toBe(true);
      expect(configs.filter((s) => s.startsWith("set=1"))).toHaveLength(2);
      expect(calls).toEqual(
        platform === "linux"
          ? [
              "ip address replace 100.80.0.1/32 dev reoclo0",
              "ip link set dev reoclo0 mtu 1420 up",
              "ip route add 100.64.0.1/32 dev reoclo0",
              "ip route del 100.64.0.1/32 dev reoclo0",
            ]
          : [
              "ifconfig utun7 inet 100.80.0.1 100.80.0.1 netmask 255.255.255.255 mtu 1420 up",
              "route -n add -host 100.64.0.1 -interface utun7",
              "route -n delete -host 100.64.0.1 -interface utun7",
            ],
      );
    });
  }
});
