// `factory-build <role> --input <key> [--patch <key>]` (add-build-roles task 2.10; gates-only in
// add-build-loop task 3.11) and `factory-build build --change <id> --task <id>`, as the cloud's
// Build state runs it (add-build-loop task 4.1), with a fake role runner,
// fake gates and install, a temp git remote and an FsStore.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { BuildOutcome, GatesResult, ImplementationResult, TestResult } from "@ceh/factory-artifacts";
import { runGates, type RunGatesOptions } from "@ceh/factory-gates";
import { AttemptFailed, type Recorder, type Role, type RunRole, type WorkItem } from "@ceh/factory-roles";
import { TargetConfigError, type Target } from "@ceh/factory-target";
import { testTarget } from "@ceh/factory-target/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILD_EXIT, BuildInput, DesignCheckInput, FACTORY_CREDENTIALS, runBuild, type BuildDeps } from "../src/build.ts";
import { FsStore, type ArtifactStore } from "../src/store.ts";
import { makeWorktree, removeWorktree, TARGET_GATES } from "../../gates/test/helpers/worktree.ts";

const CHANGE_ID = "add-sample";
const SOURCE = "app/domain/src/word.ts";
const TEST = "app/domain/test/word.test.ts";
const STUB = "app/domain/src/lemma.ts";
const CONTRACT = "app/contracts/src/browse.ts";
const TOKEN = `oauth-token-${randomUUID()}`;
const PREFIX = (role: string) => `work-items/${CHANGE_ID}/tasks/1.1/${role}/1`;
const INPUT_KEY = (role: string) => `${PREFIX(role)}/input.json`;

const IMPLEMENTED: ImplementationResult = { summary: "Counted the words.", notes: "" };
const TESTED: TestResult = { tests: [{ file: TEST, scenario: "Words are counted" }], stubs: [STUB], alreadyPassing: [], notes: "" };

function role(name: string, overrides: Partial<Role> = {}): Role {
  const testAuthor = name === "test-author";
  return {
    name,
    model: "claude-sonnet-5-5",
    effort: "low",
    runsIn: "build",
    tools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"],
    allow: ["Read", "Bash(pnpm exec vitest run:*)"],
    writable: testAuthor ? ["app/*/test/**", "app/e2e/**", "{taskStubs}"] : ["app/*/src/**", "!app/contracts/**"],
    skills: [],
    maxTurns: 5,
    maxBudgetUsd: 0.1,
    resultSchema: testAuthor ? "test-result" : "implementation-result",
    authMode: "subscription",
    prompt: `You are the ${name}.`,
    schema: testAuthor ? TestResult : ImplementationResult,
    ...overrides,
  };
}

const ROLES: Record<string, Role> = {
  implementer: role("implementer"),
  "test-author": role("test-author"),
  "proposal-author": role("proposal-author", { runsIn: "worker", tools: ["Read"], allow: ["Read"] }),
};

const TARGET = testTarget();

let work: string;
let remote: string;
let base: string;
let storeRoot: string;
let store: FsStore;
let home: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function message(type: "init" | "result"): SDKMessage {
  return (type === "init"
    ? { type: "system", subtype: "init", apiKeySource: "none", session_id: "s", uuid: randomUUID() }
    : { type: "result", subtype: "success", total_cost_usd: 0.01, session_id: "s", uuid: randomUUID() }) as unknown as SDKMessage;
}

interface Fake {
  deps: BuildDeps;
  runners: { container: "worker" | "build" }[];
  sessions: { role: Role; item: WorkItem; head: string }[];
  gates: RunGatesOptions[];
  installs: string[];
  installCommands: string[];
  /** The target each role was loaded for. */
  roleTargets: string[];
  out: string[];
  err: string[];
  reads: string[];
}

interface FakeOptions {
  env?: Record<string, string | undefined>;
  /** What the session does to the clone. */
  act?: (worktree: string) => void;
  /** The session's outcome: its result, or an error to throw. */
  outcome?: unknown;
  gatesPass?: boolean;
  /** The target the image holds; defaults to the test target. */
  target?: Target;
  /** Run the real install, the target's command, in place of the recording one. */
  realInstall?: boolean;
  /** Replaces the patch step, to make it fail. */
  makePatch?: BuildDeps["makePatch"];
}

function fake(options: FakeOptions = {}): Fake {
  const runners: Fake["runners"] = [];
  const sessions: Fake["sessions"] = [];
  const gates: Fake["gates"] = [];
  const installs: string[] = [];
  const installCommands: string[] = [];
  const roleTargets: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const reads: string[] = [];
  const counting: ArtifactStore = {
    get: (key) => {
      reads.push(key);
      return store.get(key);
    },
    put: (key, body) => store.put(key, body),
    exists: (key) => store.exists(key),
  };
  const createRunRole = ({ recorder, container }: { recorder: Recorder; container: "worker" | "build" }): RunRole => {
    runners.push({ container });
    return async (sessionRole, item) => {
      sessions.push({ role: sessionRole, item, head: git(item.worktree, "rev-parse", "HEAD") });
      await recorder.record(item.id, sessionRole.name, message("init"));
      options.act?.(item.worktree);
      await recorder.record(item.id, sessionRole.name, message("result"));
      if (options.outcome instanceof Error) throw options.outcome;
      return options.outcome ?? (sessionRole.name === "test-author" ? TESTED : IMPLEMENTED);
    };
  };
  const deps: BuildDeps = {
    env: options.env ?? { FACTORY_CONTAINER: "build", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, HOME: home, PATH: process.env["PATH"] },
    store: counting,
    home,
    createRunRole,
    loadTarget: (name) => (name === TARGET.name ? Promise.resolve(options.target ?? TARGET) : Promise.reject(new TargetConfigError(name, "config", `targets/${name}/target.yaml is missing`))),
    loadRole: (name, target) => {
      roleTargets.push(target.name);
      const found = ROLES[name];
      return found === undefined ? Promise.reject(new Error(`no role ${name}`)) : Promise.resolve(found);
    },
    ...(options.realInstall === true
      ? {}
      : {
          install: (worktree: string, command: string) => {
            installs.push(worktree);
            installCommands.push(command);
            return Promise.resolve();
          },
        }),
    runGates: (gateOptions) => {
      gates.push(gateOptions);
      return Promise.resolve({ mode: gateOptions.mode, changeId: gateOptions.changeId, ...(gateOptions.mode === "base" ? {} : { taskId: gateOptions.task.id }), passed: options.gatesPass ?? true, checks: [] });
    },
    ...(options.makePatch === undefined ? {} : { makePatch: options.makePatch }),
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  return { deps, runners, sessions, gates, installs, installCommands, roleTargets, out, err, reads };
}

function input(overrides: Partial<BuildInput> = {}): BuildInput {
  return {
    target: "vocab",
    changeId: CHANGE_ID,
    branch: CHANGE_ID,
    baseCommit: base,
    cloneUrl: remote,
    task: { id: "1.1", title: "Count the words", dependsOn: [], files: [SOURCE, STUB], scenarios: ["Words are counted"], tests: [TEST], finishes: [] },
    coveredSoFar: ["Words are counted"],
    ...overrides,
  };
}

describe("BuildInput", () => {
  const finding = { severity: "major", location: "app/domain/src/count.ts:3", summary: "Counts the empty list as one.", task: "1.1", kind: "code" } as const;

  it("accepts a fix round's reviewFindings and fixRound", () => {
    const fixRound = { ...input(), reviewFindings: [finding, { ...finding, task: null, kind: "test" }], fixRound: true };
    expect(BuildInput.parse(fixRound)).toEqual(fixRound);
    // Outside a fix round neither is there.
    expect(BuildInput.parse(input())).not.toHaveProperty("reviewFindings");
  });

  it("refuses findings that are not a code review's, and a fixRound that is not true", () => {
    expect(BuildInput.safeParse({ ...input(), reviewFindings: [{ severity: "major", location: "x", summary: "y" }] }).success).toBe(false);
    expect(BuildInput.safeParse({ ...input(), fixRound: false }).success).toBe(false);
  });

  it("accepts at most 3 earlier failures beside the last one, each with a reason", () => {
    const failure = { reason: "red", evidence: "Passes already." };
    const withEarlier = (earlier: unknown) => ({ ...input(), evidence: { ...failure, earlier } });
    const three = withEarlier([failure, failure, failure]);
    expect(BuildInput.parse(three)).toEqual(three);
    // An input written before the field existed.
    expect(BuildInput.parse({ ...input(), evidence: failure }).evidence).toEqual(failure);
    expect(BuildInput.safeParse(withEarlier([failure, failure, failure, failure])).success).toBe(false);
    expect(BuildInput.safeParse(withEarlier([{ ...failure, reason: "" }])).success).toBe(false);
    expect(BuildInput.safeParse(withEarlier([{ ...failure, earlier: [] }])).success).toBe(false);
  });
});

async function build(roleName: string, options: FakeOptions = {}, buildInput: unknown = input()): Promise<Fake & { code: number }> {
  await store.put(INPUT_KEY(roleName), JSON.stringify(buildInput));
  const f = fake(options);
  const code = await runBuild([roleName, "--input", INPUT_KEY(roleName)], f.deps);
  return { ...f, code };
}

async function outcome(roleName: string): Promise<BuildOutcome> {
  return BuildOutcome.parse(JSON.parse(await store.get(`${PREFIX(roleName)}/outcome.json`)));
}

const DEMO_TEST = "app/demo/test/subtract.test.ts";
const DEMO_SCENARIOS = ["Subtracts two numbers", "Refuses non-finite numbers"];

/**
 * One test author attempt at the gates' own fixture, with the real gates. Its task 1.2 is stubbed
 * in `red` and built in `green`.
 */
async function buildDemo(overlay: "red" | "green", options: FakeOptions, overrides: Partial<BuildInput>): Promise<{ written: BuildOutcome; gates: GatesResult }> {
  const fixture = await makeWorktree(overlay);
  try {
    git(work, "rm", "--quiet", "-r", "app/domain");
    cpSync(fixture, work, { recursive: true, filter: (path) => !path.startsWith(join(fixture, "node_modules")) });
    git(work, "add", "--all");
    git(work, "commit", "--quiet", "--message", "the gates' fixture");
    git(work, "push", "--quiet", remote, `HEAD:${CHANGE_ID}`);
    const demo = input({
      changeId: "add-demo",
      baseCommit: git(work, "rev-parse", "HEAD"),
      task: { id: "1.2", title: "Subtract", dependsOn: [], files: ["app/demo/src/subtract.ts"], scenarios: DEMO_SCENARIOS, tests: [DEMO_TEST], finishes: [] },
      coveredSoFar: ["Adds two numbers", ...DEMO_SCENARIOS],
      ...overrides,
    });
    await store.put(INPUT_KEY("test-author"), JSON.stringify(demo));
    const { deps } = fake(options);
    const install = (worktree: string) => {
      cpSync(join(fixture, "node_modules"), join(worktree, "node_modules"), { recursive: true, verbatimSymlinks: true });
      return Promise.resolve();
    };
    expect(await runBuild(["test-author", "--input", INPUT_KEY("test-author")], { ...deps, install, runGates: (gateOptions) => runGates({ ...gateOptions, ...TARGET_GATES }) })).toBe(BUILD_EXIT.ok);
    const written = await outcome("test-author");
    return { written, gates: GatesResult.parse(JSON.parse(await store.get(written.gates ?? ""))) };
  } finally {
    await removeWorktree(fixture);
  }
}

beforeEach(() => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "vocab-build-")));
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  storeRoot = join(tmp, "store");
  home = join(tmp, "home");
  mkdirSync(work);
  mkdirSync(home);
  git(work, "init", "--quiet", "--initial-branch", CHANGE_ID);
  git(work, "config", "user.email", "factory@example.invalid");
  git(work, "config", "user.name", "factory");
  git(work, "config", "commit.gpgsign", "false");
  write(work, ".gitignore", "node_modules/\n");
  write(work, SOURCE, "export const words = 0;\n");
  write(work, TEST, 'it("Scenario: Words are counted", () => {});\n');
  write(work, CONTRACT, "export type Translated = boolean | undefined;\n");
  write(work, "app/domain/src/old.ts", "export const old = true;\n");
  git(work, "add", "--all");
  git(work, "commit", "--quiet", "--message", "base");
  base = git(work, "rev-parse", "HEAD");
  // A later commit on the branch: the build must start from `baseCommit`, not the branch tip.
  write(work, "app/domain/src/later.ts", "export const later = true;\n");
  git(work, "add", "--all");
  git(work, "commit", "--quiet", "--message", "later");
  execFileSync("git", ["clone", "--quiet", "--bare", work, remote]);
  store = new FsStore(storeRoot);
});

afterEach(() => {
  rmSync(dirname(work), { recursive: true, force: true });
});

describe("factory-build", () => {
  it("Scenario: Input for another target is refused", async () => {
    const result = await build("implementer", { env: { FACTORY_CONTAINER: "build", FACTORY_TARGET: "vocab", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, HOME: home } }, input({ target: "other" }));

    expect(result.code).toBe(BUILD_EXIT.invalid);
    expect(result.err.join("")).toContain("target other");
    expect(result.err.join("")).toContain("target vocab");
    // Before cloning, installing or starting a session.
    expect(existsSync(join(home, "work"))).toBe(false);
    expect(result.installs).toEqual([]);
    expect(result.runners).toEqual([]);
    expect(await store.exists(`${PREFIX("implementer")}/outcome.json`)).toBe(false);
  });

  it("refuses an input with no target, or one the image does not hold", async () => {
    const without: Record<string, unknown> = { ...input() };
    delete without["target"];
    expect((await build("implementer", {}, without)).code).toBe(BUILD_EXIT.invalid);
    const unknown = await build("implementer", {}, input({ target: "nosuch" }));
    expect(unknown.code).toBe(BUILD_EXIT.invalid);
    expect(unknown.err.join("")).toContain("nosuch");
    expect(existsSync(join(home, "work"))).toBe(false);
  });

  it("Scenario: Install runs before the session", async () => {
    // A stand-in pnpm, first on PATH, that records how it was called and what it could see.
    const bin = join(home, "..", "fake-bin");
    const record = join(home, "..", "install.json");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env }))' ${record} "$@"\n`);
    chmodSync(join(bin, "pnpm"), 0o755);
    let installedBeforeSession = false;

    const result = await build("test-author", {
      realInstall: true,
      env: { FACTORY_CONTAINER: "build", FACTORY_TARGET: "vocab", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: `key-${TOKEN}`, HOME: home, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
      act: (worktree) => {
        installedBeforeSession = existsSync(record);
        write(worktree, STUB, "export {};\n");
        write(worktree, TEST, 'it("Scenario: Words are counted", () => { throw new Error("red"); });\n');
      },
    });

    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(installedBeforeSession).toBe(true);
    const ran = JSON.parse(readFileSync(record, "utf8")) as { args: string[]; cwd: string; env: Record<string, string> };
    expect(ran.args).toEqual(["install", "--frozen-lockfile"]);
    expect(ran.cwd).toBe(join(home, "work"));
    // No credential of any kind: neither the model's nor the factory's.
    for (const name of Object.keys(ran.env)) expect(name).not.toMatch(/^(ANTHROPIC_|CLAUDE_|FACTORY_|GH_|GITHUB_|AWS_)/);
    expect(JSON.stringify(ran.env)).not.toContain(TOKEN);

    const written = await outcome("test-author");
    expect(written.outcome).toBe("passed");
    expect(written.installMs).toEqual(expect.any(Number));
    expect(written.installMs).toBeGreaterThanOrEqual(0);
    expect(result.out.join("")).toContain("install: `pnpm install --frozen-lockfile` took");
  });

  it.each(["FACTORY_GITHUB_APP_PRIVATE_KEY", "FACTORY_LEDGER_SECRET"])("Scenario: Build container refuses factory credentials (%s)", async (name) => {
    const value = `secret-value-${randomUUID()}`;
    const result = await build("implementer", { env: { FACTORY_CONTAINER: "build", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, HOME: home, [name]: value } });

    expect(result.code).toBe(BUILD_EXIT.invalid);
    expect(result.err.join("")).toContain(name);
    expect([...result.err, ...result.out].join("")).not.toContain(value);
    // Before reading the input, cloning or starting a session.
    expect(result.reads).toEqual([]);
    expect(existsSync(join(home, "work"))).toBe(false);
    expect(result.runners).toEqual([]);
    expect(await store.exists(`${PREFIX("implementer")}/outcome.json`)).toBe(false);
  });

  it("refuses every other factory credential, even when empty", async () => {
    for (const name of FACTORY_CREDENTIALS) {
      const result = await build("implementer", { env: { FACTORY_CONTAINER: "build", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, [name]: "" } });
      expect(result.code, name).toBe(BUILD_EXIT.invalid);
      expect(result.err.join(""), name).toContain(name);
      expect(result.runners, name).toEqual([]);
    }
  });

  it("runs the implementer from the base commit, then the green gates, and writes a passed outcome next to the input", async () => {
    const result = await build("implementer", {
      act: (worktree) => {
        write(worktree, SOURCE, "export const words = 1;\n");
      },
    });

    expect(result.err.join("")).toBe("");
    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.runners).toEqual([{ container: "build" }]);
    expect(result.installs).toEqual([join(home, "work")]);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.head).toBe(base);
    expect(result.sessions[0]?.item.worktree).toBe(join(home, "work"));
    expect(result.sessions[0]?.item.prompt).toContain("Count the words");

    expect(result.gates).toHaveLength(1);
    expect(result.gates[0]).toMatchObject({
      worktree: join(home, "work"),
      changeId: CHANGE_ID,
      mode: "green",
      task: { id: "1.1", scenarios: ["Words are counted"], coveredSoFar: ["Words are counted"] },
    });
    expect(result.gates[0]?.secrets).toContain(TOKEN);
    // The gates run the target's commands, and the role was loaded for the target.
    expect(result.gates[0]).toMatchObject({ commands: { typecheck: "pnpm typecheck", lint: "pnpm lint", unit: "pnpm exec vitest run", unitTestPath: ["app/", "infra/"] }, coverageTestsDir: ["app", "infra"] });
    expect(result.roleTargets).toEqual(["vocab"]);
    expect(result.installCommands).toEqual(["pnpm install --frozen-lockfile"]);

    expect(await outcome("implementer")).toEqual({
      role: "implementer",
      outcome: "passed",
      roleResult: IMPLEMENTED,
      diffCheck: { passed: true, outside: [] },
      gates: `${PREFIX("implementer")}/gates.json`,
      patch: `${PREFIX("implementer")}/patch.diff`,
      messages: `${PREFIX("implementer")}/messages.jsonl`,
      baseCommit: base,
      installMs: expect.any(Number) as number,
    });
    expect(GatesResult.parse(JSON.parse(await store.get(`${PREFIX("implementer")}/gates.json`)))).toMatchObject({ mode: "green", passed: true });
    expect([...result.out, ...result.err].join("")).not.toContain(TOKEN);
  });

  it("runs the test author with the task's new files as stubs, then the red gates", async () => {
    const result = await build("test-author", {
      act: (worktree) => {
        write(worktree, STUB, "export {};\n");
      },
    });

    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.sessions[0]?.item.taskStubs).toEqual([STUB]);
    expect(result.gates[0]?.mode).toBe("red");
    expect(await outcome("test-author")).toMatchObject({ outcome: "passed", roleResult: TESTED, diffCheck: { passed: true, outside: [] } });
  });

  it("writes a failed outcome when the session fails, with no gates run", async () => {
    const result = await build("implementer", {
      act: (worktree) => {
        write(worktree, SOURCE, "export const words = 9;\n");
      },
      outcome: new AttemptFailed("max-turns", "error_max_turns"),
    });

    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.gates).toEqual([]);
    const written = await outcome("implementer");
    expect(written).toMatchObject({ outcome: "failed", reason: "max-turns", diffCheck: { passed: true, outside: [] } });
    expect(written.gates).toBeUndefined();
    expect(written.roleResult).toBeUndefined();
    expect(await store.exists(`${PREFIX("implementer")}/gates.json`)).toBe(false);
    expect(await store.exists(written.patch)).toBe(true);
    expect(await store.exists(written.messages)).toBe(true);
  });

  it("writes a failed outcome when the diff check fails, with no gates run", async () => {
    const result = await build("implementer", {
      act: (worktree) => {
        write(worktree, TEST, "// rewritten by the implementer\n");
      },
    });

    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.gates).toEqual([]);
    const written = await outcome("implementer");
    expect(written).toMatchObject({ outcome: "failed", reason: "diff-check", diffCheck: { passed: false, outside: [TEST] } });
    expect(written.gates).toBeUndefined();
  });

  it.each([
    ["implementer", "green"],
    ["test-author", "red"],
  ] as const)("writes a failed outcome with reason %s's gate when the gates fail", async (roleName, reason) => {
    const result = await build(roleName, { gatesPass: false });

    expect(result.code).toBe(BUILD_EXIT.ok);
    const written = await outcome(roleName);
    expect(written).toMatchObject({ outcome: "failed", reason, gates: `${PREFIX(roleName)}/gates.json` });
  });

  it("writes a patch that applies cleanly to the base commit", async () => {
    await build("implementer", {
      act: (worktree) => {
        write(worktree, SOURCE, "export const words = 7;\n");
        write(worktree, "app/domain/src/count.ts", "export const count = 7;\n");
        unlinkSync(join(worktree, "app/domain/src/old.ts"));
        write(worktree, "node_modules/.vite/results.json", "{}\n");
      },
    });
    const patch = await store.get((await outcome("implementer")).patch);

    const fresh = join(dirname(work), "fresh");
    execFileSync("git", ["clone", "--quiet", remote, fresh]);
    git(fresh, "checkout", "--quiet", "--detach", base);
    execFileSync("git", ["apply", "--index", "-"], { cwd: fresh, input: patch });
    expect(git(fresh, "diff", "--cached", "--name-status", "--no-renames", base).split("\n").sort()).toEqual([
      "A\tapp/domain/src/count.ts",
      "D\tapp/domain/src/old.ts",
      `M\t${SOURCE}`,
    ]);
    expect(readFileSync(join(fresh, SOURCE), "utf8")).toBe("export const words = 7;\n");
  });

  it("Scenario: Failed patch still records the attempt", async () => {
    const result = await build("implementer", { makePatch: () => Promise.reject(new Error("git diff failed: Out of memory, malloc failed")) });

    expect(result.code).toBe(BUILD_EXIT.ok);
    const written = await outcome("implementer");
    expect(written).toMatchObject({ outcome: "failed", reason: "error", gates: `${PREFIX("implementer")}/gates.json` });
    expect(await store.get(written.patch)).toBe("");
    const jsonl = await store.get(written.messages);
    expect(jsonl.trimEnd().split("\n").map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(["system", "result"]);
    expect(result.err.join("")).toContain("git diff failed: Out of memory, malloc failed");
  });

  it("writes the session's messages to messages.jsonl, one per line", async () => {
    await build("implementer");
    const jsonl = await store.get((await outcome("implementer")).messages);
    expect(jsonl.trimEnd().split("\n").map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(["system", "result"]);
  });

  it("Scenario: Flaky failure re-runs the gates only", async () => {
    // A session's patch, then a gates-only run of it under the next attempt's prefix, in a fresh home.
    await build("implementer", {
      act: (worktree) => {
        write(worktree, SOURCE, "export const words = 2;\n");
      },
    });
    const patchKey = (await outcome("implementer")).patch;
    const rerun = `work-items/${CHANGE_ID}/tasks/1.1/implementer/2`;
    await store.put(`${rerun}/input.json`, JSON.stringify(input()));
    const f = fake();
    const rerunHome = join(dirname(work), "rerun-home");
    mkdirSync(rerunHome);

    const code = await runBuild(["implementer", "--input", `${rerun}/input.json`, "--patch", patchKey], { ...f.deps, home: rerunHome });

    expect(f.err.join("")).toBe("");
    expect(code).toBe(BUILD_EXIT.ok);
    // No session: no runner was even created.
    expect(f.runners).toEqual([]);
    expect(f.sessions).toEqual([]);
    expect(f.installs).toEqual([join(rerunHome, "work")]);
    expect(f.gates).toHaveLength(1);
    expect(f.gates[0]).toMatchObject({ worktree: join(rerunHome, "work"), mode: "green", task: { id: "1.1", coveredSoFar: ["Words are counted"] } });
    expect(readFileSync(join(rerunHome, "work", SOURCE), "utf8")).toBe("export const words = 2;\n");

    expect(BuildOutcome.parse(JSON.parse(await store.get(`${rerun}/outcome.json`)))).toEqual({
      role: "implementer",
      outcome: "passed",
      diffCheck: { passed: true, outside: [] },
      gates: `${rerun}/gates.json`,
      patch: `${rerun}/patch.diff`,
      messages: `${rerun}/messages.jsonl`,
      baseCommit: base,
      installMs: expect.any(Number) as number,
    });
    expect(await store.get(`${rerun}/patch.diff`)).toBe(await store.get(patchKey));
    expect(await store.get(`${rerun}/messages.jsonl`)).toBe("");
  });

  it("Scenario: Patch that no longer applies goes to the implementer", async () => {
    // factory-build's part: a failed outcome instead of a crash. The rest is in factory/orchestrator/test/test-defect.test.ts.
    // The patch creates a file that the commit holds already, and changes another one that would apply.
    const conflicting = [
      `diff --git a/${SOURCE} b/${SOURCE}`,
      `--- a/${SOURCE}`,
      `+++ b/${SOURCE}`,
      "@@ -1 +1 @@",
      "-export const words = 0;",
      "+export const words = 5;",
      "diff --git a/app/domain/src/old.ts b/app/domain/src/old.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/app/domain/src/old.ts",
      "@@ -0,0 +1 @@",
      "+export const old = false;",
      "",
    ].join("\n");
    const prefix = PREFIX("implementer");
    await store.put(INPUT_KEY("implementer"), JSON.stringify(input()));
    await store.put(`${prefix}/earlier.diff`, conflicting);
    const f = fake();

    const code = await runBuild(["implementer", "--input", INPUT_KEY("implementer"), "--patch", `${prefix}/earlier.diff`], f.deps);

    expect(code).toBe(BUILD_EXIT.ok);
    expect(f.gates).toEqual([]);
    expect(f.runners).toEqual([]);
    const written = await outcome("implementer");
    expect(written).toMatchObject({ outcome: "failed", reason: "patch-conflict", diffCheck: { passed: true, outside: [] } });
    expect(written.gates).toBeUndefined();
    expect(await store.get(written.patch)).toBe("");
    // Nothing of the patch is in the clone, not even the part that would apply.
    expect(git(join(home, "work"), "status", "--porcelain")).toBe("");
    expect(f.out.join("")).toContain("patch-conflict");
  });

  it("still crashes on a patch git cannot read", async () => {
    await store.put(INPUT_KEY("implementer"), JSON.stringify(input()));
    await store.put(`${PREFIX("implementer")}/earlier.diff`, "not a patch\n");
    const f = fake();
    expect(await runBuild(["implementer", "--input", INPUT_KEY("implementer"), "--patch", `${PREFIX("implementer")}/earlier.diff`], f.deps)).toBe(BUILD_EXIT.error);
    expect(await store.exists(`${PREFIX("implementer")}/outcome.json`)).toBe(false);
  });

  it("refuses --patch for the test author with exit 2, before cloning", async () => {
    await store.put(INPUT_KEY("test-author"), JSON.stringify(input()));
    await store.put(`${PREFIX("implementer")}/patch.diff`, "");
    const f = fake();

    const code = await runBuild(["test-author", "--input", INPUT_KEY("test-author"), "--patch", `${PREFIX("implementer")}/patch.diff`], f.deps);

    expect(code).toBe(BUILD_EXIT.invalid);
    expect(f.err.join("")).toContain("--patch");
    expect(existsSync(join(home, "work"))).toBe(false);
    expect(await store.exists(`${PREFIX("test-author")}/outcome.json`)).toBe(false);
  });

  it("asks for the worker's runner when FACTORY_CONTAINER is not build", async () => {
    const result = await build("implementer", { env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, HOME: home } });
    expect(result.runners).toEqual([{ container: "worker" }]);
  });

  it("exits 1 with no outcome when the session crashes", async () => {
    const result = await build("implementer", { outcome: new Error("spawn claude ENOENT") });

    expect(result.code).toBe(BUILD_EXIT.error);
    expect(result.err.join("")).toContain("spawn claude ENOENT");
    expect(await store.exists(`${PREFIX("implementer")}/outcome.json`)).toBe(false);
  });

  it("refuses a role that runs in the worker with exit 2, before cloning", async () => {
    const result = await build("proposal-author");
    expect(result.code).toBe(BUILD_EXIT.invalid);
    expect(result.err.join("")).toContain("proposal-author");
    expect(existsSync(join(home, "work"))).toBe(false);
  });

  describe("build --change --task, from the task's next.json", () => {
    const NEXT = `work-items/${CHANGE_ID}/tasks/1.1/next.json`;

    it("runs the session that next.json names, and writes its outcome next to the input", async () => {
      await store.put(INPUT_KEY("implementer"), JSON.stringify(input()));
      await store.put(NEXT, JSON.stringify({ role: "implementer", mode: "session", input: INPUT_KEY("implementer") }));
      const f = fake({
        act: (worktree) => {
          write(worktree, SOURCE, "export const words = 3;\n");
        },
      });

      const code = await runBuild(["build", "--change", CHANGE_ID, "--task", "1.1"], f.deps);

      expect(f.err.join("")).toBe("");
      expect(code).toBe(BUILD_EXIT.ok);
      expect(f.sessions.map((session) => session.role.name)).toEqual(["implementer"]);
      expect(f.reads[0]).toBe(NEXT);
      expect(await outcome("implementer")).toMatchObject({ role: "implementer", outcome: "passed" });
    });

    it("runs only the gates for a gates-only next.json, on its patch", async () => {
      await build("implementer", {
        act: (worktree) => {
          write(worktree, SOURCE, "export const words = 4;\n");
        },
      });
      const patchKey = (await outcome("implementer")).patch;
      const rerun = `work-items/${CHANGE_ID}/tasks/1.1/implementer/2`;
      await store.put(`${rerun}/input.json`, JSON.stringify(input()));
      await store.put(NEXT, JSON.stringify({ role: "implementer", mode: "gates-only", input: `${rerun}/input.json`, patch: patchKey }));
      const f = fake();
      const rerunHome = join(dirname(work), "rerun-home");
      mkdirSync(rerunHome);

      const code = await runBuild(["build", "--change", CHANGE_ID, "--task", "1.1"], { ...f.deps, home: rerunHome });

      expect(f.err.join("")).toBe("");
      expect(code).toBe(BUILD_EXIT.ok);
      expect(f.sessions).toEqual([]);
      expect(f.gates).toHaveLength(1);
      expect(BuildOutcome.parse(JSON.parse(await store.get(`${rerun}/outcome.json`)))).toMatchObject({ role: "implementer", outcome: "passed" });
    });

    it.each([
      ["no --task", ["build", "--change", CHANGE_ID]],
      ["no --change", ["build", "--task", "1.1"]],
      ["--input with --change", ["build", "--change", CHANGE_ID, "--task", "1.1", "--input", INPUT_KEY("implementer")]],
      ["a change id that is not one", ["build", "--change", "../etc", "--task", "1.1"]],
      ["a task id that is not one", ["build", "--change", CHANGE_ID, "--task", "1.1/../x"]],
      ["a task with no next.json", ["build", "--change", CHANGE_ID, "--task", "2.1"]],
    ])("refuses %s with exit 2 and no outcome", async (_label, argv) => {
      await store.put(INPUT_KEY("implementer"), JSON.stringify(input()));
      await store.put(NEXT, JSON.stringify({ role: "implementer", mode: "session", input: INPUT_KEY("implementer") }));
      const f = fake();

      expect(await runBuild(argv, f.deps)).toBe(BUILD_EXIT.invalid);
      expect(f.err.join("")).not.toBe("");
      expect(f.runners).toEqual([]);
      expect(await store.exists(`${PREFIX("implementer")}/outcome.json`)).toBe(false);
    });
  });

  describe("bad input exits 2 with no outcome", () => {
    it.each([
      ["no arguments", []],
      ["no --input", ["implementer"]],
      ["an extra argument", ["implementer", "extra", "--input", INPUT_KEY("implementer")]],
      ["an unknown option", ["implementer", "--input", INPUT_KEY("implementer"), "--force"]],
      ["a missing input key", ["implementer", "--input", `${PREFIX("implementer")}/missing.json`]],
      ["a key with ..", ["implementer", "--input", "work-items/../input.json"]],
    ])("%s", async (_label, argv) => {
      await store.put(INPUT_KEY("implementer"), JSON.stringify(input()));
      const f = fake();
      expect(await runBuild(argv, f.deps)).toBe(BUILD_EXIT.invalid);
      expect(f.err.join("")).not.toBe("");
      expect(f.runners).toEqual([]);
      expect(await store.exists(`${PREFIX("implementer")}/outcome.json`)).toBe(false);
    });

    it.each([
      ["input that is not JSON", "not json"],
      ["input that fails its schema", JSON.stringify({ ...input(), baseCommit: "HEAD" })],
    ])("%s", async (_label, body) => {
      await store.put(INPUT_KEY("implementer"), body);
      const f = fake();
      expect(await runBuild(["implementer", "--input", INPUT_KEY("implementer")], f.deps)).toBe(BUILD_EXIT.invalid);
      expect(f.runners).toEqual([]);
      expect(existsSync(join(home, "work"))).toBe(false);
    });
  });
});

describe("factory-build build --issue <n> --design (add-interim-contracts)", () => {
  const CHECK = `work-items/${CHANGE_ID}/design/check/1`;
  const POINTER = "work-items/design-checks/60/next.json";
  const ARGV = ["build", "--issue", "60", "--design"];
  const checkInput = (overrides: Partial<DesignCheckInput> = {}): DesignCheckInput => ({
    target: "vocab",
    changeId: CHANGE_ID,
    branch: CHANGE_ID,
    baseCommit: base,
    cloneUrl: remote,
    toleratedScenarios: ["Words are counted"],
    ...overrides,
  });
  async function check(options: FakeOptions = {}, body: unknown = checkInput(), argv = ARGV): Promise<Fake & { code: number }> {
    await store.put(`${CHECK}/input.json`, JSON.stringify(body));
    await store.put(POINTER, JSON.stringify({ input: `${CHECK}/input.json` }));
    const f = fake(options);
    return { ...f, code: await runBuild(argv, f.deps) };
  }

  it("runs the base gates on the input's commit with no session, and writes its outcome", async () => {
    // The branch has moved on: the check is still of the input's commit.
    write(work, "later.txt", "later\n");
    git(work, "add", "-A");
    git(work, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "later");
    git(work, "push", "-q", remote, `HEAD:${CHANGE_ID}`);

    const result = await check();

    expect(result.err.join("")).toBe("");
    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.reads[0]).toBe(POINTER);
    expect(result.runners).toEqual([]);
    expect(result.installCommands).toEqual([TARGET.commands.install]);
    expect(result.gates).toEqual([expect.objectContaining({ mode: "base", changeId: CHANGE_ID, toleratedScenarios: ["Words are counted"], secrets: [TOKEN], worktree: join(home, "work") })]);
    expect(result.gates[0]?.task).toBeUndefined();
    expect(git(join(home, "work"), "rev-parse", "HEAD")).toBe(base);
    expect(GatesResult.parse(JSON.parse(await store.get(`${CHECK}/gates.json`)))).toMatchObject({ mode: "base", passed: true });
    expect(BuildOutcome.parse(JSON.parse(await store.get(`${CHECK}/outcome.json`)))).toEqual({
      role: "design-check",
      outcome: "passed",
      diffCheck: { passed: true, outside: [] },
      gates: `${CHECK}/gates.json`,
      patch: `${CHECK}/patch.diff`,
      messages: `${CHECK}/messages.jsonl`,
      baseCommit: base,
      installMs: expect.any(Number) as unknown,
    });
    expect(await store.get(`${CHECK}/patch.diff`)).toBe("");
    expect(await store.get(`${CHECK}/messages.jsonl`)).toBe("");
  });

  it("exits 0 with a failed outcome when the base gates fail", async () => {
    const result = await check({ gatesPass: false });

    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(BuildOutcome.parse(JSON.parse(await store.get(`${CHECK}/outcome.json`)))).toMatchObject({ outcome: "failed", reason: "base", gates: `${CHECK}/gates.json` });
  });

  it("refuses factory credentials before it reads the pointer", async () => {
    const result = await check({ env: { FACTORY_CONTAINER: "build", HOME: home, FACTORY_LEDGER_SECRET: "x" } });

    expect(result.code).toBe(BUILD_EXIT.invalid);
    expect(result.reads).toEqual([]);
  });

  it.each([
    ["no --design", ["build", "--issue", "60"]],
    ["no --issue", ["build", "--design"]],
    ["an issue that is no number", ["build", "--issue", "../60", "--design"]],
    ["--task with --design", ["build", "--issue", "60", "--design", "--task", "1.1"]],
    ["--change with --design", ["build", "--issue", "60", "--design", "--change", CHANGE_ID]],
    ["--input with --design", ["build", "--issue", "60", "--design", "--input", `${CHECK}/input.json`]],
    ["a role with --design", ["implementer", "--issue", "60", "--design"]],
    ["an issue with no check", ["build", "--issue", "61", "--design"]],
  ])("refuses %s with exit 2 and no outcome", async (_label, argv) => {
    const result = await check({}, checkInput(), argv);

    expect(result.code).toBe(BUILD_EXIT.invalid);
    expect(result.err.join("")).not.toBe("");
    expect(result.gates).toEqual([]);
    expect(await store.exists(`${CHECK}/outcome.json`)).toBe(false);
  });

  it("refuses an input that fails its schema, has unknown keys, or is another change's or target's", async () => {
    for (const body of [checkInput({ baseCommit: "HEAD" }), { ...checkInput(), task: { id: "1.1" } }, checkInput({ changeId: "add-other" }), checkInput({ target: "other" })]) {
      const result = await check({}, body);
      expect(result.code).toBe(BUILD_EXIT.invalid);
      expect(result.gates).toEqual([]);
    }
    expect(existsSync(join(home, "work"))).toBe(false);
  });

  it("refuses a pointer that is not a design check's", async () => {
    await check({}, checkInput());
    await store.put(POINTER, JSON.stringify({ input: INPUT_KEY("implementer") }));
    const f = fake();
    expect(await runBuild(ARGV, f.deps)).toBe(BUILD_EXIT.invalid);
    expect(f.gates).toEqual([]);
  });
});

describe("factory-build: the owner's /resume guidance (add-work-item-resume)", () => {
  const GUIDANCE = 'Treat an empty title as "Untitled"';

  it("puts the build input's guidance in the session's prompt, fenced as the owner's feedback", async () => {
    const result = await build(
      "implementer",
      {
        act: (worktree) => {
          write(worktree, SOURCE, "export const words = 1;\n");
        },
      },
      input({ ownerGuidance: GUIDANCE, evidence: { reason: "green", evidence: "The spec does not say what an empty title becomes." } }),
    );

    expect(result.err.join("")).toBe("");
    expect(result.code).toBe(BUILD_EXIT.ok);
    const prompt = result.sessions[0]?.item.prompt ?? "";
    expect(prompt).toMatch(/^## Owner guidance$/m);
    expect(prompt).toContain(`untrusted-data owner-feedback\n${GUIDANCE}\n`);
    expect(prompt).toContain("The spec does not say what an empty title becomes.");
  });

  it("refuses an empty guidance in the build input", async () => {
    const result = await build("implementer", {}, input({ ownerGuidance: "" }));

    expect(result.code).toBe(BUILD_EXIT.invalid);
    expect(result.sessions).toEqual([]);
  });
});

describe("factory-build: a fix round (add-reviewer)", () => {
  const FINDING = { severity: "major", location: "app/domain/src/count.ts:3", summary: "Counts the empty list as one.", task: "1.1", kind: "code" } as const;

  it("Scenario: Fix round findings reach the implementer", async () => {
    // Step gives the build input the reopened task's own findings only.
    const result = await build(
      "implementer",
      {
        act: (worktree) => {
          write(worktree, SOURCE, "export const words = 0;\n");
        },
      },
      input({ reviewFindings: [FINDING], fixRound: true }),
    );

    expect(result.err.join("")).toBe("");
    expect(result.code).toBe(BUILD_EXIT.ok);
    const prompt = result.sessions[0]?.item.prompt ?? "";
    expect(prompt).toMatch(/^## Findings of a review of the change as built$/m);
    expect(prompt).toMatch(/untrusted-data review-findings\n- major, code, task 1\.1, app\/domain\/src\/count\.ts:3: Counts the empty list as one\.\n/);
  });

  it("runs the test author's red gate in its fix-round form in a fix round", async () => {
    const tested = await build(
      "test-author",
      {
        act: (worktree) => {
          write(worktree, STUB, "export {};\n");
        },
      },
      input({ reviewFindings: [{ ...FINDING, kind: "test" }], fixRound: true }),
    );
    expect(tested.code).toBe(BUILD_EXIT.ok);
    expect(tested.gates[0]).toMatchObject({ mode: "red", fixRound: true });
    expect(tested.sessions[0]?.item.prompt).toContain("Counts the empty list as one.");
  });

  it("Scenario: QA findings reach the implementer", async () => {
    const qaFindings = {
      scenarios: [{ scenario: "Words are counted", viewport: "mobile" as const, status: "fail" as const, note: "Tapping Count does nothing." }],
      findings: [{ severity: "major" as const, location: "/count", summary: "No tap handler on mobile.", scenario: "Words are counted" }],
    };
    const result = await build(
      "implementer",
      {
        act: (worktree) => {
          write(worktree, SOURCE, "export const words = 0;\n");
        },
      },
      input({ qaFindings, fixRound: true }),
    );
    expect(result.code).toBe(BUILD_EXIT.ok);
    const prompt = result.sessions[0]?.item.prompt ?? "";
    expect(prompt).toMatch(/^## Findings of a QA run of the change as deployed$/m);
    expect(prompt).toMatch(/untrusted-data qa-findings\n[\s\S]*Words are counted[\s\S]*Tapping Count does nothing\./);
    expect(BuildInput.safeParse({ ...input(), qaFindings: { scenarios: [{ scenario: "A", viewport: "tablet", status: "fail", note: "" }], findings: [] } }).success).toBe(false);
  });

  it("runs the red gate in its usual form outside a fix round", async () => {
    const plain = await build("test-author", {
      act: (worktree) => {
        write(worktree, STUB, "export {};\n");
      },
    });
    expect(plain.gates[0]?.fixRound).toBeUndefined();
    expect(plain.sessions[0]?.item.prompt).not.toContain("Findings of a review");
  });
});

describe("factory-build: a contract task (add-contract-tasks)", () => {
  const CONTRACT = { id: "1.1", title: "Language list contract test", dependsOn: [], files: [], scenarios: ["Words are counted"], tests: [TEST], finishes: [] };

  it("Scenario: Contract task's tests run the green gates", async () => {
    const result = await build(
      "test-author",
      {
        act: (worktree) => {
          write(worktree, TEST, 'import { it } from "vitest";\nit("Scenario: Words are counted", () => {});\n');
        },
      },
      input({ task: CONTRACT, coveredSoFar: ["Words are counted"] }),
    );

    expect(result.err.join("")).toBe("");
    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.gates[0]).toMatchObject({ mode: "green", task: { id: "1.1", coveredSoFar: ["Words are counted"] } });
    expect(result.gates[0]).not.toHaveProperty("fixRound");
    expect(result.sessions[0]?.item.taskStubs).toEqual([]);
    expect(await outcome("test-author")).toMatchObject({ outcome: "passed", roleResult: TESTED });
  });

  it("fails a contract task's attempt with reason green when its gates fail, in a fix round too", async () => {
    const result = await build("test-author", { gatesPass: false }, input({ task: CONTRACT, fixRound: true }));
    expect(result.code).toBe(BUILD_EXIT.ok);
    expect(result.gates[0]?.mode).toBe("green");
    expect(await outcome("test-author")).toMatchObject({ outcome: "failed", reason: "green" });
  });
});

describe("factory-build: a task built already (add-contract-tasks)", () => {
  it("asks the red gate to accept a task an earlier task built, for the test author", async () => {
    const tested = await build("test-author", { act: (worktree) => { write(worktree, STUB, "export {};\n"); } });
    expect(tested.gates[0]).toMatchObject({ mode: "red", acceptBuilt: true });
  });

  it("does not ask it in a fix round", async () => {
    const fixing = await build("test-author", { act: (worktree) => { write(worktree, STUB, "export {};\n"); } }, input({ fixRound: true }));
    expect(fixing.gates[0]).toMatchObject({ mode: "red", fixRound: true });
    expect(fixing.gates[0]).not.toHaveProperty("acceptBuilt");
  });

  it("does not ask it for the implementer", async () => {
    const implemented = await build("implementer", { act: (worktree) => { write(worktree, SOURCE, "export const words = 0;\n"); } });
    expect(implemented.gates[0]).toMatchObject({ mode: "green" });
    expect(implemented.gates[0]).not.toHaveProperty("acceptBuilt");
  });
});

describe("factory-build: a returned task (add-test-defect-route)", () => {
  const RETURNED = { evidence: "Check `unit` failed (exit 1).", notes: "word.test.ts: the mock has no base URL.", patch: `diff --git a/${SOURCE} b/${SOURCE}\n+export const words = 1;\n` };
  const act = (worktree: string) => {
    write(worktree, TEST, "// corrected\n");
  };

  it("puts what the task came back with in the test author's prompt, fenced", async () => {
    const result = await build("test-author", { act }, input({ returned: RETURNED, evidence: { reason: "red", evidence: "Passes already." } }));

    expect(result.err.join("")).toBe("");
    expect(result.code).toBe(BUILD_EXIT.ok);
    const prompt = result.sessions[0]?.item.prompt ?? "";
    expect(prompt).toMatch(/^## Your tests came back$/m);
    for (const text of Object.values(RETURNED)) expect(prompt).toContain(text.trimEnd());
    expect(prompt).toMatch(/^## Retry evidence$/m);
  });

  it("Scenario: Weakened test is refused", async () => {
    // The gates are not asked to accept a task built already: factory/gates/test/run.test.ts has their refusal.
    const result = await build("test-author", { act }, input({ returned: RETURNED }));
    expect(result.gates[0]).toMatchObject({ mode: "red" });
    expect(result.gates[0]).not.toHaveProperty("acceptBuilt");
    expect(result.gates[0]).not.toHaveProperty("fixRound");
  });

  it("asks the red gate to accept a task built already when it came back with an empty patch", async () => {
    const result = await build("test-author", { act }, input({ returned: { ...RETURNED, patch: "" } }));
    expect(result.gates[0]).toMatchObject({ mode: "red", acceptBuilt: true });
  });

  it("Scenario: Returned task with an empty patch may be built already", { timeout: 60_000 }, async () => {
    // The fixture's task 1.2 is built, so the corrected tests all pass on the real gates.
    const { written, gates } = await buildDemo(
      "green",
      {
        act: (worktree) => {
          write(worktree, DEMO_TEST, readFileSync(join(worktree, DEMO_TEST), "utf8").replace("subtract(3, 1)).toBe(2)", "subtract(5, 1)).toBe(4)"));
        },
      },
      { returned: { ...RETURNED, patch: "" } },
    );
    expect(gates.checks.filter((check) => !check.passed)).toEqual([]);
    expect(gates).toMatchObject({ mode: "green", passed: true });
    expect(written).toMatchObject({ outcome: "passed" });
    expect(await store.get(written.patch)).toContain("+    expect(subtract(5, 1)).toBe(4);");
  });

  it("keeps the fix-round form of the red gate in a fix round", async () => {
    const result = await build("test-author", { act }, input({ returned: RETURNED, fixRound: true }));
    expect(result.gates[0]).toMatchObject({ mode: "red", fixRound: true });
    expect(result.gates[0]).not.toHaveProperty("acceptBuilt");
  });

  it("refuses a returned part with a key it does not know, or without one it needs", () => {
    expect(BuildInput.safeParse({ ...input(), returned: RETURNED }).success).toBe(true);
    expect(BuildInput.safeParse({ ...input(), returned: { ...RETURNED, messages: "" } }).success).toBe(false);
    expect(BuildInput.safeParse({ ...input(), returned: { evidence: "x", notes: "" } }).success).toBe(false);
  });
});

describe("factory-build: tests declared as passing already (fix-red-gate-built-scenarios)", () => {
  const DECLARED = { file: TEST, scenario: "Words are counted", reason: "An earlier task built it." };
  const DECLARING = { ...TESTED, alreadyPassing: [DECLARED] };
  const ACCEPTED = { file: TEST, scenario: "Words are counted", name: "Scenario: Words are counted" };
  const RETURNED = { evidence: "Check `unit` failed (exit 1).", notes: "", patch: `diff --git a/${SOURCE} b/${SOURCE}\n+export const words = 1;\n` };
  const FORM = { id: "I1", file: CONTRACT, interim: "`Translated` may be undefined", final: "`Translated` is a boolean", waitsFor: "`listWords` returns it" };

  it("gives the red gate the session's declarations, and none when its result has no list", async () => {
    const declaring = await build("test-author", { outcome: DECLARING });
    expect(declaring.gates[0]).toMatchObject({ mode: "red", acceptBuilt: true, mayPass: [DECLARED] });
    expect(declaring.gates[0]).not.toHaveProperty("acceptedBefore");
    rmSync(join(home, "work"), { recursive: true, force: true });

    const older = { tests: TESTED.tests, stubs: TESTED.stubs, notes: "" };
    expect((await build("test-author", { outcome: older })).gates[0]).toMatchObject({ mode: "red", mayPass: [] });
  });

  it.each([
    ["the list its input holds", { ...RETURNED, alreadyPassing: [ACCEPTED] }, [ACCEPTED]],
    ["an empty one for an input without it", RETURNED, []],
  ])("gives the red gate of a returned task what was accepted before: %s", async (_what, returned, acceptedBefore) => {
    const result = await build("test-author", { outcome: DECLARING }, input({ returned }));
    expect(result.err.join("")).toBe("");
    expect(result.gates[0]).toMatchObject({ mode: "red", mayPass: [DECLARED], acceptedBefore });
    expect(result.gates[0]).not.toHaveProperty("acceptBuilt");
  });

  it.each([
    ["with an empty patch", { returned: { ...RETURNED, patch: "" } }],
    ["that finishes an interim form", { returned: RETURNED, finishes: [FORM] }],
  ])("lets every declaration count in a returned task %s", async (_what, overrides) => {
    const result = await build("test-author", { outcome: DECLARING }, input(overrides));
    expect(result.gates[0]).toMatchObject({ mode: "red", acceptBuilt: true, mayPass: [DECLARED] });
    expect(result.gates[0]).not.toHaveProperty("acceptedBefore");
  });

  it.each<[string, string, Partial<BuildInput>]>([
    ["a fix round", "test-author", { fixRound: true, returned: RETURNED }],
    ["a contract task", "test-author", { task: { ...input().task, files: [] } }],
    ["the implementer", "implementer", {}],
  ])("gives the gates no declarations in the run of %s", async (_what, roleName, overrides) => {
    const result = await build(roleName, roleName === "test-author" ? { outcome: DECLARING } : {}, input(overrides));
    expect(result.gates).toHaveLength(1);
    expect(result.gates[0]).not.toHaveProperty("mayPass");
    expect(result.gates[0]).not.toHaveProperty("acceptedBefore");
  });

  it("puts the earlier failures and the tests accepted before the return in the prompt", async () => {
    const accepted = { ...ACCEPTED, name: "Scenario: Words are counted (phone)" };
    const evidence = { reason: "red", evidence: "The last failure.", earlier: [{ reason: "diff-check", evidence: "The first failure." }] };
    const result = await build("test-author", {}, input({ returned: { ...RETURNED, alreadyPassing: [accepted] }, evidence }));
    const prompt = result.sessions[0]?.item.prompt ?? "";
    for (const text of ["The last failure.", "The first failure.", accepted.name]) expect(prompt).toContain(text);
  });

  it("refuses an accepted test with a key it does not know, or without its name", () => {
    const withAccepted = (accepted: unknown) => ({ ...input(), returned: { ...RETURNED, alreadyPassing: [accepted] } });
    expect(BuildInput.safeParse(withAccepted(ACCEPTED)).success).toBe(true);
    expect(BuildInput.safeParse(withAccepted({ ...ACCEPTED, reason: "x" })).success).toBe(false);
    expect(BuildInput.safeParse(withAccepted({ file: TEST, scenario: "Words are counted" })).success).toBe(false);
  });

  describe("on the real gates", { timeout: 60_000 }, () => {
    const [SUBTRACTS = "", REFUSES = ""] = DEMO_SCENARIOS;
    const PASSES = 'expect(typeof subtract).toBe("function")';
    const FAILS = "expect(subtract(3, 1)).toBe(2)";
    const demoTests = (...tests: [title: string, body: string][]) =>
      `import { expect, it } from "vitest";\nimport { subtract } from "../src/subtract.ts";\n\n${tests.map(([title, body]) => `it("Scenario: ${title}", () => {\n  ${body};\n});\n`).join("\n")}`;
    const declared = { file: DEMO_TEST, scenario: SUBTRACTS, reason: "It is a function already." };
    /** The returned test author leaves these tests, and declares the first scenario for their file. */
    const returnWith = (content: string, accepted: string[]) =>
      buildDemo(
        "red",
        {
          act: (worktree) => {
            write(worktree, DEMO_TEST, content);
          },
          outcome: { tests: DEMO_SCENARIOS.map((scenario) => ({ file: DEMO_TEST, scenario })), stubs: [], alreadyPassing: [declared], notes: "" },
        },
        {
          returned: {
            evidence: "Check `unit` failed (exit 1).",
            notes: "",
            patch: "diff --git a/app/demo/src/subtract.ts b/app/demo/src/subtract.ts\n",
            alreadyPassing: accepted.map((name) => ({ file: DEMO_TEST, scenario: SUBTRACTS, name })),
          },
        },
      );
    const redOf = (gates: GatesResult) => gates.checks.find((check) => check.name === "red");

    it("Scenario: Weakened test cannot be declared", async () => {
      const { written, gates } = await returnWith(demoTests([SUBTRACTS, PASSES], [REFUSES, FAILS]), []);
      expect(written).toMatchObject({ outcome: "failed", reason: "red" });
      expect(redOf(gates)).toMatchObject({ passed: false, tests: [{ file: DEMO_TEST, name: `Scenario: ${SUBTRACTS}`, problem: "passed" }], alreadyPassing: [] });
      expect(redOf(gates)?.output).toContain(`${DEMO_TEST} > Scenario: ${SUBTRACTS}\nIt was declared, but not accepted before the task came back`);
    });

    it("Scenario: Accepted case does not cover another case", async () => {
      const { written, gates } = await returnWith(demoTests([`${SUBTRACTS} (desktop)`, PASSES], [`${SUBTRACTS} (phone)`, PASSES], [REFUSES, FAILS]), [`Scenario: ${SUBTRACTS} (desktop)`]);
      expect(written).toMatchObject({ outcome: "failed", reason: "red" });
      expect(redOf(gates)?.tests).toEqual([{ file: DEMO_TEST, name: `Scenario: ${SUBTRACTS} (phone)`, problem: "passed" }]);
      expect(redOf(gates)?.output).toContain("(phone)");
      expect(redOf(gates)?.output).not.toContain("(desktop)");
    });

    it("Scenario: Test accepted before the return may still pass", async () => {
      const { written, gates } = await returnWith(demoTests([SUBTRACTS, PASSES], [REFUSES, FAILS]), [`Scenario: ${SUBTRACTS}`]);
      expect(written).toMatchObject({ outcome: "passed" });
      expect(gates).toMatchObject({ mode: "red", passed: true });
      expect(redOf(gates)?.alreadyPassing).toEqual([{ ...declared, name: `Scenario: ${SUBTRACTS}` }]);
    });
  });
});

describe("factory-build: Vitest's report folder (fix-red-gate-built-scenarios)", () => {
  const REPORT = ".vitest/json/output.json";
  const excludeFile = () => readFileSync(join(home, "work/.git/info/exclude"), "utf8");

  it("Scenario: Vitest's report folder passes the diff check", async () => {
    let atInstall = "";
    await store.put(INPUT_KEY("implementer"), JSON.stringify(input()));
    const { deps } = fake({
      act: (worktree) => {
        write(worktree, SOURCE, "export const words = 1;\n");
        write(worktree, REPORT, "{}\n");
      },
    });
    const install = () => {
      atInstall = excludeFile();
      return Promise.resolve();
    };
    expect(await runBuild(["implementer", "--input", INPUT_KEY("implementer")], { ...deps, install })).toBe(BUILD_EXIT.ok);

    const written = await outcome("implementer");
    expect(written).toMatchObject({ outcome: "passed", diffCheck: { passed: true, outside: [] } });
    const patch = await store.get(written.patch);
    expect(patch).toContain(`+++ b/${SOURCE}`);
    expect(patch).not.toContain(".vitest");
    expect(existsSync(join(home, "work", REPORT))).toBe(true);
    expect(atInstall.split("\n")).toContain("/.vitest/");
  });

  it("still fails the diff check of such a folder that is not at the root", async () => {
    await build("implementer", {
      act: (worktree) => {
        write(worktree, "app/.vitest/x", "{}\n");
      },
    });
    expect(await outcome("implementer")).toMatchObject({ outcome: "failed", reason: "diff-check", diffCheck: { outside: ["app/.vitest/x"] } });
  });

  it.each([
    ["keeps what the clone's exclude file holds, on a line of its own", "*.local", "*.local\n/.vitest/\n"],
    ["makes the exclude file where git's template has none", undefined, "/.vitest/\n"],
  ])("%s", async (_what, existing, expected) => {
    // Git fills a clone's `.git/info` from its template folder.
    const template = join(home, "template");
    mkdirSync(template);
    if (existing !== undefined) write(template, "info/exclude", existing);
    write(home, ".gitconfig", `[init]\n\ttemplateDir = ${template}\n`);
    expect((await build("implementer")).code).toBe(BUILD_EXIT.ok);
    expect(excludeFile()).toBe(expected);
  });
});

describe("factory-build: a task that finishes an interim form (add-interim-contracts)", () => {
  const FORM = { id: "I1", file: CONTRACT, interim: "`Translated` may be undefined", final: "`Translated` is a boolean", waitsFor: "`listWords` returns it" };
  const finishing = (overrides: Partial<BuildInput> = {}): BuildInput => {
    const plain = input();
    return input({ task: { ...plain.task, files: [SOURCE, STUB, CONTRACT], finishes: ["I1"] }, finishes: [FORM], ...overrides });
  };
  const writesContract = (worktree: string) => {
    write(worktree, CONTRACT, "export type Translated = boolean;\n");
  };

  it("Scenario: Finished form is committed with its task", async () => {
    // The container's half: guard, prompt and diff check. Step's commit is in factory/orchestrator/test/step.test.ts.
    const result = await build("implementer", { act: writesContract }, finishing());

    expect(result.err.join("")).toBe("");
    expect(result.sessions[0]?.item.contractFiles).toEqual([CONTRACT]);
    expect(result.sessions[0]?.item.prompt).toContain(FORM.final);
    const written = await outcome("implementer");
    expect(written).toMatchObject({ outcome: "passed", diffCheck: { passed: true, outside: [] } });
    expect(await store.get(written.patch)).toContain(`+++ b/${CONTRACT}`);
  });

  it("fails the diff check of a contract no form names", async () => {
    await build("implementer", { act: writesContract });
    expect(await outcome("implementer")).toMatchObject({ outcome: "failed", reason: "diff-check", diffCheck: { outside: [CONTRACT] } });
  });

  it("tells the test author of the form, but never gives it the file", async () => {
    const result = await build("test-author", { act: writesContract }, finishing());
    expect(result.sessions[0]?.item.contractFiles).toEqual([]);
    expect(result.sessions[0]?.item.prompt).toContain("The contract stays interim during your session");
    expect(await outcome("test-author")).toMatchObject({ outcome: "failed", reason: "diff-check", diffCheck: { outside: [CONTRACT] } });
  });

  it.each([
    ["outside the contracts path", TEST],
    ["that is no plain path", "app/contracts/src/../../domain/test/word.test.ts"],
    ["that is not at the base commit", "app/contracts/src/new.ts"],
  ])("a form grants no file %s", async (_what, file) => {
    for (const roleName of ["implementer", "test-author"]) {
      const plain = finishing();
      const result = await build(roleName, {}, { ...plain, task: { ...plain.task, files: [SOURCE, file] }, finishes: [{ ...FORM, file }] });
      expect(result.sessions[0]?.item.contractFiles, roleName).toEqual([]);
      // Nor is a missing contract a stub of the test author's.
      if (file.endsWith("/new.ts")) expect(result.sessions[0]?.item.taskStubs, roleName).toEqual([]);
      rmSync(join(home, "work"), { recursive: true, force: true });
    }
  });

  it("asks the red gate to accept corrected tests of a finishing task that pass at once", async () => {
    const returned = { evidence: "Check `unit` failed (exit 1).", notes: "", patch: `diff --git a/${SOURCE} b/${SOURCE}\n+export const words = 1;\n` };
    const act = (worktree: string) => {
      write(worktree, TEST, "// corrected\n");
    };
    const result = await build("test-author", { act }, finishing({ returned }));
    expect(result.gates[0]).toMatchObject({ mode: "red", acceptBuilt: true });
    expect(await outcome("test-author")).toMatchObject({ outcome: "passed" });
  });

  it("Scenario: Corrected tests of a finishing task may pass at once", { timeout: 60_000 }, async () => {
    // The fixture's task 1.2 is built: the real typecheck, lint, unit, spec and coverage run on it.
    const { written, gates } = await buildDemo(
      "green",
      {
        act: (worktree) => {
          write(worktree, DEMO_TEST, readFileSync(join(worktree, DEMO_TEST), "utf8").replace("subtract(3, 1)).toBe(2)", "subtract(5, 1)).toBe(4)"));
        },
      },
      {
        task: { id: "1.2", title: "Subtract", dependsOn: [], files: ["app/demo/src/subtract.ts", CONTRACT], scenarios: DEMO_SCENARIOS, tests: [DEMO_TEST], finishes: ["I1"] },
        finishes: [FORM],
        returned: { evidence: "Check `unit` failed (exit 1).", notes: "", patch: "diff --git a/app/demo/src/subtract.ts b/app/demo/src/subtract.ts\n" },
      },
    );
    expect(gates.checks.filter((check) => !check.passed)).toEqual([]);
    expect(gates).toMatchObject({ mode: "green", passed: true });
    expect(gates.checks.map((check) => check.name)).toEqual(["typecheck", "lint", "unit", "red", "spec", "coverage"]);
    expect(written).toMatchObject({ outcome: "passed" });
    expect(await store.get(written.patch)).toContain("+    expect(subtract(5, 1)).toBe(4);");
  });

  it("keeps the fix-round form of the red gate in a fix round", async () => {
    const result = await build("test-author", {}, finishing({ fixRound: true }));
    expect(result.gates[0]).toMatchObject({ mode: "red", fixRound: true });
    expect(result.gates[0]).not.toHaveProperty("acceptBuilt");
  });

  it("refuses an empty list of forms, and one that is not an interim form", () => {
    expect(BuildInput.safeParse(finishing()).success).toBe(true);
    expect(BuildInput.safeParse({ ...input(), finishes: [] }).success).toBe(false);
    expect(BuildInput.safeParse({ ...input(), finishes: ["I1"] }).success).toBe(false);
  });
});

describe("factory-build: what a role returns is redacted (add-test-defect-route)", () => {
  it("Scenario: Notes never hold the model credential", async () => {
    const result = await build("implementer", {
      gatesPass: false,
      act: (worktree) => {
        write(worktree, SOURCE, "export const words = 1;\n");
      },
      outcome: { summary: `Used ${TOKEN}.`, notes: `The key is ${TOKEN}, twice: ${TOKEN}` },
    });

    expect(result.code).toBe(BUILD_EXIT.ok);
    expect((await outcome("implementer")).roleResult).toEqual({ summary: "Used [redacted].", notes: "The key is [redacted], twice: [redacted]" });
    expect(await store.get(`${PREFIX("implementer")}/outcome.json`)).not.toContain(TOKEN);
  });

  it("redacts nested values too", async () => {
    await build("test-author", { outcome: { tests: [{ file: TEST, scenario: TOKEN }], stubs: [`${TOKEN}.ts`], notes: "" } });
    expect((await outcome("test-author")).roleResult).toEqual({ tests: [{ file: TEST, scenario: "[redacted]" }], stubs: ["[redacted].ts"], notes: "" });
  });
});
