import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { HttpClient } from "../../../src/client/http";
import { PermissionError } from "../../../src/client/errors";
import { EXIT } from "../../../src/client/exit-codes";

// Own server (CI runs each file in its own process). `rk_t_*` tokens route
// through `/mcp`, the same path a signed-in `reoclo servers power` call takes.
const ACTION = "/tenants/t1/servers/s1/cloud/shutdown";
const DETAIL = "AWS did not allow ec2:StopInstances on this server's instance.";

type Mode = "provider-denial" | "reoclo-denial" | "other-cloud-code";

let server: ReturnType<typeof Bun.serve>;
let base: string;
let mode: Mode = "provider-denial";
let posts = 0;
let capabilityReads = 0;

function firstAnswer(): Response {
  if (mode === "provider-denial") {
    return Response.json(
      { detail: DETAIL },
      { status: 403, headers: { "X-Cloud-Error-Code": "provider_permission_denied" } },
    );
  }
  if (mode === "other-cloud-code") {
    return Response.json(
      { detail: "refused" },
      { status: 403, headers: { "X-Cloud-Error-Code": "some_other_code" } },
    );
  }
  return Response.json({ detail: "Insufficient permissions" }, { status: 403 });
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/mcp/auth/me/capabilities") {
        capabilityReads++;
        return Response.json({
          capabilities: [{ verb: "server:reboot", scope_kind: "tenant", scope_id: null }],
        });
      }
      if (req.method === "POST" && url.pathname === `/mcp${ACTION}`) {
        posts++;
        if (posts === 1 || mode === "provider-denial") return firstAnswer();
        return Response.json({ status: "pending" }, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://localhost:${server.port}`;
});

afterAll(() => {
  void server.stop();
});

beforeEach(() => {
  posts = 0;
  capabilityReads = 0;
});

function client(): HttpClient {
  return new HttpClient({
    baseUrl: base,
    token: "rk_t_good",
    profile: "default",
    onCapabilities: () => Promise.resolve(),
  });
}

test("a cloud provider's policy denial is final: one request and no capability refresh", async () => {
  mode = "provider-denial";
  let caught: unknown = null;
  try {
    await client().post(ACTION);
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeInstanceOf(PermissionError);
  expect((caught as PermissionError).message).toBe(DETAIL);
  expect((caught as PermissionError).exitCode).toBe(EXIT.DENIED);
  expect(posts).toBe(1);
  expect(capabilityReads).toBe(0);
});

test("a Reoclo permission denial on the same endpoint still refreshes and retries once", async () => {
  mode = "reoclo-denial";
  const res = await client().post<{ status: string }>(ACTION);

  expect(res.status).toBe("pending");
  expect(posts).toBe(2);
  expect(capabilityReads).toBe(1);
});

test("a 403 with another cloud error code keeps the self-heal", async () => {
  mode = "other-cloud-code";
  const res = await client().post<{ status: string }>(ACTION);

  expect(res.status).toBe("pending");
  expect(posts).toBe(2);
  expect(capabilityReads).toBe(1);
});
