import WebSocket from "ws";
import { Reconnect, type RecoveryPolicy } from "../tunnels/reconnect";
import type { Timers } from "../tunnels/pool";
import type { RelayOut } from "./relay";

export const vpnTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};
export interface MeshSessionOptions {
  deviceId: string;
  publicKey: string;
  credentials(refresh: boolean): Promise<{ url: string; token: string }>;
  onOpen(): void;
  onMessage(raw: unknown): void;
  onMissing(): void;
  onError(message: string): void;
  onDisconnect(): void;
  timers?: Timers;
  recovery?: RecoveryPolicy;
}
export interface RelaySession {
  start(): void;
  stop(): void;
  send(message: RelayOut): void;
}

/** A device has one gateway connection, independent of the per-server tunnel pools. */
export class MeshSession implements RelaySession {
  private socket?: WebSocket;
  private stopped = true;
  private generation = 0;
  /** Set after a 4401: the next connect asks for fresh credentials once. */
  private refreshCredentials = false;
  private authFailed = false;
  private stableTimer?: unknown;
  private readonly timers: Timers;
  private readonly retry: Reconnect;
  constructor(private readonly opts: MeshSessionOptions) {
    this.timers = opts.timers ?? vpnTimers;
    this.retry = new Reconnect(this.timers, opts.recovery ?? {});
  }
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }
  private async connect(): Promise<void> {
    const generation = ++this.generation;
    try {
      const refresh = this.refreshCredentials;
      this.refreshCredentials = false;
      const credentials = await this.opts.credentials(refresh);
      if (this.stopped || generation !== this.generation) return;
      const url = new URL("/v1/mesh", credentials.url);
      url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
      url.searchParams.set("device_id", this.opts.deviceId);
      const socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${credentials.token}` },
        handshakeTimeout: 10_000,
        maxPayload: 8192,
      });
      this.socket = socket;
      const current = (): boolean => !this.stopped && generation === this.generation;
      socket.once("open", () => {
        if (!current()) return socket.terminate();
        socket.send(JSON.stringify({ type: "mesh_relay_bind", public_key: this.opts.publicKey }));
        // An immediately replaced connection must not reset its backoff.
        this.stableTimer = this.timers.set(() => {
          this.retry.reset();
          this.authFailed = false;
          this.stableTimer = undefined;
        }, 30_000);
        this.opts.onOpen();
      });
      socket.on("message", (raw, binary) => {
        if (!current() || binary) return;
        let parsed: unknown;
        try {
          const bytes = Buffer.isBuffer(raw)
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw)
              : Buffer.from(raw);
          parsed = JSON.parse(bytes.toString()) as unknown;
        } catch {
          return;
        } // Untrusted non-JSON frames carry no datagrams.
        this.opts.onMessage(parsed);
      });
      // ws answers native gateway pings itself, including in the compiled CLI.
      socket.on("error", () => {
        /* close handles retry, including failed upgrades */
      });
      socket.once("close", (code) => {
        if (!current()) return;
        this.socket = undefined;
        this.timers.clear(this.stableTimer);
        this.stableTimer = undefined;
        if (code === 4404) {
          this.stop();
          this.opts.onMissing();
          return;
        }
        // A refused relay only costs the relayed peers, so it keeps retrying with backoff.
        const refused = code === 4401;
        const repeated = refused && this.authFailed;
        if (refused) {
          this.authFailed = true;
          this.refreshCredentials = !repeated;
        }
        this.retry.schedule(() => {
          void this.connect();
        });
        this.opts.onDisconnect();
        if (repeated)
          this.opts.onError(
            "The VPN relay refused this device's credentials, so relayed servers are unreachable. Servers reached directly stay connected. Run reoclo login if it persists.",
          );
      });
    } catch (err) {
      if (this.stopped || generation !== this.generation) return;
      this.retry.schedule(() => {
        void this.connect();
      });
      this.opts.onError(err instanceof Error ? err.message : "could not connect the VPN relay");
    }
  }
  send(message: RelayOut): void {
    if (this.socket?.readyState === WebSocket.OPEN && this.socket.bufferedAmount < 64 * 1024) {
      this.socket.send(JSON.stringify(message));
    }
  }
  stop(): void {
    this.stopped = true;
    this.generation++;
    this.retry.reset();
    this.timers.clear(this.stableTimer);
    this.stableTimer = undefined;
    this.socket?.terminate();
    this.socket = undefined;
  }
}
