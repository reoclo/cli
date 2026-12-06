// src/tunnels/hosts-client.ts
//
// How the tunnel daemon and the CLI talk to the root hosts helper: one JSON
// object per line over a Unix socket.

import { usingDefaultConfigDir } from "../config/paths";
import net from "node:net";
import { hostsdSocketPath } from "../hostsd/paths";
import type { HelperStatus } from "../hostsd/main";
import type { MeshSink, MeshStatus, MeshUp } from "../hostsd/mesh-protocol";

export type { HelperStatus };

/**
 * The helper writes one block for the whole machine, so only the default config
 * directory may drive it. A daemon on any other directory, such as a test or a
 * smoke run, would replace the real hostnames with its own.
 */
export function hostsHelperAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env["REOCLO_HOSTSD_DIR"]) || usingDefaultConfigDir();
}

export class HostsError extends Error {
  constructor(
    readonly code: "not_installed" | "refused" | "io",
    message: string,
  ) {
    super(message);
    this.name = "HostsError";
  }
}

/** What the manager needs from the helper, so tests can swap in a fake. */
export interface HostsSink {
  status(): Promise<HelperStatus>;
  set(entries: readonly string[]): Promise<HelperStatus>;
}

export class HostsClient implements HostsSink, MeshSink {
  constructor(
    private readonly socket: string = hostsdSocketPath(),
    private readonly timeoutMs = 5000,
  ) {}

  private request<T>(body: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      const conn = net.connect(this.socket);
      let buffered = "";
      const finish = (fn: () => void): void => {
        conn.destroy();
        fn();
      };
      conn.setEncoding("utf8");
      conn.setTimeout(this.timeoutMs, () =>
        finish(() => reject(new HostsError("io", "the hosts helper did not answer in time"))),
      );
      conn.once("connect", () => conn.write(JSON.stringify(body) + "\n"));
      conn.on("data", (chunk: string) => {
        buffered += chunk;
        const nl = buffered.indexOf("\n");
        if (nl < 0) return;
        let reply: { ok?: boolean; error?: string } & Partial<HelperStatus>;
        try {
          reply = JSON.parse(buffered.slice(0, nl)) as typeof reply;
        } catch {
          finish(() => reject(new HostsError("io", "the hosts helper sent an unreadable reply")));
          return;
        }
        if (reply.ok) finish(() => resolve(reply as T));
        else
          finish(() =>
            reject(
              new HostsError("refused", reply.error ?? "the hosts helper refused the request"),
            ),
          );
      });
      conn.once("error", (err: NodeJS.ErrnoException) => {
        const missing = err.code === "ENOENT" || err.code === "ECONNREFUSED";
        reject(
          missing
            ? new HostsError(
                "not_installed",
                "the hosts helper is not installed; run: reoclo hosts setup",
              )
            : new HostsError("io", `could not reach the hosts helper: ${err.message}`),
        );
      });
    });
  }

  status(): Promise<HelperStatus> {
    return this.request({ op: "status" });
  }

  set(entries: readonly string[]): Promise<HelperStatus> {
    return this.request({ op: "set", entries });
  }
  meshUp(config: Omit<MeshUp, "op">): Promise<MeshStatus> {
    return this.request({ ...config, op: "mesh_up" });
  }
  meshDown(): Promise<MeshStatus> {
    return this.request({ op: "mesh_down" });
  }
  meshStatus(): Promise<MeshStatus> {
    return this.request({ op: "mesh_status" });
  }
}
