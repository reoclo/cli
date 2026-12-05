import { expect, it } from "bun:test";
import { createSocket } from "node:dgram";
import { MeshRelay, type Datagram } from "../../../src/vpn/relay";

const key = Buffer.alloc(32, 2).toString("base64");
it("keeps sockets stable and accepts only its own WireGuard datagrams", async () => {
  const receive: ((d: Datagram) => void)[] = [];
  const sent: unknown[] = [];
  const inbound: string[] = [];
  const closed: number[] = [];
  const relay = new MeshRelay({
    send: (m) => sent.push(m),
    open: (fn) => {
      const port = 12345 + receive.length;
      receive.push(fn);
      return Promise.resolve({
        port,
        send: (data) => inbound.push(data.toString()),
        close: () => closed.push(port),
      });
    },
  });
  const peers = [{ public_key: key, needs_relay: true }];
  expect(await relay.sync(peers, 51821)).toEqual(new Map([[key, "127.0.0.1:12345"]]));
  await relay.sync(peers, 51821);
  expect(receive).toHaveLength(1);
  for (const d of [
    { data: Buffer.from("wrong"), address: "127.0.0.2", port: 51821 },
    { data: Buffer.from("wrong"), address: "127.0.0.1", port: 1234 },
    { data: Buffer.alloc(2049), address: "127.0.0.1", port: 51821 },
  ])
    receive[0]?.(d);
  expect(sent).toEqual([]);
  receive[0]?.({ data: Buffer.from("packet"), address: "127.0.0.1", port: 51821 });
  expect(sent).toEqual([{ type: "mesh_relay", to: key, data: "cGFja2V0" }]);
  relay.fromGateway({ type: "mesh_relay", from: key, data: "cGFja2V0" });
  relay.fromGateway({ type: "mesh_relay", from: key, data: "***" });
  relay.fromGateway({ type: "mesh_relay", from: key, data: Buffer.alloc(2049).toString("base64") });
  expect(inbound).toEqual(["packet"]);
  await relay.sync([], 51821);
  expect(closed).toEqual([12345]);
});
it("routes real loopback UDP replies from the same peer endpoint", async () => {
  const wg = createSocket("udp4");
  await new Promise<void>((resolve) => wg.bind(0, "127.0.0.1", resolve));
  const port = wg.address().port;
  const outgoing = Promise.withResolvers<unknown>();
  const relay = new MeshRelay({ send: (m) => outgoing.resolve(m) });
  try {
    const endpoint = (await relay.sync([{ public_key: key, needs_relay: true }], port)).get(key);
    const relayPort = Number(endpoint?.split(":")[1]);
    wg.send("hello", relayPort, "127.0.0.1");
    expect(await outgoing.promise).toEqual({ type: "mesh_relay", to: key, data: "aGVsbG8=" });
    const reply = new Promise<{ data: string; port: number }>((resolve) =>
      wg.once("message", (data, r) => resolve({ data: data.toString(), port: r.port })),
    );
    relay.fromGateway({ type: "mesh_relay", from: key, data: "d29ybGQ=" });
    expect(await reply).toEqual({ data: "world", port: relayPort });
  } finally {
    relay.close();
    wg.close();
  }
});
