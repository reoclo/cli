// tests/integration/completion-e2e.test.ts
//
// Automated bash tab-completion e2e in a real pseudo-terminal, through Bun's own
// terminal support (Bun.spawn with `terminal`). Zsh/fish parity is covered by the
// manual test plan at:
//   docs/superpowers/specs/2026-05-19-tab-completion-test-plan.md
//
// The tests spin up an interactive bash session, source the CLI's own bash
// completion shim (with `reoclo` aliased to `bun run src/index.ts`), type a
// partial command followed by TAB, and assert that the terminal output
// contains the expected completions.
//
// Skip conditions (any → all 3 skip cleanly):
//   - Windows, where Bun has no pseudo-terminal
//   - bash not available on PATH

import { expect, test, beforeEach, afterEach } from "bun:test";
import { $ } from "bun";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startFakeGateway, type FakeGateway } from "../helpers/fake-gateway";
import { seedTenantProfile } from "../helpers/seed-profile";

function bashAvailable(): boolean {
  try {
    const r = Bun.spawnSync({ cmd: ["bash", "--version"], stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0;
  } catch {
    return false;
  }
}

const canRun = process.platform !== "win32" && bashAvailable();

let tmp: string;
let gw: FakeGateway;

beforeEach(() => {
  gw = startFakeGateway();
  tmp = mkdtempSync(join(tmpdir(), "reoclo-comp-"));
  process.env.REOCLO_CACHE_DIR = join(tmp, "cache");
  seedTenantProfile({ configDir: tmp, apiUrl: gw.url, token: gw.token });
});

afterEach(() => {
  gw.stop();
});

// Absolute path to the CLI source so the bash shim can call it without
// relying on a built binary on PATH.
const CLI_SRC = join(process.cwd(), "src/index.ts");
const BUN_BIN = process.execPath; // absolute path to the running bun binary

// Printed by bash once the shim is sourced. The marker is assembled by printf, so the
// terminal's echo of the typed command never matches it.
const READY = /__REOCLO_COMPLETION_READY__/;
// Each step starts bun, which can take seconds on a busy machine: wait for the output itself,
// bounded, rather than for a fixed time.
const OUTPUT_WAIT_MS = 20_000;
const TEST_TIMEOUT_MS = 60_000;

async function ptySession(line: string, expected: RegExp, keys = "\t"): Promise<string> {
  // Write a bash completion shim that:
  //   1. defines `reoclo` as a function that delegates to `bun src/index.ts`
  //   2. sources the CLI's own completion script (which registers _reoclo)
  //   3. re-registers the completion function against the `reoclo` shell function
  const shimPath = join(tmp, "reoclo-bash-comp.sh");
  const shim = [
    `# Alias reoclo → bun run src/index.ts for completion e2e`,
    `reoclo() { "${BUN_BIN}" run "${CLI_SRC}" "$@"; }`,
    `export -f reoclo`,
    ``,
    `# Source the CLI's own bash completion shim verbatim.`,
    `# It registers complete -F _reoclo reoclo; _reoclo calls reoclo __complete`,
    `eval "$("${BUN_BIN}" run "${CLI_SRC}" completion bash 2>/dev/null)"`,
  ].join("\n");
  writeFileSync(shimPath, shim);

  let buf = "";
  let waiter: { pattern: RegExp; done: () => void } | undefined;
  const decoder = new TextDecoder();
  const proc = Bun.spawn(["bash", "--norc", "-i"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PS1: "$ ",
      REOCLO_CONFIG_DIR: tmp,
      REOCLO_CACHE_DIR: join(tmp, "cache"),
    },
    terminal: {
      name: "xterm-color",
      cols: 120,
      rows: 30,
      data(_terminal, chunk) {
        buf += decoder.decode(chunk, { stream: true });
        if (waiter?.pattern.test(buf)) waiter.done();
      },
    },
  });
  const terminal = proc.terminal;
  if (terminal === undefined) throw new Error("Bun did not open a terminal for bash");
  // Resolves once the output matches, or after OUTPUT_WAIT_MS so a missing completion fails the
  // assertion with what the terminal did print.
  const until = (pattern: RegExp): Promise<void> =>
    new Promise((resolve) => {
      if (pattern.test(buf)) return resolve();
      const timer = setTimeout(() => {
        waiter = undefined;
        resolve();
      }, OUTPUT_WAIT_MS);
      waiter = {
        pattern,
        done: () => {
          clearTimeout(timer);
          waiter = undefined;
          resolve();
        },
      };
    });

  try {
    terminal.write(`source ${shimPath}; printf '__REOCLO_%s__\\n' COMPLETION_READY\n`);
    await until(READY);
    buf = "";
    terminal.write(line + keys);
    await until(expected);
    return buf;
  } finally {
    proc.kill();
    terminal.close();
  }
}

test.skipIf(!canRun)(
  "bash: `reoclo serv<TAB>` completes to `servers`",
  async () => {
    const out = await ptySession("reoclo serv", /servers/);
    expect(out).toContain("servers");
  },
  TEST_TIMEOUT_MS,
);

test.skipIf(!canRun)(
  "bash: `reoclo exec web-1 --scope <TAB><TAB>` lists the scope enum",
  async () => {
    // Several candidates: bash lists them on the second TAB.
    const out = await ptySession("reoclo exec web-1 --scope ", /host[\s\S]*rootless/, "\t\t");
    expect(out).toMatch(/host[\s\S]*rootless/);
  },
  TEST_TIMEOUT_MS,
);

test.skipIf(!canRun)(
  "bash: `reoclo monitors get <TAB>` completes the monitor's id after the cache is warmed",
  async () => {
    const env = { ...process.env, REOCLO_CONFIG_DIR: tmp, REOCLO_CACHE_DIR: join(tmp, "cache") };
    const created = await $`bun run src/index.ts -o json monitors create --name comp-mon --url https://example.com`
      .env(env)
      .quiet();
    const { id } = JSON.parse(created.stdout.toString()) as { id: string };
    await $`bun run src/index.ts monitors ls`.env(env).quiet();
    // Monitors complete by id, the value `monitors get` takes; the name is only the description.
    const out = await ptySession("reoclo monitors get ", new RegExp(id.replaceAll("-", "\\-")));
    expect(out).toContain(id);
  },
  TEST_TIMEOUT_MS,
);
