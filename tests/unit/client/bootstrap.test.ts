import { expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bootstrap, defaultStreamsUrl, isEnvCredential, requireTenantId } from "../../../src/client/bootstrap";
import { getSlice, setActiveOrg, writeSlice } from "../../../src/completion/cache";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "boot-"));
  process.env.REOCLO_CONFIG_DIR = tmp;
  delete process.env.REOCLO_API_KEY;
  delete process.env.REOCLO_AUTOMATION_KEY;
  delete process.env.REOCLO_MACHINE_TOKEN;
  delete process.env.REOCLO_PROFILE;
  delete process.env.REOCLO_ORG;
  delete process.env.REOCLO_API_URL;
  delete process.env.REOCLO_STREAMS_URL;
});
afterEach(() => {
  delete process.env.REOCLO_CONFIG_DIR;
  delete process.env.REOCLO_API_URL;
  delete process.env.REOCLO_STREAMS_URL;
});

test("bootstrap throws with exitCode 3 when no auth source", async () => {
  let caught: unknown = null;
  try {
    await bootstrap();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { exitCode?: number }).exitCode).toBe(3);
});

test("bootstrap honors --token flag (programmatic; OAuth bearer or test token)", async () => {
  const ctx = await bootstrap({ token: "oauth-access-token" });
  expect(ctx.token).toBe("oauth-access-token");
  expect(ctx.tokenType).toBe("tenant");
  expect(ctx.api).toBe("https://api.reoclo.com");
});

test("bootstrap auto-detects automation key by prefix", async () => {
  const ctx = await bootstrap({ token: "rk_a_robot" });
  expect(ctx.tokenType).toBe("automation");
});

test("bootstrap auto-detects rca_ automation key by prefix", async () => {
  const ctx = await bootstrap({ token: "rca_robot" });
  expect(ctx.tokenType).toBe("automation");
});

test("REOCLO_API_KEY env is no longer respected (tenant integration keys retired)", async () => {
  process.env.REOCLO_API_KEY = "rk_t_legacy";
  let caught: unknown = null;
  try {
    await bootstrap();
  } catch (e) {
    caught = e;
  }
  delete process.env.REOCLO_API_KEY;
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { exitCode?: number }).exitCode).toBe(3);
});

test("hint is printed when REOCLO_API_KEY is set but no credential resolves", async () => {
  process.env.REOCLO_API_KEY = "rk_t_legacy";
  const writes: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: unknown): boolean => { writes.push(String(chunk)); return true; };
  let caught: unknown = null;
  try {
    await bootstrap();
  } catch (e) {
    caught = e;
  } finally {
    process.stderr.write = orig;
    delete process.env.REOCLO_API_KEY;
  }
  expect((caught as { exitCode?: number }).exitCode).toBe(3);
  expect(writes.join("")).toContain("REOCLO_API_KEY is not read by the CLI");
});

test("no hint when REOCLO_API_KEY is unset and no credential resolves", async () => {
  const writes: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: unknown): boolean => { writes.push(String(chunk)); return true; };
  try {
    await bootstrap();
  } catch {
    // expected exit 3
  } finally {
    process.stderr.write = orig;
  }
  expect(writes.join("")).not.toContain("REOCLO_API_KEY is not read");
});

test("REOCLO_AUTOMATION_KEY env is still respected", async () => {
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  try {
    const ctx = await bootstrap();
    expect(ctx.token).toBe("rca_ciauto");
    expect(ctx.tokenType).toBe("automation");
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

test("a committed .reoclo is never read under an automation key (CI stays safe)", async () => {
  // A malformed .reoclo would throw if it were ever parsed — proving the file
  // is fully inert under automation-key auth, never breaking CI.
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), "{ this is : not json");
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  try {
    const ctx = await bootstrap();
    expect(ctx.token).toBe("rca_ciauto");
    expect(ctx.tokenType).toBe("automation");
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

function seedConfig(dir: string, cfg: object): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify(cfg));
}

function profileRecord(token: string, slug: string) {
  return {
    api_url: "https://api.reoclo.com",
    token,
    token_type: "tenant",
    tenant_id: `t-${slug}`,
    tenant_slug: slug,
    user_email: "dev@example.com",
    saved_at: "2026-01-01T00:00:00Z",
  };
}

test("a .reoclo `profile` binding selects that profile", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: { default: profileRecord("tok-default", "home"), work: profileRecord("tok-work", "work-org") },
  });
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), JSON.stringify({ profile: "work" }));
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  try {
    const ctx = await bootstrap();
    expect(ctx.profileName).toBe("work");
    expect(ctx.token).toBe("tok-work");
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
  }
});

test("a .reoclo `profile` that doesn't exist fails loud (exit 3, names the profile)", async () => {
  seedConfig(tmp, { active_profile: "default", profiles: { default: profileRecord("tok", "home") } });
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), JSON.stringify({ profile: "ghost" }));
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  let caught: unknown = null;
  try {
    await bootstrap();
  } catch (e) {
    caught = e;
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
  }
  expect((caught as { exitCode?: number })?.exitCode).toBe(3);
  expect((caught as Error).message).toMatch(/ghost/);
});

test("a .reoclo `profile` is ignored under an automation key", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), JSON.stringify({ profile: "ghost" }));
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  try {
    const ctx = await bootstrap();
    expect(ctx.token).toBe("rca_ciauto");
    expect(ctx.tokenType).toBe("automation");
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

// An automation key is tenant-bound and carries no profile. A leftover profile
// pointing at staging or localhost must not redirect CI traffic to that host.
test("a profile's api_url and streams_url are ignored under an automation key", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: {
        ...profileRecord("tok-default", "home"),
        api_url: "http://localhost:8000",
        streams_url: "http://localhost:8001",
      },
    },
  });
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  try {
    const ctx = await bootstrap();
    expect(ctx.token).toBe("rca_ciauto");
    expect(ctx.api).toBe("https://api.reoclo.com");
    expect(ctx.streamsUrl).toBe("https://streams.reoclo.com");
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

// The counterpart to the test above, and the one that actually constrains the
// rule: suppression is for an *ambient* profile only. A profile the caller
// named must still select its endpoints, or `--profile staging` with a staging
// key silently reaches production.
test("a profile named with --profile still applies under an automation key", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: profileRecord("tok-default", "home"),
      staging: {
        ...profileRecord("tok-staging", "staging-org"),
        api_url: "https://api.reoclo.dev",
        streams_url: "https://streams.reoclo.dev",
      },
    },
  });
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  try {
    const ctx = await bootstrap({ profile: "staging" });
    expect(ctx.token).toBe("rca_ciauto");
    expect(ctx.api).toBe("https://api.reoclo.dev");
    expect(ctx.streamsUrl).toBe("https://streams.reoclo.dev");
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

test("a profile named with $REOCLO_PROFILE still applies under an automation key", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: profileRecord("tok-default", "home"),
      staging: { ...profileRecord("tok-staging", "staging-org"), api_url: "https://api.reoclo.dev" },
    },
  });
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  process.env.REOCLO_PROFILE = "staging";
  try {
    expect((await bootstrap()).api).toBe("https://api.reoclo.dev");
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
    delete process.env.REOCLO_PROFILE;
  }
});

// Documents the escape hatch. Note this one does NOT guard the suppression
// rule: env has always short-circuited ahead of the profile, so it stays green
// with that change reverted.
test("an explicit REOCLO_API_URL still wins under an automation key", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: { default: { ...profileRecord("tok-default", "home"), api_url: "http://localhost:8000" } },
  });
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  process.env.REOCLO_API_URL = "https://api.staging.reoclo.com";
  try {
    expect((await bootstrap()).api).toBe("https://api.staging.reoclo.com");
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

// Regression for the merge-blocker finding: a machine can have BOTH a cached
// `reoclo login` OAuth profile AND REOCLO_AUTOMATION_KEY set. The automation
// key outranks the profile token in the precedence chain above, so it (not
// the profile) is the credential actually in use — and automation keys are
// single-tenant, exempt from the "no organization selected" requirement.
// Before the fix, orgSelectionError read profile.auth_kind directly and
// wrongly rejected this with exit 4.
test("REOCLO_AUTOMATION_KEY exempts the org requirement even with a cached OAuth profile", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: { ...profileRecord("tok-default", "home"), auth_kind: "oauth" },
    },
  });
  process.env.REOCLO_AUTOMATION_KEY = "rca_ciauto";
  try {
    const ctx = await bootstrap();
    expect(ctx.tokenType).toBe("automation");
    expect(ctx.token).toBe("rca_ciauto");
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

// Regression for the credential-bleed finding: a machine can have BOTH a cached
// `reoclo login` OAuth profile (with a PAST access_token_expires_at) AND
// REOCLO_AUTOMATION_KEY set. The automation key outranks the profile token in
// the precedence chain, so it is the credential actually in use, and the
// profile's OAuth refresh must never fire on its behalf: proactively (it would
// swap the automation key for the cached OAuth profile's token, a different
// and possibly cross-tenant credential) or reactively (ctx.refresh must be
// undefined so a 401 surfaces instead of silently swapping).
test("an automation key suppresses the OAuth profile's refresh (proactive + ctx.refresh), even past-expiry", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: {
        ...profileRecord("tok-default", "home"),
        auth_kind: "oauth",
        refresh_token_ref: "keyring:default-refresh",
        access_token_expires_at: "2020-01-01T00:00:00Z", // well past
      },
    },
  });
  process.env.REOCLO_AUTOMATION_KEY = "rca_robot";
  try {
    const ctx = await bootstrap();
    expect(ctx.token).toBe("rca_robot");
    expect(ctx.tokenType).toBe("automation");
    expect(ctx.refresh).toBeUndefined();
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

test("defaultStreamsUrl maps prod api → streams.reoclo.com", () => {
  expect(defaultStreamsUrl("https://api.reoclo.com")).toBe("https://streams.reoclo.com");
  expect(defaultStreamsUrl("https://api.reoclo.com/")).toBe("https://streams.reoclo.com");
});

test("defaultStreamsUrl maps the staging api → streams.reoclo.dev", () => {
  expect(defaultStreamsUrl("https://api.reoclo.dev")).toBe("https://streams.reoclo.dev");
  expect(defaultStreamsUrl("https://api.reoclo.dev/")).toBe("https://streams.reoclo.dev");
});

test("defaultStreamsUrl falls through to the api host for local dev, localhost and self-hosted", () => {
  expect(defaultStreamsUrl("https://api.reoclo.test")).toBe("https://api.reoclo.test");
  expect(defaultStreamsUrl("https://api.example.com")).toBe("https://api.example.com");
  expect(defaultStreamsUrl("http://localhost:8000")).toBe("http://localhost:8000");
  expect(defaultStreamsUrl("https://api.staging.reoclo.com")).toBe(
    "https://api.staging.reoclo.com",
  );
  expect(defaultStreamsUrl("http://localhost:8000/")).toBe("http://localhost:8000");
});

test("bootstrap streamsUrl defaults to streams.reoclo.com for prod api", async () => {
  const ctx = await bootstrap({ token: "oauth-fake" });
  expect(ctx.api).toBe("https://api.reoclo.com");
  expect(ctx.streamsUrl).toBe("https://streams.reoclo.com");
});

test("bootstrap streamsUrl falls back to api when api is dev/localhost", async () => {
  const ctx = await bootstrap({ token: "oauth-fake", api: "http://localhost:8000" });
  expect(ctx.api).toBe("http://localhost:8000");
  expect(ctx.streamsUrl).toBe("http://localhost:8000");
});

test("REOCLO_STREAMS_URL env overrides the default", async () => {
  process.env.REOCLO_STREAMS_URL = "http://localhost:9000";
  const ctx = await bootstrap({ token: "oauth-fake" });
  expect(ctx.streamsUrl).toBe("http://localhost:9000");
});

test("--streams flag wins over env and defaults", async () => {
  process.env.REOCLO_STREAMS_URL = "http://localhost:9000";
  const ctx = await bootstrap({ token: "oauth-fake", streams: "http://localhost:9001" });
  expect(ctx.streamsUrl).toBe("http://localhost:9001");
});

// Light exposure test: no refresh mocking needed. The profile's own slug is
// passed as --org, so the Plan A org requirement is satisfied without a
// tenant-switch probe. access_token_expires_at is comfortably in the future,
// so the proactive refresh added in Task 3 never fires; this only asserts
// that a refreshable oauth profile's refresh callback and expiry are exposed
// on the resolved context for the MCP timer (Task 4) to consume.
test("bootstrap exposes ctx.refresh and ctx.accessTokenExpiresAt for a refreshable oauth profile", async () => {
  const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: {
        ...profileRecord("tok-default", "home"),
        auth_kind: "oauth",
        refresh_token_ref: "keyring:default-refresh",
        access_token_expires_at: futureExpiry,
      },
    },
  });
  const ctx = await bootstrap({ org: "home" });
  expect(typeof ctx.refresh).toBe("function");
  expect(ctx.accessTokenExpiresAt).toBe(futureExpiry);
});

// --- REOCLO_MACHINE_TOKEN (rk_m_* machine-user credential) -----------------
//
// A machine token is, like REOCLO_AUTOMATION_KEY, an opaque env-provided
// credential with no profile of its own — it must suppress the same
// ambient-profile / .reoclo / refresh behavior automation keys do. It is its
// own KeyType ("machine": detectKeyType returns "machine" for rk_m_*), and it
// routes to the full /mcp surface just like "tenant" does (see apiPrefix),
// but tokenType itself must come back "machine", not "tenant" or
// "automation" — that's what lets `reoclo whoami` and command-gating tell a
// machine credential apart from a human OAuth session.

test("REOCLO_MACHINE_TOKEN is ingested and routes to the org surface", async () => {
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_" + "a".repeat(48);
  const ctx = await bootstrap();
  expect(ctx.token).toBe(process.env.REOCLO_MACHINE_TOKEN);
  expect(ctx.tokenType).toBe("machine"); // full /mcp surface, not automation
});

test("REOCLO_MACHINE_TOKEN outranks REOCLO_AUTOMATION_KEY (more specific credential)", async () => {
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  process.env.REOCLO_AUTOMATION_KEY = "rca_auto";
  const ctx = await bootstrap();
  expect(ctx.token).toBe("rk_m_machine");
  expect(ctx.tokenType).toBe("machine");
});

test("--token flag still outranks REOCLO_MACHINE_TOKEN", async () => {
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  const ctx = await bootstrap({ token: "flag-token" });
  expect(ctx.token).toBe("flag-token");
});

test("REOCLO_MACHINE_TOKEN outranks a stored profile", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: { default: profileRecord("tok-default", "home") },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  const ctx = await bootstrap();
  expect(ctx.token).toBe("rk_m_machine");
  // The cross-org leak: a machine token must never borrow the ambient
  // profile's tenant_id. Its own identity (via /auth/me, lazily) answers.
  expect(ctx.tenantId).toBeUndefined();
});

test("a committed .reoclo is never read under REOCLO_MACHINE_TOKEN (ambient credential stays inert)", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), "{ this is : not json");
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  try {
    const ctx = await bootstrap();
    expect(ctx.token).toBe("rk_m_machine");
    expect(ctx.tokenType).toBe("machine");
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
  }
});

// An oauth profile whose backend is an unreachable loopback address: any
// attempt to reach the API (e.g. the tenant-switch probe) fails fast and
// deterministically, with no real network.
function oauthProfileUnreachable(slug: string) {
  return {
    api_url: "http://127.0.0.1:1",
    token: `tok-${slug}`,
    token_type: "tenant",
    auth_kind: "oauth",
    tenant_id: `t-${slug}`,
    tenant_slug: slug,
    user_email: "dev@example.com",
    saved_at: "2026-01-01T00:00:00Z",
  };
}

test("ignoreProjectOrg makes bootstrap skip the .reoclo org (no tenant-switch probe)", async () => {
  seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), JSON.stringify({ org: "other-org" }));
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  try {
    // .reoclo binds "other-org" != profile slug "home". With the org suppressed
    // there is no probe, and no override means NO org: the profile's login
    // org is never reported as this invocation's tenant.
    const ctx = await bootstrap({ orgRequired: false, ignoreProjectOrg: true });
    expect(ctx.tenantId).toBeUndefined();
    expect(ctx.orgSlug).toBeUndefined();
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
  }
});

test("a profile's api_url/streams_url are ignored under REOCLO_MACHINE_TOKEN (ambient profile suppressed)", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: {
        ...profileRecord("tok-default", "home"),
        api_url: "http://localhost:8000",
        streams_url: "http://localhost:8001",
      },
    },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  const ctx = await bootstrap();
  expect(ctx.token).toBe("rk_m_machine");
  expect(ctx.api).toBe("https://api.reoclo.com");
  expect(ctx.streamsUrl).toBe("https://streams.reoclo.com");
});

test("a profile named with --profile still applies its endpoints under REOCLO_MACHINE_TOKEN", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: profileRecord("tok-default", "home"),
      staging: {
        ...profileRecord("tok-staging", "staging-org"),
        api_url: "https://api.reoclo.dev",
        streams_url: "https://streams.reoclo.dev",
      },
    },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  const ctx = await bootstrap({ profile: "staging" });
  expect(ctx.token).toBe("rk_m_machine");
  expect(ctx.api).toBe("https://api.reoclo.dev");
  expect(ctx.streamsUrl).toBe("https://streams.reoclo.dev");
});

test("REOCLO_MACHINE_TOKEN exempts the org requirement even with a cached OAuth profile", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: { ...profileRecord("tok-default", "home"), auth_kind: "oauth" },
    },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  const ctx = await bootstrap();
  expect(ctx.tokenType).toBe("machine");
  expect(ctx.token).toBe("rk_m_machine");
  expect(ctx.tenantId).toBeUndefined();
});

test("a machine token suppresses the OAuth profile's refresh (proactive + ctx.refresh), even past-expiry", async () => {
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: {
        ...profileRecord("tok-default", "home"),
        auth_kind: "oauth",
        refresh_token_ref: "keyring:default-refresh",
        access_token_expires_at: "2020-01-01T00:00:00Z", // well past
      },
    },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  const ctx = await bootstrap();
  expect(ctx.token).toBe("rk_m_machine");
  expect(ctx.refresh).toBeUndefined();
  expect(ctx.tenantId).toBeUndefined();
});

// --- --org honesty under an env credential + an ambient OAuth profile -----
//
// The env-credential "--org does not apply" message used to live INSIDE the
// `!profile || profile.auth_kind !== "oauth"` branch, so it was unreachable
// whenever an ambient OAuth profile happened to be on disk (a very ordinary
// laptop state: `reoclo login` once, then use REOCLO_MACHINE_TOKEN for an
// agent in the same shell). Two things went wrong instead:
//   - a foreign --org slug fell through to the tenant-switch probe and came
//     back exit 5, "not in your granted organizations ... re-run reoclo
//     login" — impossible for a machine token, and contradicts the honest
//     exit-4 message a caller gets with no profile on disk at all.
//   - --org matching the credential's OWN org slug fell into
//     mintTenantSwitchToken, which POSTs the machine token / automation key
//     to the AMBIENT PROFILE's oauth_auth_url as if it were an OAuth access
//     token — the same class of ambient redirect that `profileEndpoints =
//     null` already prevents for the API URL — and failed with an unmapped
//     exit 1.
// Both are fixed by hoisting the env-credential check above the auth_kind
// test, so it always wins before any network probe or token mint. These
// tests assert exit 4 AND zero requests reaching the stub server, proving
// the check fires first.

test("REOCLO_MACHINE_TOKEN + --org (foreign slug) exits 4 even with an ambient OAuth profile on disk, and probes nothing", async () => {
  let requestCount = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requestCount++;
      return Response.json({ memberships: [] });
    },
  });
  seedConfig(tmp, {
    active_profile: "default",
    profiles: { default: { ...profileRecord("tok-default", "home"), auth_kind: "oauth" } },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  process.env.REOCLO_API_URL = `http://localhost:${server.port}`;
  let caught: unknown;
  try {
    await bootstrap({ org: "some-foreign-org" });
  } catch (e) {
    caught = e;
  } finally {
    delete process.env.REOCLO_MACHINE_TOKEN;
    delete process.env.REOCLO_API_URL;
    await server.stop();
  }
  expect((caught as { exitCode?: number })?.exitCode).toBe(4);
  expect((caught as Error).message).toContain("--org does not apply");
  expect(requestCount).toBe(0);
});

test("REOCLO_MACHINE_TOKEN + --org (matching the token's OWN slug) exits 4 without minting a tenant-switch token against the ambient profile's oauth_auth_url", async () => {
  let requestCount = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requestCount++;
      const url = new URL(req.url);
      if (url.pathname === "/mcp/auth/me") {
        // The machine token's OWN identity: a DIFFERENT org than the ambient
        // profile, but matching the --org value below — the exact case that
        // used to reach mintTenantSwitchToken.
        return Response.json({
          id: "u-1",
          email: "m@x",
          tenant_id: "t-machine-own",
          tenant_slug: "machine-org",
          memberships: [{ tenant_id: "t-machine-own", tenant_slug: "machine-org" }],
          roles: [],
        });
      }
      return Response.json({});
    },
  });
  seedConfig(tmp, {
    active_profile: "default",
    profiles: { default: { ...profileRecord("tok-default", "home"), auth_kind: "oauth" } },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  process.env.REOCLO_API_URL = `http://localhost:${server.port}`;
  let caught: unknown;
  try {
    await bootstrap({ org: "machine-org" });
  } catch (e) {
    caught = e;
  } finally {
    delete process.env.REOCLO_MACHINE_TOKEN;
    delete process.env.REOCLO_API_URL;
    await server.stop();
  }
  expect((caught as { exitCode?: number })?.exitCode).toBe(4);
  expect((caught as Error).message).toContain("--org does not apply");
  // The hoisted check must fire before any /auth/me probe or oauth/token mint.
  expect(requestCount).toBe(0);
});

// --- assertEnvCredentialShape (bootstrap integration) ---------------------
//
// Each env variable carries exactly one credential class. This is the exact
// mistake the pre-1.149.2 dashboard copy taught users to make (paste an
// rk_m_ machine token into REOCLO_AUTOMATION_KEY), which used to half-work
// on tenant-surface commands and then fail confusingly on `run`. bootstrap()
// now fails fast, before any network call.

test("REOCLO_AUTOMATION_KEY set to an rk_m_ token rejects with exit 2", async () => {
  process.env.REOCLO_AUTOMATION_KEY = "rk_m_x";
  let caught: unknown = null;
  try {
    await bootstrap();
  } catch (e) {
    caught = e;
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
  expect((caught as { exitCode?: number })?.exitCode).toBe(2);
  expect(String(caught)).toContain("REOCLO_MACHINE_TOKEN");
});

// --- isEnvCredential -----------------------------------------------------
//
// Single source of truth for "is an ambient, env-provided credential
// (REOCLO_MACHINE_TOKEN or REOCLO_AUTOMATION_KEY) in use". Other call sites
// (index.ts's capability-gating + advisory hooks, update-check.ts's CI
// suppression) must go through this helper instead of re-deriving the
// predicate by hand — a bare REOCLO_AUTOMATION_KEY check at one of those
// sites was exactly the drift bug this helper exists to prevent.

test("isEnvCredential is false when neither env var is set", () => {
  expect(isEnvCredential()).toBe(false);
});

test("isEnvCredential is true when REOCLO_AUTOMATION_KEY is set", () => {
  process.env.REOCLO_AUTOMATION_KEY = "rca_x";
  try {
    expect(isEnvCredential()).toBe(true);
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

test("isEnvCredential is true when REOCLO_MACHINE_TOKEN is set", () => {
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_x";
  expect(isEnvCredential()).toBe(true);
});

test("isEnvCredential is true when both env vars are set", () => {
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_x";
  process.env.REOCLO_AUTOMATION_KEY = "rca_x";
  try {
    expect(isEnvCredential()).toBe(true);
  } finally {
    delete process.env.REOCLO_AUTOMATION_KEY;
  }
});

test("without ignoreProjectOrg, the .reoclo org drives a tenant-switch probe (control)", async () => {
  seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
  const projectDir = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(projectDir, ".reoclo"), JSON.stringify({ org: "other-org" }));
  const origCwd = process.cwd();
  const origProjectDir = process.env.REOCLO_PROJECT_DIR as string;
  process.chdir(projectDir);
  // Discovery reads $REOCLO_PROJECT_DIR, not cwd (see preload-env.ts), so the
  // fixture has to be pinned explicitly or it is invisible to bootstrap().
  process.env.REOCLO_PROJECT_DIR = projectDir;
  try {
    // "other-org" != "home" and the profile is oauth, so bootstrap attempts the
    // /auth/me probe against the unreachable api and rejects. This proves the
    // project-file org was NOT ignored when the flag is absent.
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun's .rejects matcher types as void, not a Promise; await is harmless
    await expect(bootstrap({ orgRequired: false })).rejects.toThrow();
  } finally {
    process.chdir(origCwd);
    process.env.REOCLO_PROJECT_DIR = origProjectDir;
  }
});

// --- End-to-end: bootstrap() + requireTenantId() wired through a real request ---
//
// Every other test in this file (and in require-tenant-id.test.ts) exercises
// bootstrap() and requireTenantId() separately, with a stub ctx.client. Only
// this test runs them together against a real HTTP server and inspects the
// actual request path, which is what proves the fix end to end: an env
// credential's tenant-scoped request must carry the CREDENTIAL's own tenant
// (from /auth/me), never the ambient profile's — the cross-org leak this
// task exists to close.
test("a tenant-scoped request under an env credential carries the token's own tenant, not an ambient profile's", async () => {
  let tenantScopedPath: string | undefined;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/mcp/auth/me") {
        return Response.json({
          id: "u-1",
          email: "m@x",
          tenant_id: "t-token-own",
          tenant_slug: "token-org",
          roles: [],
        });
      }
      tenantScopedPath = url.pathname;
      return Response.json({ items: [] });
    },
  });
  // The ambient profile belongs to a DIFFERENT org than the machine token.
  seedConfig(tmp, {
    active_profile: "default",
    profiles: { default: profileRecord("tok-default", "profile-org") },
  });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_machine";
  try {
    const ctx = await bootstrap({ api: `http://localhost:${server.port}` });
    // Lazy: bootstrap() alone never called /auth/me, so the tenant is not yet
    // known — and it must not have been silently filled from the profile.
    expect(ctx.tenantId).toBeUndefined();

    const tid = await requireTenantId(ctx);
    expect(tid).toBe("t-token-own"); // the token's own tenant, not "t-profile-org"

    await ctx.client.get(`/tenants/${tid}/servers/`);
    expect(tenantScopedPath).toBe("/mcp/tenants/t-token-own/servers/");
  } finally {
    delete process.env.REOCLO_MACHINE_TOKEN;
    await server.stop();
  }
});

// --- networkFree: the preAction probe (field report 2026-09-24) -------------
//
// index.ts's preAction hook bootstraps only to learn the token type, and
// requireTenantId documents that it "relies on it being network-free". With an
// org override it was not: the preAction bootstrap ran the /auth/me probe and
// the tenant_switch mint, and the command's own bootstrap ran them again, so
// `groups ls` sent 5 requests where 3 do. On a network that resets
// connections, every extra request is another chance to fail.

test("networkFree: an org override is not probed or minted (no request at all)", async () => {
  // The api is unreachable, so any request would reject. Resolving proves none was sent.
  seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
  const ctx = await bootstrap({ orgRequired: false, org: "other-org", networkFree: true });
  expect(ctx.tokenType).toBe("tenant");
  // The override's tenant is unknown until the command's own bootstrap resolves it.
  expect(ctx.tenantId).toBeUndefined();
});

test("networkFree: without an org override no tenant is reported (no login-org fallback)", async () => {
  seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
  const ctx = await bootstrap({ orgRequired: false, networkFree: true });
  expect(ctx.tenantId).toBeUndefined();
  expect(ctx.orgSlug).toBeUndefined();
  expect(ctx.authKind).toBe("oauth");
});

// Explicit-org policy, the positive half: an override that names the profile's
// OWN login org resolves offline (the token is already bound to it), and the
// context reports both the slug and the tenant id — because the override
// named it, not because it is the login org.
test("an override naming the profile's login org resolves without a request", async () => {
  seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
  const ctx = await bootstrap({ orgRequired: true, org: "home" });
  expect(ctx.tenantId).toBe("t-home");
  expect(ctx.orgSlug).toBe("home");
  expect(ctx.authKind).toBe("oauth");
});

test("an override stamps the completion cache under <profile>/<slug>", async () => {
  process.env.REOCLO_CACHE_DIR = mkdtempSync(join(tmpdir(), "cache-"));
  try {
    seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
    await bootstrap({ orgRequired: true, org: "home" });
    const entry = { id: "s1", value: "s1", name: "s1", desc: "" };
    writeSlice("servers", [entry]);
    setActiveOrg("default", "home");
    expect(getSlice("servers")).toEqual([entry]);
    setActiveOrg("staging", "home");
    expect(getSlice("servers")).toEqual([]);
  } finally {
    delete process.env.REOCLO_CACHE_DIR;
    setActiveOrg(undefined, undefined);
  }
});

test("networkFree: skips the proactive refresh (the command's bootstrap does it)", async () => {
  // Past expiry + a refresh ref with no stored token: a proactive refresh would
  // throw ReauthRequiredError("missing"). Resolving proves it was not attempted.
  seedConfig(tmp, {
    active_profile: "default",
    profiles: {
      default: {
        ...oauthProfileUnreachable("home"),
        refresh_token_ref: "keyring:networkfree-test-missing-refresh",
        oauth_auth_url: "http://127.0.0.1:1",
        access_token_expires_at: "2020-01-01T00:00:00Z",
      },
    },
  });
  const ctx = await bootstrap({ orgRequired: false, networkFree: true });
  expect(ctx.token).toBe("tok-home");
});

test("networkFree: the local --org rules still apply (machine token + --org exits 4)", async () => {
  seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
  process.env.REOCLO_MACHINE_TOKEN = "rk_m_robot";
  try {
    const err = (await bootstrap({ orgRequired: false, org: "other-org", networkFree: true }).catch(
      (e: unknown) => e,
    )) as { exitCode?: number };
    expect(err.exitCode).toBe(4);
  } finally {
    delete process.env.REOCLO_MACHINE_TOKEN;
  }
});

test("networkFree: an override stamps the completion cache by slug even before its tenant is known", async () => {
  // The cache is keyed by org slug, which the override names outright, so the
  // zero-network probe can scope the cache without resolving a tenant id.
  process.env.REOCLO_CACHE_DIR = mkdtempSync(join(tmpdir(), "cache-"));
  try {
    seedConfig(tmp, { active_profile: "default", profiles: { default: oauthProfileUnreachable("home") } });
    await bootstrap({ orgRequired: false, org: "other-org", networkFree: true });
    const entry = { id: "s1", value: "s1", name: "s1", desc: "" };
    writeSlice("servers", [entry]);

    setActiveOrg("default", "other-org");
    expect(getSlice("servers")).toEqual([entry]);
    setActiveOrg("default", "home");
    expect(getSlice("servers")).toEqual([]);
  } finally {
    delete process.env.REOCLO_CACHE_DIR;
    setActiveOrg(undefined, undefined);
  }
});
