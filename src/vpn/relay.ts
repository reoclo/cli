import { createSocket } from "node:dgram";
import { z } from "zod";
import { WireGuardKey } from "../hostsd/mesh-protocol";

const MAX_DATAGRAM = 2048;
const RelayInSchema = z
  .object({
    type: z.literal("mesh_relay"),
    from: WireGuardKey,
    data: z
      .string()
      .min(4)
      .max(Math.ceil(MAX_DATAGRAM / 3) * 4)
      .refine((s) => {
        const b = Buffer.from(s, "base64");
        return b.length > 0 && b.length <= MAX_DATAGRAM && b.toString("base64") === s;
      }),
  })
  .strict();
export interface RelayOut {
  type: "mesh_relay";
  to: string;
  data: string;
}
export interface Datagram {
  data: Buffer;
  address: string;
  port: number;
}
export interface RelaySocket {
  port: number;
  send(data: Buffer, port: number): void;
  close(): void;
}
interface RelayOptions {
  send(message: RelayOut): void;
  open?: (receive: (data: Datagram) => void) => Promise<RelaySocket>;
  onError?: (error: Error) => void;
}

/** The endpoints stay stable across relay reconnects; disconnected frames are dropped. */
export class MeshRelay {
  private readonly sockets = new Map<string, RelaySocket>();
  private listenPort = 0;
  constructor(private readonly opts: RelayOptions) {}
  private open(receive: (d: Datagram) => void): Promise<RelaySocket> {
    if (this.opts.open) return this.opts.open(receive);
    return new Promise((resolve, reject) => {
      const socket = createSocket("udp4");
      const failed = (err: Error): void => {
        socket.close();
        reject(err);
      };
      socket.once("error", failed);
      socket.on("message", (data, r) => receive({ data, address: r.address, port: r.port }));
      socket.bind(0, "127.0.0.1", () => {
        socket.off("error", failed);
        socket.on("error", (err) => this.opts.onError?.(err));
        resolve({
          port: socket.address().port,
          send: (data, port) => socket.send(data, port, "127.0.0.1"),
          close: () => socket.close(),
        });
      });
    });
  }
  async sync(
    peers: readonly { public_key: string; needs_relay: boolean }[],
    listenPort: number,
  ): Promise<Map<string, string>> {
    this.listenPort = listenPort;
    const wanted = new Set(peers.filter((p) => p.needs_relay).map((p) => p.public_key));
    for (const [key, socket] of this.sockets)
      if (!wanted.has(key)) {
        socket.close();
        this.sockets.delete(key);
      }
    const endpoints = new Map<string, string>();
    for (const key of wanted) {
      let socket = this.sockets.get(key);
      if (!socket) {
        socket = await this.open(({ data, address, port }) => {
          if (
            address !== "127.0.0.1" ||
            port !== this.listenPort ||
            !data.length ||
            data.length > MAX_DATAGRAM
          )
            return;
          this.opts.send({ type: "mesh_relay", to: key, data: data.toString("base64") });
        });
        this.sockets.set(key, socket);
      }
      endpoints.set(key, `127.0.0.1:${socket.port}`);
    }
    return endpoints;
  }
  fromGateway(raw: unknown): void {
    const parsed = RelayInSchema.safeParse(raw);
    if (parsed.success)
      this.sockets
        .get(parsed.data.from)
        ?.send(Buffer.from(parsed.data.data, "base64"), this.listenPort);
  }
  close(): void {
    for (const s of this.sockets.values()) s.close();
    this.sockets.clear();
  }
}
