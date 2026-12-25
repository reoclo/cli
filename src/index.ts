#!/usr/bin/env bun
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { registerOrg } from "./commands/org";
import { registerProfile } from "./commands/profile";
import { registerKeyring } from "./commands/keyring";
import { registerLogin } from "./commands/login";
import { registerLogout } from "./commands/logout";
import { registerWhoami } from "./commands/whoami";
import { registerServers } from "./commands/servers";
import { registerContainers } from "./commands/containers";
import { registerVolumes } from "./commands/volumes";
import { registerApps } from "./commands/apps";
import { registerDeployments } from "./commands/deployments";
import { registerLogs } from "./commands/logs";
import { registerEnv } from "./commands/env";
import { registerDomains } from "./commands/domains";
import { registerVerifiedDomains } from "./commands/verified-domains";
import { registerDns } from "./commands/dns";
import { registerMonitors } from "./commands/monitors";
import { registerStatusPages } from "./commands/status-pages";
import { registerIncidents } from "./commands/incidents";
import { registerRepos } from "./commands/repos";
import { registerProviders } from "./commands/providers";
import { registerRegistry } from "./commands/registry";
import { registerSchedule } from "./commands/schedule";
import { registerMcp } from "./commands/mcp";
import { currentInstallMethod, registerUpgrade, versionLine } from "./commands/upgrade";
import { registerCompletion } from "./commands/completion";
import { registerExec } from "./commands/exec";
import { registerCheckout } from "./commands/checkout";
import { registerDeploy } from "./commands/deploy";
import { registerShell } from "./commands/shell";
import { registerTunnel } from "./commands/tunnel";
import { registerHosts } from "./commands/hosts";
import { registerVpn } from "./commands/vpn";
import { isHostsdInvocation, runHostsdEntry } from "./hostsd/entry";
import { registerAlerts } from "./commands/alerts";
import { registerFindings } from "./commands/findings";
import { registerSecurity } from "./commands/security";
import { registerChannels } from "./commands/channels";
import { registerAudit } from "./commands/audit";
import { registerDashboard } from "./commands/dashboard";
import { registerInit } from "./commands/init";
import { registerSkills } from "./commands/skills";
import { registerSecrets } from "./commands/secrets";
import { registerRun } from "./commands/run";
import { registerSync } from "./commands/sync";
import { registerApi } from "./commands/api";
import { registerGroups } from "./commands/groups";
import { registerProxy } from "./commands/proxy";
import { registerBuildPools } from "./commands/build-pools";
import { registerFirewalls } from "./commands/firewalls";
import { registerBuilds } from "./commands/builds";
import { registerStorageCredentials } from "./commands/storage-credentials";
import { registerTestPools } from "./commands/test-pools";
import { registerTests } from "./commands/tests";
import { registerTraffic } from "./commands/traffic";
import { registerUp } from "./commands/up";
import {
  bootstrap,
  setGlobalProfileOverride,
  setGlobalOrgOverride,
  isEnvCredential,
} from "./client/bootstrap";
import { automationAllowedCommands, commandSupportedBy } from "./client/routing";
import { setVerbose } from "./client/verbose";
import { maybeSpawnBackgroundRefresh } from "./completion/refresh";
import {
  maybeNotifyUpdate,
  performUpdateCheck,
  readUpdateCache,
  writeUpdateCache,
  updateCheckEnabledFor,
  NOTIFY_THROTTLE_MS,
} from "./client/update-check";
import { filterCommandsByCapability } from "./client/help-filter";
import { ensureCapabilityOrExit, getRequiredCapability } from "./client/command-meta";
import { resolveGatingCapabilities } from "./client/gating";
import { loadConfig } from "./config/store";
import { extractProfileFromArgv, resolveProfileName } from "./config/profile-resolve";
import { readProjectConfig } from "./config/project-config";
import { configAdvisories } from "./config/config-advisory";
import { detectProgramName } from "./lib/program-name";
import { applyVerbAliases } from "./lib/verb-aliases";
import { installSyncStdio } from "./util/sync-stdio";

export const VERSION = pkg.version;

if (import.meta.main) {
  // The root hosts helper dispatches before Commander and before any user config is read.
  if (isHostsdInvocation(process.argv)) await runHostsdEntry(process.argv);
  // Before anything writes: a pipe must be fully written before any process.exit.
  installSyncStdio();
  const PROGRAM_NAME = detectProgramName();
  const program = new Command()
    .name(PROGRAM_NAME)
    .description("Reoclo CLI")
    .version(versionLine(VERSION, currentInstallMethod()))
    .option("-o, --output <fmt>", "output format: text|json|yaml", "text")
    .option("--no-color", "disable ANSI colors")
    .option("--quiet", "suppress non-error output")
    .option("--verbose", "log HTTP requests (tokens redacted)")
    .option(
      "--profile <name>",
      "use a named profile (overrides the active profile and $REOCLO_PROFILE)",
    )
    .option(
      "--org <slug>",
      "run against this organization for one invocation (over $REOCLO_ORG and .reoclo)",
    )
    .option("--no-update-check", "do not check for a newer CLI release on this run");

  registerOrg(program);
  registerProfile(program);
  registerKeyring(program);
  registerLogin(program);
  registerLogout(program);
  registerWhoami(program);
  registerServers(program);
  registerContainers(program);
  registerVolumes(program);
  registerApps(program);
  registerDeployments(program);
  registerLogs(program);
  registerEnv(program);
  registerDomains(program);
  registerVerifiedDomains(program);
  registerMonitors(program);
  registerStatusPages(program);
  registerIncidents(program);
  registerRepos(program);
  registerProviders(program);
  registerRegistry(program);
  registerSchedule(program);
  registerMcp(program);
  registerUpgrade(program);
  registerCompletion(program);
  registerExec(program);
  registerCheckout(program);
  registerDeploy(program);
  registerShell(program);
  registerTunnel(program);
  registerHosts(program);
  registerVpn(program);
  registerAlerts(program);
  registerFindings(program);
  registerSecurity(program);
  registerChannels(program);
  registerAudit(program);
  registerDashboard(program);
  registerInit(program);
  registerSkills(program);
  registerSecrets(program);
  registerRun(program);
  registerSync(program);
  registerApi(program);
  registerGroups(program);
  registerProxy(program);
  registerFirewalls(program);
  registerBuildPools(program);
  registerBuilds(program);
  registerTestPools(program);
  registerStorageCredentials(program);
  registerTests(program);
  registerTraffic(program);
  registerUp(program);
  registerDns(program);

  // Hidden background worker: refresh the cached "latest release" marker by
  // asking GitHub. Spawned detached after normal commands (see postAction); runs
  // before auth and stays silent, so it never blocks or surfaces errors.
  program
    .command("__update-check", { hidden: true })
    .description("internal: refresh the cached latest-version marker")
    .action(async () => {
      await performUpdateCheck();
    });

  // Every collection verb answers to its equivalent spellings ('ls' also as
  // 'list', 'rm' also as 'delete'/'remove'). Must run after every register*()
  // call so it sees the whole tree, and before parse.
  applyVerbAliases(program);

  // Load capabilities for the profile this invocation will actually use, so the
  // visible/gated command set reflects --profile / $REOCLO_PROFILE — not just the
  // config's active profile. The flag is read straight from argv since commander
  // hasn't parsed yet at this point. Best-effort: failure hides all gated
  // commands, which is correct behaviour for unauthenticated users.
  let capabilities: string[] | undefined;
  try {
    const cfg = await loadConfig();
    // A `.reoclo` `profile` binding selects the profile too — so the gated
    // command set matches what bootstrap() will run. Skipped under an ambient
    // env credential (automation key OR machine token; CI/agent), matching
    // bootstrap's "never read .reoclo under an env credential" rule — otherwise
    // an ambient .reoclo profile's `capabilities` could wrongly gate commands
    // for a machine token that bootstrap() itself never binds to that profile.
    const projectProfile = isEnvCredential() ? undefined : readProjectConfig()?.profile;
    const gatingProfile = resolveProfileName({
      flagProfile: extractProfileFromArgv(process.argv),
      envProfile: process.env.REOCLO_PROFILE,
      projectProfile,
      activeProfile: cfg.active_profile,
    });
    capabilities = resolveGatingCapabilities({
      isEnvCredential: isEnvCredential(),
      profileCapabilities: cfg.profiles[gatingProfile]?.capabilities,
    });
  } catch {
    capabilities = undefined;
  }
  filterCommandsByCapability(program, capabilities);

  // Skip preAction for commands that don't need authentication or run before login.
  const PASSTHROUGH_COMMANDS = new Set([
    "login",
    "logout",
    "version",
    "help",
    "completion",
    "__complete", // hidden completion engine — pure cache reads, never authenticates
    "__refresh-completion", // hidden background refresh — must never block on auth
    "__update-check", // hidden release-version probe — no tenant auth, must never block
    "profile", // ls/use/rm operate on local config; no API needed
    "keyring", // status/migrate/export operate on local stores
    "mcp", // bootstrap happens inside the action with proper error handling
    "init", // bootstrap happens inside the action with proper error handling
    "skills", // local install/list against github.com/reoclo/skills; no reoclo auth needed
    "upgrade", // checks get.reoclo.com; no tenant auth needed
    "daemon", // `tunnel daemon …` manages a local process; it must run (launchd, systemd) with or without a login
    "hosts", // `hosts …` edits local hostnames through the tunnel daemon and the root helper; no login needed
    "vpn", // The local daemon owns VPN authentication and enrolment.
  ]);

  // Leaf commands that only talk to the local tunnel daemon, which owns the
  // credentials, or that only write a local file (`tests init`). None needs a login.
  const LOCAL_ONLY_PATHS = new Set([
    "tests init",
    "tunnel status",
    "tunnel up",
    "tunnel down",
    "tunnel rm",
    "tunnel edit",
    "tunnel trust",
    "tunnel untrust",
    "tunnel ca-path",
    "tunnel setup",
    "tunnel approvals",
    "tunnel approve",
    "tunnel deny",
  ]);

  function isPassthrough(actionCommand: Command): boolean {
    const leafName = actionCommand.name();
    const parentName = actionCommand.parent?.name();
    if (parentName && LOCAL_ONLY_PATHS.has(`${parentName} ${leafName}`)) return true;
    // A local route has no server or organization, so adding one needs no login.
    if (
      parentName === "tunnel" &&
      leafName === "add" &&
      actionCommand.opts<{ kind?: string }>().kind === "local"
    )
      return true;
    const topLevel = parentName && parentName !== PROGRAM_NAME ? parentName : leafName;
    return PASSTHROUGH_COMMANDS.has(topLevel);
  }

  program.hook("preAction", async (_thisCommand, actionCommand) => {
    // Capture the global --profile flag so bootstrap() — called with no args in
    // most command actions — honors it (then falls through to $REOCLO_PROFILE,
    // then the active profile). A command-local --profile still wins downstream
    // via opts.profile.
    setGlobalProfileOverride(actionCommand.optsWithGlobals().profile as string | undefined);
    // Same for the global --org flag → per-invocation organization override.
    setGlobalOrgOverride(actionCommand.optsWithGlobals().org as string | undefined);
    // --verbose: log each HTTP request (credentials redacted) to stderr before
    // it is sent, so a request that dies with no response still leaves a trace.
    setVerbose(Boolean(actionCommand.optsWithGlobals().verbose));

    // For nested commands like `apps deploy`, actionCommand is the leaf
    // ("deploy"), and its parent is the group ("apps"). For top-level
    // commands like `whoami`, parent is the root program.
    if (isPassthrough(actionCommand)) return;

    const leafName = actionCommand.name();
    const parentName = actionCommand.parent?.name();
    const commandPath =
      parentName && parentName !== PROGRAM_NAME ? `${parentName} ${leafName}` : leafName;

    // Resolve the auth context (token + key type) without making a network call.
    // networkFree matters under an org override: without it this probe ran the
    // /auth/me lookup and tenant_switch mint, and the command's own bootstrap()
    // ran them again.
    const ctx = await bootstrap({ orgRequired: false, networkFree: true });

    if (!commandSupportedBy(commandPath, ctx.tokenType)) {
      const cmd = commandPath;
      const err = new Error(
        `'${cmd}' requires an organization key. An automation key can only run: ${automationAllowedCommands().join(", ")}.`,
      ) as Error & { exitCode: number };
      err.exitCode = 4;
      throw err;
    }

    const verb = getRequiredCapability(actionCommand);
    if (verb !== null) {
      ensureCapabilityOrExit(capabilities, verb);
    }
  });

  program.hook("postAction", (_thisCommand, actionCommand) => {
    if (isPassthrough(actionCommand)) return;
    maybeSpawnBackgroundRefresh();

    // Advisory auto-update notice: prints at most one stderr line/day pointing at
    // the right upgrade command, and schedules a throttled background re-check.
    // Suppressed in non-interactive / machine-output / CI contexts so it never
    // disrupts scripts or nags automation.
    const enabled = updateCheckEnabledFor(
      program.opts(),
      process.env,
      Boolean(process.stderr.isTTY),
    );
    if (enabled) maybeNotifyUpdate(VERSION);

    // Project-config advisory: at most one throttled stderr line pointing at
    // 'reoclo init'. Gated by the
    // same `enabled` predicate as the update notice above (never read .reoclo
    // under an ambient env credential — automation key or machine token —
    // matching bootstrap's CI/agent rule; a still-broken .reoclo — shouldn't
    // happen after discovery was made graceful — must not crash the
    // postAction hook, so the read is wrapped defensively).
    if (enabled) {
      let pc: ReturnType<typeof readProjectConfig> = null;
      if (!isEnvCredential()) {
        try {
          pc = readProjectConfig();
        } catch {
          pc = null;
        }
      }
      const cache = readUpdateCache();
      const adv = configAdvisories({
        projectConfig: pc,
        now: Date.now(),
        throttleMs: NOTIFY_THROTTLE_MS,
        configNotifiedAt: cache.config_notified_at,
      });
      for (const line of adv.lines) process.stderr.write(`${line}\n`);
      if (adv.lines.length > 0) {
        writeUpdateCache({
          ...readUpdateCache(),
          config_notified_at: adv.configNotifiedAt,
        });
      }
    }
  });

  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    const err = e as { message?: string; hint?: string; exitCode?: number };
    process.stderr.write(`Error: ${err.message ?? String(e)}\n`);
    if (err.hint) process.stderr.write(`  ${err.hint}\n`);
    process.exit(err.exitCode ?? 1);
  }
}
