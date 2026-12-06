import { expect, it } from "bun:test";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { MeshSession } from "../../../src/vpn/session";
import { ManualTimers } from "../../helpers/fake-pool";
import { once } from "node:events";

const key = Buffer.alloc(32, 1).toString("base64");
it("authenticates the device, binds its key and answers native pings", async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP");
  const connected = new Promise<{ ws: WebSocket; req: IncomingMessage; bound: Promise<string> }>(
    (resolve) =>
      server.once("connection", (ws, req) => {
        const bound = new Promise<string>((r) =>
          ws.once("message", (raw) =>
            r(
              (Buffer.isBuffer(raw)
                ? raw
                : Array.isArray(raw)
                  ? Buffer.concat(raw)
                  : Buffer.from(raw)
              ).toString(),
            ),
          ),
        );
        resolve({ ws, req, bound });
      }),
  );
  const opened = Promise.withResolvers<void>();
  const session = new MeshSession({
    deviceId: "device-1",
    publicKey: key,
    credentials: () =>
      Promise.resolve({ url: `http://127.0.0.1:${address.port}`, token: "user-token" }),
    onOpen: () => opened.resolve(),
    onMessage: () => undefined,
    onMissing: () => undefined,
    onError: (m) => opened.reject(new Error(m)),
    onDisconnect: () => undefined,
  });
  try {
    session.start();
    const { ws, req, bound } = await connected;
    await opened.promise;
    expect(JSON.parse(await bound)).toEqual({ type: "mesh_relay_bind", public_key: key });
    expect(req.url).toBe("/v1/mesh?device_id=device-1");
    expect(req.headers.authorization).toBe("Bearer user-token");
    const pong = new Promise<string>((resolve) =>
      ws.once("pong", (data) => resolve(data.toString())),
    );
    ws.ping("native");
    expect(await pong).toBe("native");
  } finally {
    session.stop();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([4409, 4500, 1001])("backs off after close %s and cancels retry on stop", async (code) => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP");
  const timers = new ManualTimers();
  const closed = Promise.withResolvers<void>();
  let connections = 0;
  server.on("connection", (ws) => {
    connections++;
    ws.close(code);
  });
  const session = new MeshSession({
    deviceId: "device-1",
    publicKey: key,
    timers,
    credentials: () => Promise.resolve({ url: `http://127.0.0.1:${address.port}`, token: "token" }),
    onOpen: () => undefined,
    onMessage: () => undefined,
    onMissing: () => undefined,
    onError: () => undefined,
    onDisconnect: () => closed.resolve(),
  });
  try {
    session.start();
    await closed.promise;
    expect(connections).toBe(1);
    expect(timers.pending.size).toBe(1);
    session.stop();
    expect(timers.pending.size).toBe(0);
  } finally {
    session.stop();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("re-enrols on 4404 without scheduling a reconnect for the revoked device", async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP");
  server.on("connection", (ws) => ws.close(4404));
  const missing = Promise.withResolvers<void>();
  const timers = new ManualTimers();
  const session = new MeshSession({
    deviceId: "gone",
    publicKey: key,
    timers,
    credentials: () => Promise.resolve({ url: `http://127.0.0.1:${address.port}`, token: "token" }),
    onOpen: () => undefined,
    onMessage: () => undefined,
    onMissing: () => missing.resolve(),
    onError: (message) => missing.reject(new Error(message)),
    onDisconnect: () => undefined,
  });
  try {
    session.start();
    await missing.promise;
    expect(timers.pending.size).toBe(0);
  } finally {
    session.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("refreshes auth once on 4401, then reports a relay error and keeps retrying", async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP");
  server.on("connection", (ws) => ws.close(4401));
  const disconnected = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<string>();
  const timers = new ManualTimers();
  const refreshes: boolean[] = [];
  let disconnects = 0;
  const session = new MeshSession({
    deviceId: "device",
    publicKey: key,
    timers,
    credentials: (refresh) => {
      refreshes.push(refresh);
      return Promise.resolve({ url: `http://127.0.0.1:${address.port}`, token: "token" });
    },
    onOpen: () => undefined,
    onMessage: () => undefined,
    onMissing: () => undefined,
    onError: (message) => failed.resolve(message),
    onDisconnect: () => {
      disconnects++;
      disconnected.resolve();
    },
  });
  try {
    session.start();
    await disconnected.promise;
    expect(disconnects).toBe(1);
    timers.fire();
    expect(await failed.promise).toContain("relay refused");
    expect(refreshes).toEqual([false, true]);
    // The relay is never given up: a retry is already scheduled, and it asks for no more refreshes.
    expect(timers.pending.size).toBe(1);
    timers.fire();
    await new Promise<void>((resolve) => server.once("connection", () => resolve()));
    expect(refreshes).toEqual([false, true, false]);
  } finally {
    session.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("increases backoff when a newly opened connection is replaced repeatedly", async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP");
  server.on("connection", (ws) => ws.close(4409));
  let disconnected = Promise.withResolvers<void>();
  const timers = new ManualTimers();
  const session = new MeshSession({
    deviceId: "device",
    publicKey: key,
    timers,
    recovery: { random: () => 1 },
    credentials: () => Promise.resolve({ url: `http://127.0.0.1:${address.port}`, token: "token" }),
    onOpen: () => undefined,
    onMessage: () => undefined,
    onMissing: () => undefined,
    onError: () => undefined,
    onDisconnect: () => disconnected.resolve(),
  });
  try {
    session.start();
    await disconnected.promise;
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([1000]);
    disconnected = Promise.withResolvers<void>();
    timers.fire();
    await disconnected.promise;
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([2000]);
  } finally {
    session.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
