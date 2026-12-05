import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { MeshError } from "./mesh-protocol";

export interface WireGuardProcess {
  readonly name: string;
  alive(): boolean;
  exchange(body: string): Promise<string>;
  stop(): Promise<void>;
}

/** Root must never execute an asset replaceable by an unprivileged user. */
export function trustedBinary(path: string): string {
  const real = realpathSync(path);
  const binary = statSync(real);
  if (!binary.isFile() || !(binary.mode & 0o111))
    throw new MeshError("wireguard-go must be an executable file");
  for (let p = real; ; p = dirname(p)) {
    const st = statSync(p);
    if (st.uid !== 0 || (st.mode & 0o022) !== 0)
      throw new MeshError(
        "wireguard-go and its parent directories must be root-owned and not writable by other users",
      );
    if (p === dirname(p)) break;
  }
  return real;
}

export function exchangeUapi(path: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path);
    let response = "";
    const fail = (error: Error): void => {
      socket.destroy();
      reject(error);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => fail(new MeshError("WireGuard UAPI did not answer")));
    socket.once("error", fail);
    socket.once("connect", () => socket.write(body));
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (response.length > 2 * 1024 * 1024)
        return fail(new MeshError("WireGuard UAPI response is too large"));
      if (response.endsWith("\n\n")) {
        socket.destroy();
        resolve(response);
      }
    });
    socket.once("end", () => {
      if (!response.endsWith("\n\n")) fail(new MeshError("WireGuard UAPI closed without a reply"));
    });
  });
}

export async function launchWireGuard(
  binary: string,
  platform: NodeJS.Platform,
): Promise<WireGuardProcess> {
  const executable = trustedBinary(binary);
  if (
    platform === "linux" &&
    (existsSync("/sys/class/net/reoclo0") || existsSync("/var/run/wireguard/reoclo0.sock"))
  ) {
    throw new MeshError(
      "reoclo0 already exists outside this helper; stop its owner before starting the VPN",
    );
  }
  // Outside the user-owned helper socket directory. Only the interface name is written here.
  const dir = mkdtempSync("/var/run/reoclo-mesh-");
  const nameFile = join(dir, "name");
  const child = spawn(executable, ["-f", platform === "darwin" ? "utun" : "reoclo0"], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
      WG_TUN_NAME_FILE: nameFile,
      WG_PROCESS_FOREGROUND: "1",
      LOG_LEVEL: "error",
    },
  });
  let exited = false;
  let stderr = "";
  child.stderr.on("data", (data: Buffer) => {
    stderr = (stderr + data.toString()).slice(-2000);
  });
  const done = new Promise<void>((resolve) => {
    child.once("error", (error) => {
      stderr = error.message;
      exited = true;
      resolve();
    });
    child.once("close", () => {
      exited = true;
      resolve();
    });
  });
  const stop = async (): Promise<void> => {
    if (!exited) child.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, 3000);
    try {
      await done;
    } finally {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (exited) throw new MeshError(`wireguard-go could not start: ${stderr.trim()}`);
      const name =
        platform === "darwin"
          ? existsSync(nameFile)
            ? readFileSync(nameFile, "utf8").trim()
            : ""
          : "reoclo0";
      if (name && !(platform === "darwin" ? /^utun\d+$/.test(name) : name === "reoclo0"))
        throw new MeshError("wireguard-go returned an invalid interface name");
      const socket = `/var/run/wireguard/${name}.sock`;
      if (name && existsSync(socket)) {
        const exchange = (body: string): Promise<string> => exchangeUapi(socket, body);
        await exchange("get=1\n\n");
        return { name, alive: () => !exited, exchange, stop };
      }
      // Startup is asynchronous in wireguard-go. This bounded poll never gates a test.
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new MeshError("wireguard-go did not create its UAPI socket");
  } catch (err) {
    await stop();
    throw err;
  }
}
