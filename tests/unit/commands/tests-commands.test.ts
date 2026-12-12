import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { registerTestPools } from "../../../src/commands/test-pools";
import { registerTests } from "../../../src/commands/tests";
import { triggers } from "../../../src/commands/tests";
import { summarizeTest } from "../../../src/commands/tests-files";
import { parseInputs } from "../../../src/util/test-inputs";
import { parseUnsetKeys, parseVariables } from "../../../src/util/test-vars";

function group(name: string): Command {
  const program = new Command().name("reoclo");
  registerTestPools(program);
  registerTests(program);
  return program.commands.find((c) => c.name() === name)!;
}

const longs = (cmd: Command | undefined): string[] => (cmd?.options ?? []).map((o) => o.long ?? "");
const sub = (name: string, leaf: string): Command | undefined => group(name).commands.find((c) => c.name() === leaf);

async function failure(args: string[]): Promise<{ exitCode?: number; message: string }> {
  const program = new Command().name("reoclo");
  registerTestPools(program);
  registerTests(program);
  const error = (await program.parseAsync(["node", "reoclo", ...args]).catch((e: unknown) => e)) as { exitCode?: number; message: string };
  return error;
}

describe("command surface", () => {
  test("test-pools and tests register their subcommands", () => {
    expect(group("test-pools").commands.map((c) => c.name()).sort()).toEqual(["create", "edit", "get", "ls", "machines", "rm"]);
    expect(group("tests").commands.map((c) => c.name()).sort()).toEqual([
      "cancel", "disable", "enable", "init", "logs", "ls", "rerun", "run", "runs", "show", "validate",
    ]);
  });

  test("pool create and edit take the pool fields and variables, edit also unsets", () => {
    const shared = ["--credential", "--location", "--server-type", "--fallback-type", "--arch", "--image", "--stock-image", "--volume", "--max-machines", "--job-time-limit", "--budget", "--budget-currency", "--var", "--secret", "--storage-credential", "--storage-bucket", "--storage-region", "--storage-prefix", "--cache-retention", "--artifact-retention", "--market", "--registry"];
    for (const leaf of ["create", "edit"]) for (const flag of shared) expect(longs(sub("test-pools", leaf))).toContain(flag);
    for (const flag of ["--unset-var", "--no-storage", "--no-registries"]) expect(longs(sub("test-pools", "edit"))).toContain(flag);
    for (const flag of ["--slug", "--provider"]) expect(longs(sub("test-pools", "create"))).toContain(flag);
  });

  test("pool create takes the mode and servers, edit takes the servers and hides --mode", () => {
    for (const flag of ["--mode", "--server"]) expect(longs(sub("test-pools", "create"))).toContain(flag);
    expect(longs(sub("test-pools", "edit"))).toContain("--server");
    const mode = sub("test-pools", "edit")?.options.find((o) => o.long === "--mode");
    expect(mode?.hidden).toBe(true);
  });

  test("run takes the ref, sha and wait flags, and logs takes job and follow", () => {
    for (const flag of ["--repo", "--ref", "--sha", "--input", "--wait"]) expect(longs(sub("tests", "run"))).toContain(flag);
    for (const flag of ["--job", "--follow"]) expect(longs(sub("tests", "logs"))).toContain(flag);
    expect(longs(sub("tests", "ls"))).toContain("--refresh");
    expect(longs(sub("tests", "validate"))).toContain("--repo");
  });
});

describe("usage errors exit 2 before any request", () => {
  test("a bad test name, sha or state", async () => {
    expect((await failure(["tests", "run", "Bad_Name"])).exitCode).toBe(2);
    expect((await failure(["tests", "run", "unit", "--sha", "xyz"])).exitCode).toBe(2);
    expect((await failure(["tests", "runs", "--state", "sleeping"])).exitCode).toBe(2);
  });

  test("an input without KEY=VALUE or given twice", async () => {
    expect((await failure(["tests", "run", "unit", "--input", "novalue"])).exitCode).toBe(2);
    expect((await failure(["tests", "run", "unit", "--input", "=x"])).exitCode).toBe(2);
    expect((await failure(["tests", "run", "unit", "--input", "a=1", "--input", "a=2"])).message).toBe("input 'a' is given more than once");
  });

  test("out-of-range pool numbers, a bad provider and an empty edit", async () => {
    const base = ["test-pools", "create", "--name", "p", "--credential", "c", "--location", "fsn1", "--server-type", "cx23"];
    expect((await failure([...base, "--max-machines", "51"])).exitCode).toBe(2);
    expect((await failure([...base, "--volume", "10"])).exitCode).toBe(2);
    expect((await failure([...base, "--provider", "gcp"])).exitCode).toBe(2);
    expect((await failure(["test-pools", "edit", "ci"])).message).toBe("no fields to update");
  });

  test("a bad market, and --no-registries with --registry", async () => {
    const base = ["test-pools", "create", "--name", "p", "--credential", "c", "--location", "fsn1", "--server-type", "cx23"];
    expect((await failure([...base, "--market", "preemptible"])).exitCode).toBe(2);
    expect((await failure(["test-pools", "edit", "ci", "--market", "cheap"])).exitCode).toBe(2);
    expect((await failure(["test-pools", "edit", "ci", "--no-registries", "--registry", "ghcr"])).message).toBe(
      "--no-registries cannot be combined with --registry",
    );
  });

  test("out-of-range retention and --no-storage with a storage option", async () => {
    expect((await failure(["test-pools", "edit", "ci", "--cache-retention", "0"])).exitCode).toBe(2);
    expect((await failure(["test-pools", "edit", "ci", "--artifact-retention", "366"])).exitCode).toBe(2);
    expect((await failure(["test-pools", "edit", "ci", "--no-storage", "--storage-bucket", "b"])).message).toBe(
      "--no-storage cannot be combined with the other storage options",
    );
  });
});

describe("always-on pool flags exit 2 before any request", () => {
  const always = ["test-pools", "create", "--name", "p", "--mode", "always-on"];

  test("an always-on pool needs a server, and no more than 50", async () => {
    const none = await failure(always);
    expect(none.exitCode).toBe(2);
    expect(none.message).toBe("at least one --server is required for an always-on pool");
    const many = await failure([...always, ...Array.from({ length: 51 }, (_, i) => ["--server", `s${i}`]).flat()]);
    expect(many.message).toBe("at most 50 --server values");
  });

  test("persistent is the API's word for always-on and takes the same rules", async () => {
    expect((await failure(["test-pools", "create", "--name", "p", "--mode", "persistent"])).message).toBe(
      "at least one --server is required for an always-on pool",
    );
  });

  test("cloud settings and a budget are refused, each flag named", async () => {
    const refused = await failure([...always, "--server", "build-1", "--credential", "c", "--location", "fsn1", "--budget", "5", "--fallback-type", "cx23"]);
    expect(refused.exitCode).toBe(2);
    expect(refused.message).toBe(
      "--credential, --location, --fallback-type, --budget: an always-on pool runs jobs on your own servers and takes no cloud settings or budget",
    );
    expect((await failure([...always, "--server", "build-1", "--provider", "aws"])).message).toContain("--provider:");
  });

  test("an ephemeral pool refuses --server, whether the mode is implied or given", async () => {
    const base = ["test-pools", "create", "--name", "p", "--credential", "c", "--location", "fsn1", "--server-type", "cx23", "--server", "build-1"];
    const message = "--server is for always-on pools; an ephemeral pool creates its machines on demand";
    expect((await failure(base)).message).toBe(message);
    expect((await failure([...base, "--mode", "ephemeral"])).message).toBe(message);
  });

  test("an unknown mode is a usage error", async () => {
    expect((await failure(["test-pools", "create", "--name", "p", "--mode", "sleepy"])).exitCode).toBe(2);
  });

  test("edit cannot change the mode", async () => {
    const error = await failure(["test-pools", "edit", "ci", "--mode", "always-on"]);
    expect(error.exitCode).toBe(2);
    expect(error.message).toBe("a pool's mode is set when it is created and cannot change; create a new pool instead");
  });
});

describe("run inputs", () => {
  test("each --input is a name and a value, the value being everything after the first '='", () => {
    expect(parseInputs([])).toEqual({});
    expect(parseInputs(["room_link=https://x.example/r?id=1", "note=", "eq=="])).toEqual({ room_link: "https://x.example/r?id=1", note: "", eq: "=" });
  });

  test("a key that names an Object property is kept as a plain input", () => {
    expect(Object.entries(parseInputs(["__proto__=1", "constructor=2"]))).toEqual([["__proto__", "1"], ["constructor", "2"]]);
  });
});

describe("pool variables", () => {
  test("--var and --secret become typed inputs", () => {
    expect(parseVariables(["A=1", "B=x=y"], ["TOKEN=s3"])).toEqual([
      { key: "A", value: "1", secret: false },
      { key: "B", value: "x=y", secret: false },
      { key: "TOKEN", value: "s3", secret: true },
    ]);
  });

  test("a missing value separator, a bad or reserved name and a repeated key are usage errors", () => {
    for (const bad of [() => parseVariables(["NOVALUE"], []), () => parseVariables(["1A=x"], []), () => parseVariables(["REOCLO_X=1"], []), () => parseVariables(["A=1"], ["A=2"])]) {
      expect((() => { try { bad(); } catch (e) { return (e as { exitCode?: number }).exitCode; } return undefined; })()).toBe(2);
    }
  });

  test("a key cannot be set and unset together", () => {
    expect(() => parseUnsetKeys(["A"], parseVariables(["A=1"], []))).toThrow("both set and unset");
  });
});

test("summarizeTest names the pool, jobs, steps and triggers", () => {
  const summary = summarizeTest({
    name: "unit",
    pool: "ci",
    on: { manual: true, push: { branches: ["main"] } },
    jobs: [{ key: "a", image: "alpine", needs: [], steps: 2 }, { key: "b", image: "alpine", needs: ["a"], steps: 1 }],
    order: ["a", "b"],
  });
  expect(summary).toBe("pool ci, 2 jobs, 3 steps, on manual and push main");
});

test("summarizeTest lists a pull-request-only file as pull_request, not manual", () => {
  const summary = summarizeTest({
    name: "pr",
    pool: "ci",
    on: { manual: false, push: null, pull_request: { branches: ["main", "release"] } },
    jobs: [{ key: "a", image: "alpine", needs: [], steps: 1 }],
    order: ["a"],
  });
  expect(summary).toBe("pool ci, 1 job, 1 step, on pull_request main release");
});

test("tests ls triggers lists a pull-request-only file as pull_request, and every trigger of a full one", () => {
  const def = (on: unknown) => ({ name: "t", path: "p", sha: "s", validation_error: null, spec: { pool: "ci", on } }) as Parameters<typeof triggers>[0];
  expect(triggers(def({ manual: false, pull_request: { branches: ["main"] } }))).toBe("pull_request main");
  expect(triggers(def({ manual: { inputs: { target: {} } }, push: { branches: ["main"] }, pull_request: { branches: ["dev"] } }))).toBe(
    "manual (inputs target), push main, pull_request dev",
  );
  expect(triggers(def({ push: { branches: ["main"] } }))).toBe("manual, push main");
});

test("summarizeTest lists every trigger with the manual input names", () => {
  const summary = summarizeTest({
    name: "all",
    pool: "ci",
    on: { manual: true, push: { branches: ["main"] }, pull_request: { branches: ["dev"] } },
    inputs: [{ name: "target" }, { name: "verbose" }],
    jobs: [{ key: "a", image: "alpine", needs: [], steps: 1 }],
    order: ["a"],
  });
  expect(summary).toBe("pool ci, 1 job, 1 step, on manual (inputs target verbose) and push main and pull_request dev");
});
