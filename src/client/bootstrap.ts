import { join } from "node:path";
import { loadConfig, saveProfile, type ProfileRecord } from "../config/store";
import { storeForProfile } from "../config/token-store";
import { cacheDir } from "../config/paths";
import { withFileLock } from "../config/file-lock";
import { refreshSession, singleFlightRefresh } from "../auth/refresh";
import { detectKeyType, isAutomationKeyShaped, isMachineTokenShaped, type KeyType } from "./routing";
import { HttpClient } from "./http";
import { refreshAccessToken } from "../auth/oauth-device";
import { canonicalApiUrl, canonicalStreamsUrl, authUrl as defaultAuthUrl } from "../lib/urls";
import { resolveProfileName } from "../config/profile-resolve";
import { resolveOrgOverride, orgSelectionError } from "../config/org-resolve";
import { projectOrgFor, readProjectConfig } from "../config/project-config";
import { setActiveOrg } from "../completion/cache";
import { mintTenantSwitchToken, orgSwitchRefresh } from "../auth/tenant-switch";
import { jwtExpiresAt } from "../auth/renew";
import { applyProactiveRefresh, PROACTIVE_SKEW_MS } from "../auth/proactive";
import { EXIT } from "./exit-codes";
import type { Me } from "./types";

/**
 * Profile name captured from the global `--profile` flag by index.ts's
 * preAction hook. Most command actions call bootstrap() with no args, so this
 * module-level override is how the global flag reaches them. A command-local
 * `--profile` (e.g. on `login` / `mcp`) still wins via `opts.profile`.
 */
let globalProfileOverride: string | undefined;
export function setGlobalProfileOverride(name: string | undefined): void {
  globalProfileOverride = name;
}

/**
 * Organization slug captured from the global `--org` flag by index.ts's
 * preAction hook — the per-invocation org override counterpart to
 * {@link setGlobalProfileOverride}. Reaches bootstrap() the same way.
 */
let globalOrgOverride: string | undefined;
export function setGlobalOrgOverride(slug: string | undefined): void {
  globalOrgOverride = slug;
}

export interface ResolvedContext {
  client: HttpClient;
  profileName: string;
  api: string;
  /**
   * Host for Cloudflare-bypass traffic (interactive terminal WS, large
   * uploads, SSE streams). Defaults to `streams.reoclo.com` for the
   * production API host, and to the same value as {@link api} for any
   * dev / staging / localhost configuration — so local CLI development
   * "just works" against a single backend without an extra flag.
   */
  streamsUrl: string;
  token: string;
  tokenType: KeyType;
  /**
   * Tenant id of the org this invocation targets. Set only when an override
   * (`--org` / $REOCLO_ORG / `.reoclo`) selected one; an OAuth profile's login
   * org is never reported here on its own. Undefined for env credentials until
   * {@link requireTenantId} resolves their org from `/auth/me`.
   */
  tenantId?: string;
  /** Slug of the override that selected this invocation's org, when any. */
  orgSlug?: string;
  /**
   * The profile's auth kind when the profile token is the credential in use.
   * Undefined for `--token`, machine tokens and automation keys, which are
   * org-bound on their own. {@link requireTenantId} uses it to refuse the
   * login-org fallback for OAuth profiles.
   */
  authKind?: "oauth" | "api-key";
  /** Expiry (ISO) of {@link token}, when known: used by the MCP server and
   *  tunnels to schedule proactive refreshes. */
  accessTokenExpiresAt?: string;
  /** True when {@link token} was minted for an org override (tenant_switch).
   *  It is held in memory only, so its expiry comes from the token itself,
   *  never from the stored profile. */
  orgSwitched?: boolean;
  /** Renew {@link token}, returning the fresh token or null on a transient
   *  failure. For a profile token this refreshes it (single-flight + locked +
   *  persisted). For an org-override token it mints a new one for the same org
   *  from a live profile token, so the client never falls back to the login
   *  org. Absent for non-OAuth credentials. */
  refresh?: (currentToken: string) => Promise<string | null>;
}

// Canonical deployment URLs, derived from REOCLO_ROOT_DOMAIN only — NOT the
// per-invocation REOCLO_API_URL / REOCLO_STREAMS_URL overrides (those are
// applied explicitly in the precedence chains below). Keeps the streams-host
// comparison base stable even when --api / REOCLO_API_URL repoints the API.
const PROD_API_URL = canonicalApiUrl();
const PROD_STREAMS_URL = canonicalStreamsUrl();

// Reoclo's hosted environments (production and staging) each serve a streams
// host that bypasses Cloudflare beside their API host.
const HOSTED_ROOTS = ["reoclo.com", "reoclo.dev"] as const;

/**
 * Derive a default streams URL from the API URL. A hosted Reoclo API
 * (`api.reoclo.com`, `api.reoclo.dev`) gets its environment's CF-bypass host;
 * everything else (local dev, localhost, self-hosted) gets the API host itself
 * so a single backend serves both.
 */
export function defaultStreamsUrl(apiUrl: string): string {
  const trimmed = apiUrl.replace(/\/$/, "");
  if (trimmed === PROD_API_URL) return PROD_STREAMS_URL;
  const hosted = HOSTED_ROOTS.find((root) => trimmed === `https://api.${root}`);
  return hosted === undefined ? trimmed : `https://streams.${hosted}`;
}

/** A saved profile's access token, read from where its login stored it. */
async function storedAccessToken(
  profileName: string,
  profile: ProfileRecord,
): Promise<string | undefined> {
  if (profile.token_ref?.startsWith("keyring:")) {
    const store = await storeForProfile(profile, profileName);
    return (await store.get(profileName)) ?? undefined;
  }
  return profile.token ?? undefined;
}

/**
 * Resolve the tenant id for this invocation, lazily.
 *
 * A profile carries its tenant; an env credential (machine token, automation
 * key) does not, and MUST NOT borrow an ambient profile's — sending a machine
 * token down another org's /tenants/{tid} path was a live cross-org leak. So
 * the token's own identity answers, via ONE /auth/me, memoized on the context.
 * Lazy rather than eager because bootstrap() runs twice per command (preAction
 * + action) and preAction relies on it being network-free.
 */
export async function requireTenantId(ctx: ResolvedContext): Promise<string> {
  if (ctx.tenantId) return ctx.tenantId;
  // Explicit-org policy: an OAuth profile with no override has NO org. Its
  // login org must never be resolved from /auth/me on the sly — that is the
  // "falls back to the first membership" leak. Fail exactly as the bootstrap
  // gate does. Env and flag credentials are org-bound on their own and still
  // resolve below.
  const orgErr = orgSelectionError({
    orgRequired: true,
    orgOverride: undefined,
    authKind: ctx.authKind,
  });
  if (orgErr) throw orgErr;
  const me = await ctx.client.get<Me>("/auth/me");
  if (!me.tenant_id) {
    const err = new Error(
      "no tenant resolved from /auth/me: run 'reoclo login', or check the credential",
    ) as Error & { exitCode: number };
    err.exitCode = 3;
    throw err;
  }
  ctx.tenantId = me.tenant_id;
  // Once the credential's OWN org is known, the completion cache must bucket
  // under it (not the no-org bucket, and never an ambient profile's).
  setActiveOrg(ctx.profileName, me.tenant_slug);
  return me.tenant_id;
}

export interface BootstrapOptions {
  token?: string; // --token
  profile?: string; // --profile
  org?: string; // --org (per-invocation organization override)
  /** When true (default) and the credential is an OAuth profile, a command with
   *  no resolved org override (--org / $REOCLO_ORG / .reoclo) fails with exit 4.
   *  Identity-only callers (whoami, org ls/current, init, completion warm, the
   *  preAction probe) pass false. */
  orgRequired?: boolean;
  api?: string; // --api
  streams?: string; // --streams
  /** When true, the HttpClient will send X-Reoclo-Source: mcp on every request. */
  mcpSource?: boolean;
  /** When true, the `.reoclo` project-file org is NOT read into the
   *  per-invocation org override. `init` passes this: it is the command that
   *  rewrites the binding, so a stale or ungranted `.reoclo` org must not block
   *  it. `--org` / `$REOCLO_ORG` are unaffected. */
  ignoreProjectOrg?: boolean;
  /** When true, make no network request: skip the proactive refresh and the
   *  org-override probe + tenant_switch mint, but still run every local check.
   *  index.ts's preAction hook passes this: it needs only the token type, and
   *  the command's own bootstrap() does the network work once. With an
   *  unresolved cross-org override, `tenantId` comes back undefined. */
  networkFree?: boolean;
}

/**
 * True when an ambient, env-provided credential (`REOCLO_MACHINE_TOKEN` or
 * `REOCLO_AUTOMATION_KEY`) is set. Both are opaque, tenant/org-bound
 * credentials with no profile of their own, so every place that decides
 * whether it's safe to read ambient local state on their behalf — `.reoclo`
 * project config, an ambient stored profile, the OAuth refresh cache, the
 * auto-update advisory notices — must treat them identically. `bootstrap()`
 * itself computes this inline (it needs the actual token values, not just the
 * boolean), but every OTHER call site that only needs the yes/no answer
 * (index.ts's capability-gating + advisory hooks, update-check.ts's CI
 * suppression) must go through this helper instead of re-deriving the
 * predicate by hand — a bare `REOCLO_AUTOMATION_KEY` check at one of those
 * sites is exactly the drift bug this helper exists to prevent.
 */
export function isEnvCredential(): boolean {
  return Boolean(process.env.REOCLO_MACHINE_TOKEN || process.env.REOCLO_AUTOMATION_KEY);
}

/**
 * Each env variable carries exactly one credential class. An rk_m_ in
 * REOCLO_AUTOMATION_KEY half-works on tenant commands and then fails on
 * `run` in confusing ways (the pre-1.149.2 dashboard even instructed it),
 * so a mismatch fails fast, naming the variable to use instead.
 */
export function assertEnvCredentialShape(
  envMachine: string | undefined,
  envAuto: string | undefined,
): void {
  if (envMachine && !isMachineTokenShaped(envMachine)) {
    const err = new Error(
      "REOCLO_MACHINE_TOKEN must hold a machine user token (rk_m_). " +
        "For an automation key, set REOCLO_AUTOMATION_KEY instead.",
    ) as Error & { exitCode: number };
    err.exitCode = EXIT.MISUSE;
    throw err;
  }
  if (envAuto && !isAutomationKeyShaped(envAuto)) {
    const err = new Error(
      "REOCLO_AUTOMATION_KEY must hold an automation key (rca_). " +
        "For a machine user token (rk_m_), set REOCLO_MACHINE_TOKEN instead.",
    ) as Error & { exitCode: number };
    err.exitCode = EXIT.MISUSE;
    throw err;
  }
}

export async function bootstrap(opts: BootstrapOptions = {}): Promise<ResolvedContext> {
  // Precedence:
  //   1. --token flag                (programmatic; used by automation harness + tests)
  //   2. REOCLO_MACHINE_TOKEN env    (agent/machine-user credential, rk_m_*: org-scoped,
  //                                   full /mcp surface, no expiry — the more specific
  //                                   of the two env credentials)
  //   3. REOCLO_AUTOMATION_KEY env   (CI/CD with rca_* automation keys)
  //   4. ~/.reoclo/config.json active profile (populated by `reoclo login` OAuth)
  //
  // The legacy `REOCLO_API_KEY` env (tenant integration keys, rk_t_*) is no
  // longer honored — those keys are retired in favour of OAuth device flow.
  // If it's set and no credential resolves below, a stderr hint points the
  // caller at REOCLO_AUTOMATION_KEY instead.
  const flagToken = opts.token;
  const envMachine = process.env.REOCLO_MACHINE_TOKEN;
  const envAuto = process.env.REOCLO_AUTOMATION_KEY;
  // A mis-set variable is a misconfiguration wherever it sits in the
  // precedence chain — checked even when --token outranks both env vars,
  // so a stray malformed credential never goes unnoticed.
  assertEnvCredentialShape(envMachine, envAuto);
  // Both env vars are opaque, ambient, env-provided credentials with no profile
  // of their own — everywhere below that gates .reoclo/profile/refresh behavior
  // on "is an env credential in use", either one must trigger it identically.
  // Only the token-selection precedence and any user-facing message need to
  // tell the two apart.
  const envCredential = envMachine ?? envAuto;

  // `.reoclo` is ambient, committed repo config: consult it only for interactive
  // (non-env-credential) use, so under automation-key/machine-token CI it's
  // never even read and a malformed file never throws. It can pin the profile
  // (below --profile / $REOCLO_PROFILE) and, further down, the org.
  const projectConfig = envCredential ? null : readProjectConfig();

  const cfg = await loadConfig();
  const profileName = resolveProfileName({
    flagProfile: opts.profile ?? globalProfileOverride,
    envProfile: process.env.REOCLO_PROFILE,
    projectProfile: projectConfig?.profile,
    activeProfile: cfg.active_profile,
  });
  const profile = cfg.profiles[profileName];

  // Fail loud when `.reoclo` pins a profile that doesn't exist locally, rather
  // than surfacing a confusing "not authenticated" below.
  if (projectConfig?.profile && profileName === projectConfig.profile && !profile) {
    const err = new Error(
      `.reoclo selects profile '${projectConfig.profile}', but it doesn't exist: ` +
        `run 'reoclo login --profile ${projectConfig.profile}'`,
    ) as Error & { exitCode: number };
    err.exitCode = 3;
    throw err;
  }

  let token: string | undefined;
  if (flagToken) {
    token = flagToken;
  } else if (envMachine) {
    token = envMachine;
  } else if (envAuto) {
    token = envAuto;
  } else if (profile) {
    token = await storedAccessToken(profileName, profile);
  }

  // Build the OAuth refresh callback up front so it's available to BOTH the
  // org-override probe below and the final client. It refreshes + persists the
  // PROFILE's token; the final client only attaches it when we haven't minted a
  // separate org-override token (see orgRefreshCallback).
  //
  // profileRefreshCallback refreshes the PROFILE's OAuth token, so it must be
  // suppressed when a --token / automation key / machine token is the
  // credential actually in use (they outrank the profile token in the
  // precedence chain above). Otherwise the proactive or reactive refresh would
  // swap in an ambient profile's token behind the caller's back: wrong
  // credential, possibly a different tenant.
  let profileRefreshCallback: ((failedToken: string) => Promise<string | null>) | undefined;
  if (
    !flagToken &&
    !envCredential &&
    profile?.auth_kind === "oauth" &&
    (profile.refresh_token_ref || profile.refresh_token)
  ) {
    const capturedProfileName = profileName;
    const capturedProfile = profile;
    const lockPath = join(cacheDir(), "locks", `${capturedProfileName}.refresh.lock`);
    // Refresh is serialized cross-process (file lock) and in-process
    // (single-flight) so concurrent agents/commands never both spend a rotating
    // refresh token. refreshSession resolves the key, persists rotated tokens,
    // returns null on transient failures, and throws ReauthRequiredError when a
    // re-login is genuinely required (which HttpClient surfaces to the user).
    profileRefreshCallback = (failedToken: string): Promise<string | null> =>
      singleFlightRefresh(capturedProfileName, async () => {
        const store = await storeForProfile(capturedProfile, capturedProfileName);
        return refreshSession({
          store,
          profileName: capturedProfileName,
          refreshTokenRef: capturedProfile.refresh_token_ref ?? undefined,
          failedToken,
          authUrl: capturedProfile.oauth_auth_url ?? defaultAuthUrl(),
          clientId: capturedProfile.oauth_client_id ?? "reoclo-cli",
          tenantId: capturedProfile.tenant_id,
          refreshFn: refreshAccessToken,
          withLock: (fn) => withFileLock(lockPath, fn),
          onExpiry: async (expiresAt) => {
            const updatedCfg = await loadConfig();
            const existingProfile = updatedCfg.profiles[capturedProfileName];
            if (existingProfile) {
              await saveProfile(capturedProfileName, {
                ...existingProfile,
                access_token_expires_at: expiresAt,
              });
            }
          },
        });
      });
  }

  // The access token can be gone while the refresh token survives (its keyring
  // entry deleted on its own). Recover with the refresh token instead of asking
  // for a new login; a missing refresh token throws ReauthRequiredError. This
  // runs under networkFree too: without a token there is nothing to classify.
  let recoveredByRefresh = false;
  if (!token && profileRefreshCallback) {
    token = (await profileRefreshCallback("")) ?? undefined;
    recoveredByRefresh = token !== undefined;
  }

  if (!token) {
    if (process.env.REOCLO_API_KEY) {
      process.stderr.write(
        "REOCLO_API_KEY is not read by the CLI; set REOCLO_AUTOMATION_KEY (CI) or " +
          "REOCLO_MACHINE_TOKEN (agents) instead.\n",
      );
    }
    const err = new Error("not authenticated: run 'reoclo login'") as Error & { exitCode: number };
    err.exitCode = 3;
    throw err;
  }

  // An automation key or machine token is tenant-bound and carries no profile
  // of its own. Under either, an *ambient* profile (the saved `active_profile`)
  // must not redirect CI/agent traffic to whatever host it happens to point
  // at. `.reoclo` is suppressed above for the same reason.
  //
  // A profile the caller *named* is a different thing, and must still apply.
  // `reoclo --profile staging run -- ./verify.sh` with a staging key has to
  // reach staging: nulling it here would send that key to production, which
  // both fails with an opaque 401 and sends the key to a host the caller never
  // asked for. That matters most for a self-hosted install, where the default
  // is Reoclo's own SaaS endpoint.
  //
  // `REOCLO_API_URL` / `REOCLO_STREAMS_URL` remain the only other override. No
  // CLI flag can do it, because `--api` is command-local to `login`,
  // and an automation key/machine token cannot run it.
  const profileWasNamed = Boolean(
    opts.profile ?? globalProfileOverride ?? process.env.REOCLO_PROFILE,
  );
  const profileEndpoints = envCredential && !profileWasNamed ? null : profile;

  const api = opts.api ?? process.env.REOCLO_API_URL ?? profileEndpoints?.api_url ?? PROD_API_URL;
  const streamsUrl =
    opts.streams ??
    process.env.REOCLO_STREAMS_URL ??
    profileEndpoints?.streams_url ??
    defaultStreamsUrl(api);

  // Per-invocation organization override (`--org` / $REOCLO_ORG / `.reoclo`).
  // Resolves the target org slug -> tenant_id via /auth/me, then mints a token
  // scoped to it through the OAuth tenant_switch grant — in-memory only, never
  // persisted, so parallel agents / CI never clobber a stored org. When the
  // override names the profile's own login org no mint is needed and the
  // tenant comes from the profile — because the override named it. With no
  // override there is NO tenant: the login org is never an implicit target.
  // The `.reoclo` project file is consulted only for OAuth profiles (and ranks
  // below the flag/env), so it stays inert under automation-key CI. A legacy
  // api-key profile is single-tenant (its token is bound to the one org it
  // was minted for), so its profile tenant IS the credential's org and is
  // kept, exactly as an automation key resolves its own org.
  let tenantId: string | undefined =
    !envCredential && !flagToken && profile && profile.auth_kind !== "oauth"
      ? profile.tenant_id
      : undefined;
  let effectiveToken = token;
  let orgSwitched = false;
  let orgRefreshCallback: ((failedToken: string) => Promise<string | null>) | undefined;

  // Proactive refresh: refresh the profile token BEFORE issuing any request (the
  // org-override probe or the final client) when it's within the skew of
  // expiry, so a long-idle session doesn't eat a 401 round-trip. Reuses the
  // profile's single-flight + locked refresh (never double-spends the rotating
  // token).
  if (!opts.networkFree && !recoveredByRefresh) {
    token = await applyProactiveRefresh(
      token, profile?.access_token_expires_at, profileRefreshCallback, Date.now(), PROACTIVE_SKEW_MS,
    );
  }
  effectiveToken = token;

  const orgOverride = resolveOrgOverride({
    flagOrg: opts.org ?? globalOrgOverride,
    envOrg: process.env.REOCLO_ORG,
    projectOrg: opts.ignoreProjectOrg
      ? undefined
      : projectOrgFor(profile?.auth_kind, () => projectConfig?.org ?? null),
  });
  // `profile.auth_kind` reflects whatever profile happens to be on disk, not
  // necessarily the credential actually in use — --token / REOCLO_MACHINE_TOKEN
  // / REOCLO_AUTOMATION_KEY all outrank the profile token (see the precedence
  // chain above). Those credentials are single-tenant, or org-scoped on their
  // own, so when any is set, the profile's auth_kind must not trigger the
  // OAuth-only org requirement. The same value rides on the context so
  // requireTenantId() applies the identical rule later.
  const authKind = flagToken || envCredential ? undefined : profile?.auth_kind;
  const orgErr = orgSelectionError({
    orgRequired: opts.orgRequired ?? true,
    orgOverride,
    authKind,
  });
  if (orgErr) throw orgErr;
  // An env credential (machine token / automation key) is tenant-bound on its
  // own and has no profile of its own to probe or switch — true whether or
  // not an ambient OAuth profile happens to be sitting on disk. This check
  // MUST run before any network probe or token mint below: an ambient
  // profile's auth_kind must never decide what happens to a credential that
  // isn't the profile's, and the env credential must never be POSTed to
  // whatever host the ambient profile's oauth_auth_url happens to name — the
  // same class of ambient redirect that `profileEndpoints = null` already
  // prevents for the API URL. Previously this lived inside the `!profile ||
  // profile.auth_kind !== "oauth"` branch below, so it was unreachable
  // whenever an ambient OAuth profile existed: a foreign --org fell through
  // to the probe and came back exit 5 ("re-run reoclo login" — impossible for
  // a machine token), and the credential's own org slug fell into
  // mintTenantSwitchToken, sending the env credential to the ambient
  // profile's oauth_auth_url and failing with an unmapped exit 1.
  if (envCredential && orgOverride) {
    const err = new Error(
      "--org does not apply: an automation key or machine token is bound to one organization already",
    ) as Error & { exitCode: number };
    err.exitCode = 4;
    throw err;
  }
  if (orgOverride && orgOverride !== profile?.tenant_slug) {
    if (!profile || profile.auth_kind !== "oauth") {
      const err = new Error(
        "--org / $REOCLO_ORG requires an OAuth profile: run 'reoclo login'",
      ) as Error & { exitCode: number };
      err.exitCode = 4;
      throw err;
    }
    if (opts.networkFree) {
      // Resolving the override needs the network. Leave it to the command's
      // own bootstrap(), and do not report the profile's tenant as this
      // invocation's: the override points somewhere else.
      tenantId = undefined;
    } else {
      // The probe reuses the profile's refresh callback so a stale-but-refreshable
      // token transparently refreshes here, matching the non-override path.
      const probe = new HttpClient({
        baseUrl: api,
        token,
        profile: envCredential ? undefined : profileName,
        refreshToken: profileRefreshCallback,
      });
      const me = await probe.get<Me>("/auth/me");
      const target = (me.memberships ?? []).find((m) => m.tenant_slug === orgOverride);
      if (!target) {
        const granted = (me.memberships ?? []).map((m) => m.tenant_slug).join(", ") || "(none)";
        const err = new Error(
          `org '${orgOverride}' is not in your granted organizations.\n` +
            `Granted: ${granted}\nRe-run 'reoclo login' to expand the consent.`,
        ) as Error & { exitCode: number };
        err.exitCode = 5;
        throw err;
      }
      tenantId = target.tenant_id;
      // Only mint a fresh token when actually crossing org boundaries — a
      // tenant_switch back to the profile's own org is unnecessary.
      if (target.tenant_id !== profile.tenant_id) {
        const targetTenantId = target.tenant_id;
        const mint = (profileToken: string): Promise<string> =>
          mintTenantSwitchToken({
            authUrl: profile.oauth_auth_url ?? defaultAuthUrl(),
            clientId: profile.oauth_client_id ?? "reoclo-cli",
            currentAccessToken: profileToken,
            tenantId: targetTenantId,
          });
        effectiveToken = await mint(token);
        orgSwitched = true;
        // The minted token is bound to the override org and comes with no
        // refresh token. The profile's own refresh would re-bind the client to
        // the login org, so renewing means minting again from a live profile
        // token. Without this, MCP servers, tunnels and long commands under
        // --org failed with 401 once the minted token's hour ran out.
        if (profileRefreshCallback) {
          const renew = orgSwitchRefresh({
            readProfileToken: async () => {
              const stored = (await loadConfig()).profiles[profileName];
              return stored ? storedAccessToken(profileName, stored) : undefined;
            },
            readProfileExpiresAt: async () =>
              (await loadConfig()).profiles[profileName]?.access_token_expires_at,
            refreshProfile: profileRefreshCallback,
            mint,
          });
          orgRefreshCallback = (failedToken: string): Promise<string | null> =>
            singleFlightRefresh(`${profileName}@${targetTenantId}`, () => renew(failedToken));
        }
      }
    }
  } else if (orgOverride && profile && !flagToken) {
    // The override names the profile's own login org: the token is already
    // bound to it, so no probe or mint is needed and the tenant is known
    // offline. Only an override gets here — never a bare profile.
    tenantId = profile.tenant_id;
  }

  // Scope the completion cache to the org the override named, so opportunistic
  // cache writes from this command land under that org — never leaking into
  // another org's completions. The key is the slug, known even to the
  // zero-network probe. With no override this selects the no-org bucket; an
  // env credential moves to its own org once requireTenantId() resolves it.
  setActiveOrg(profileName, orgOverride);

  const refresh = orgSwitched ? orgRefreshCallback : profileRefreshCallback;
  const client = new HttpClient({
    baseUrl: api,
    token: effectiveToken,
    profile: envCredential ? undefined : profileName,
    refreshToken: refresh,
    mcpSource: opts.mcpSource,
  });

  return {
    client,
    profileName,
    api,
    streamsUrl,
    token: effectiveToken,
    tokenType: detectKeyType(effectiveToken),
    tenantId,
    orgSlug: orgOverride,
    authKind,
    accessTokenExpiresAt: orgSwitched
      ? jwtExpiresAt(effectiveToken)
      : profile?.access_token_expires_at,
    orgSwitched,
    refresh,
  };
}
