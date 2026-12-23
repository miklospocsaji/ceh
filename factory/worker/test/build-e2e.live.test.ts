/**
 * End to end in Docker (add-build-roles task 2.15, step M3.2's exit): one task of the fixture
 * change `add-lookup-counts`, through `factory-build` in vocab's build image and an
 * `FsStore` mounted at `/store`. The test author's outcome must pass the red gate, then, with its
 * patch committed as the worker's Record step would, the implementer's must pass the green gate.
 *
 * The remote is a bare clone of the target's repository (`miklospocsaji/vocab`, cloned from
 * GitHub with no token) at its default branch, plus the fixture change. The build installs the
 * clone's dependencies online, and each outcome's install time is printed. Git in the
 * container refuses a repository owned by another user, so the container copies it to its own
 * `/tmp` and then execs the real entry point; in the cloud the clone URL is GitHub's.
 *
 * Then a returned task (add-test-defect-route task 5.2), from the plan's commit again: a committed test
 * whose helper is wrong, beside a stub, and a right patch. The test author gets the task back with
 * `returned` and must correct the test only; the gates-only run must pass the patch on its commit.
 *
 * Api-key mode, with the roles' own budgets. Needs Docker and ANTHROPIC_API_KEY
 * in .env.local. The cost, the turns and the wall time of each role are printed for the task's
 * record.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BuildOutcome, GatesResult } from "@ceh/factory-artifacts";
import { redact } from "@ceh/factory-gates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BuildInput } from "../src/build.ts";
import { assembleBuildDockerfile, dockerBuildArgs } from "../src/image.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FIXTURE = join(REPO_ROOT, "factory/roles/test/fixtures/add-lookup-counts");
const BUILD_IMAGE = `factory-worker-build:e2e-${randomBytes(4).toString("hex")}`;
const CHANGE_ID = "add-lookup-counts";
const CHANGE = `openspec/changes/${CHANGE_ID}`;
const SCENARIOS = ["Lookups of one word are counted", "Words differing only in case are counted together"];
const TASK = {
  id: "1.1",
  title: "Count lookups per word",
  dependsOn: [],
  files: ["app/domain/src/lookup-counts.ts"],
  scenarios: SCENARIOS,
  tests: ["app/domain/test/lookup-counts.test.ts"],
};
const KEY = "ANTHROPIC_API_KEY";

/** Empty until beforeAll has made them, so afterAll cleans up only what exists. */
let parent = "";
let work = "";
let remote = "";
let store = "";

type Returned = NonNullable<BuildInput["returned"]>;

interface RoleRun {
  status: number | null;
  output: string;
  wallMs: number;
  outcome: BuildOutcome;
  gates: GatesResult | undefined;
  costUsd: number;
  turns: number | undefined;
}
const runs: Record<string, RoleRun> = {};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8" });
}

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** One `factory-build <role> --input <key> [--patch <key>]` run in the build image, as a local run starts it. */
function factoryBuild(role: string, baseCommit: string, attempt: string, { returned, patch }: { returned?: Returned; patch?: string } = {}): RoleRun {
  const prefix = `work-items/${CHANGE_ID}/tasks/${TASK.id}/${role}/${attempt}`;
  put(store, `${prefix}/input.json`, `${JSON.stringify({ target: "vocab", changeId: CHANGE_ID, branch: CHANGE_ID, baseCommit, cloneUrl: "/tmp/remote.git", task: TASK, coveredSoFar: SCENARIOS, ...(returned === undefined ? {} : { returned }) }, null, 2)}\n`);
  // The container's factory user (uid 10001) writes its outputs next to the input.
  for (let dir = prefix; dir !== "."; dir = dirname(dir)) chmodSync(join(store, dir), 0o777);

  const started = performance.now();
  const run = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--env",
      KEY,
      "--env",
      "FACTORY_AUTH_MODE=api-key",
      "--env",
      "FACTORY_STORE_DIR=/store",
      "--mount",
      `type=bind,source=${store},destination=/store`,
      "--mount",
      `type=bind,source=${remote},destination=/seed/remote.git,readonly`,
      "--entrypoint",
      "sh",
      BUILD_IMAGE,
      "-c",
      'cp -R /seed/remote.git /tmp/remote.git && exec node /app/factory/worker/src/build-main.ts "$@"',
      "factory-build",
      role,
      "--input",
      `${prefix}/input.json`,
      ...(patch === undefined ? [] : ["--patch", patch]),
    ],
    { encoding: "utf8", env: { PATH: process.env["PATH"], [KEY]: process.env[KEY] }, maxBuffer: 64 * 1024 * 1024 },
  );
  const wallMs = Math.round(performance.now() - started);
  const output = redact(`${run.stdout}${run.stderr}`, [process.env[KEY] ?? ""].filter((value) => value !== ""));
  console.log(`--- factory-build ${role} ${attempt} (exit ${String(run.status)}, ${String(wallMs)} ms)\n${output}`);

  const read = (key: string) => readFileSync(join(store, key), "utf8");
  const outcome = BuildOutcome.parse(JSON.parse(read(`${prefix}/outcome.json`)));
  const gates = outcome.gates === undefined ? undefined : GatesResult.parse(JSON.parse(read(outcome.gates)));
  const messages = read(outcome.messages)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { type?: string; total_cost_usd?: number; num_turns?: number });
  const result = messages.findLast((message) => message.type === "result");
  const roleRun = { status: run.status, output, wallMs, outcome, gates, costUsd: result?.total_cost_usd ?? 0, turns: result?.num_turns };
  console.log(
    `${role}: ${outcome.outcome}${outcome.reason === undefined ? "" : ` (${outcome.reason})`}, $${roleRun.costUsd.toFixed(4)}, ${String(roleRun.turns ?? "?")} turns, ${String(wallMs)} ms wall, install ${String(outcome.installMs ?? "?")} ms\n` +
      `gates: ${JSON.stringify(gates?.checks.map((check) => [check.name, check.passed]))}\n` +
      `roleResult: ${JSON.stringify(outcome.roleResult, null, 2)}\n--- patch\n${read(outcome.patch)}`,
  );
  runs[`${role} ${attempt}`] = roleRun;
  return roleRun;
}

/** Commits a build role's patch on the change branch and pushes it, as the worker's Record step will. */
function record(role: string, patchKey: string): string {
  git(work, "apply", "--index", "--binary", join(store, patchKey));
  git(work, "commit", "--quiet", "-m", `${role}: task ${TASK.id}`);
  git(work, "push", "--quiet", remote, `HEAD:refs/heads/${CHANGE_ID}`);
  return git(work, "rev-parse", "HEAD").trim();
}

/** The returned task of add-test-defect-route task 5.2: the committed stub and wrong test, and what the implementer left. */
const STUB = `export function countLookups(words: readonly string[]): Map<string, number> {
  throw new Error(\`countLookups is not implemented (\${String(words.length)} words)\`);
}
`;
const RIGHT = `export function countLookups(words: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of words) {
    const key = word.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
`;
const WRONG_TEST = `import { describe, expect, it } from "vitest";
import { countLookups } from "../src/lookup-counts.ts";

/** The words a lookup link names. */
function wordsOf(link: string): string[] {
  return new URL(link).searchParams.getAll("word");
}

describe("countLookups", () => {
  it("Scenario: Lookups of one word are counted", () => {
    const counts = countLookups(["serendipity", "quixotic", "serendipity", "serendipity"]);
    expect(counts).toEqual(new Map([["serendipity", 3], ["quixotic", 1]]));
  });

  it("Scenario: Words differing only in case are counted together", () => {
    const counts = countLookups(wordsOf("/lookups?word=The&word=the"));
    expect(counts.get("the")).toBe(2);
    expect(counts.has("The")).toBe(false);
  });
});
`;
const EVIDENCE = `The green gates failed.
unit: app/domain/test/lookup-counts.test.ts > Scenario: Words differing only in case are counted together
TypeError: Invalid URL
 > wordsOf app/domain/test/lookup-counts.test.ts:6:10
Serialized Error: { code: 'ERR_INVALID_URL', input: '/lookups?word=The&word=the' }

The classifier: the test's helper wordsOf parses a relative link with new URL() and no base, which throws before countLookups is called.`;
const NOTES = "In lookup-counts.test.ts, the helper wordsOf calls new URL() on a relative link with no base, so it throws for any code. Fix: give it a base, such as \"https://vocab.test\".";

let base: string;

beforeAll(() => {
  expect(process.env[KEY], `${KEY} must be set (in .env.local)`).toBeTruthy();
  parent = realpathSync(mkdtempSync(join(tmpdir(), "vocab-build-e2e-")));
  work = join(parent, "work");
  remote = join(parent, "remote.git");
  store = join(parent, "store");

  // The target's repository at its default branch, plus the fixture change with its design and one-task plan.
  git(parent, "clone", "--quiet", "https://github.com/miklospocsaji/vocab.git", work);
  git(work, "checkout", "--quiet", "-b", CHANGE_ID);
  for (const path of ["proposal.md", "specs/vocab-import/spec.md", ".openspec.yaml"]) {
    mkdirSync(dirname(join(work, CHANGE, path)), { recursive: true });
    copyFileSync(join(FIXTURE, path), join(work, CHANGE, path));
  }
  copyFileSync(join(FIXTURE, "design-e2e.md"), join(work, CHANGE, "design.md"));
  copyFileSync(join(FIXTURE, "tasks-e2e.md"), join(work, CHANGE, "tasks.md"));
  git(work, "add", "--all");
  git(work, "commit", "--quiet", "-m", `${CHANGE_ID}: proposal, design and plan`);
  base = git(work, "rev-parse", "HEAD").trim();
  git(parent, "clone", "--quiet", "--bare", work, remote);
  execFileSync("chmod", ["-R", "a+rX", remote]);

  // The container's factory user (uid 10001) writes the outputs.
  mkdirSync(store);
  chmodSync(store, 0o777);

  execFileSync("docker", dockerBuildArgs(assembleBuildDockerfile("vocab"), BUILD_IMAGE), {
    cwd: REPO_ROOT,
    stdio: ["ignore", "ignore", "inherit"],
  });
}, 900_000);

afterAll(() => {
  const roles = Object.entries(runs);
  const total = roles.reduce((sum, [, run]) => sum + run.costUsd, 0);
  console.log(
    [...roles.map(([role, run]) => `  ${role}: $${run.costUsd.toFixed(4)}, ${String(run.turns ?? "?")} turns, ${(run.wallMs / 1000).toFixed(1)} s wall`), `  total: $${total.toFixed(4)}`].join(
      "\n",
    ),
  );
  // The store holds files of the container's user: remove them from inside a container.
  if (store !== "") {
    spawnSync("docker", ["run", "--rm", "--user", "root", "--mount", `type=bind,source=${store},destination=/store`, "--entrypoint", "rm", BUILD_IMAGE, "-rf", "/store/work-items"], { stdio: "ignore" });
  }
  spawnSync("docker", ["image", "rm", "--force", BUILD_IMAGE], { stdio: "ignore" });
  if (parent !== "") rmSync(parent, { recursive: true, force: true });
});

describe("end to end in the build container", () => {
  it("the test author's outcome passes the red gate, then the implementer's passes the green gate", { timeout: 2_400_000 }, () => {
    const red = factoryBuild("test-author", base, "1");
    expect(red.status, red.output).toBe(0);
    expect(red.outcome.installMs).toEqual(expect.any(Number));
    expect(red.outcome).toMatchObject({ role: "test-author", outcome: "passed", baseCommit: base, diffCheck: { passed: true, outside: [] } });
    expect(red.gates).toMatchObject({ mode: "red", passed: true });

    const next = record("test-author", red.outcome.patch);
    const changedByTests = git(work, "diff", "--name-only", base, next).split("\n").filter((path) => path !== "");
    expect(changedByTests).toContain(TASK.tests[0]);

    const green = factoryBuild("implementer", next, "1");
    expect(green.status, green.output).toBe(0);
    expect(green.outcome).toMatchObject({ role: "implementer", outcome: "passed", baseCommit: next, diffCheck: { passed: true, outside: [] } });
    expect(green.gates).toMatchObject({ mode: "green", passed: true });
    expect(green.gates?.checks.map((check) => check.name)).toEqual(["typecheck", "lint", "unit", "spec", "coverage"]);

    // The implementer left the tests as the test author wrote them.
    const final = record("implementer", green.outcome.patch);
    expect(git(work, "diff", "--name-only", next, final).split("\n").filter((path) => path !== "")).not.toContain(TASK.tests[0]);
  });

  it("a returned task: the test author corrects its test, then the last patch passes unchanged", { timeout: 1_800_000 }, () => {
    const [source = ""] = TASK.files;
    const [test = ""] = TASK.tests;
    // From the plan's commit again: the first test finished the task on this branch.
    git(work, "reset", "--quiet", "--hard", base);
    put(work, source, STUB);
    put(work, test, WRONG_TEST);
    git(work, "add", "--all");
    git(work, "commit", "--quiet", "-m", "test-author: a wrong test");
    git(work, "push", "--quiet", "--force", remote, `HEAD:refs/heads/${CHANGE_ID}`);
    const wrong = git(work, "rev-parse", "HEAD").trim();
    put(work, source, RIGHT);
    const patch = git(work, "diff", "--binary");
    git(work, "checkout", "--quiet", "--", source);
    const patchKey = `work-items/${CHANGE_ID}/seeded.diff`;
    put(store, patchKey, patch);

    const red = factoryBuild("test-author", wrong, "2", { returned: { evidence: EVIDENCE, notes: NOTES, patch } });
    expect(red.status, red.output).toBe(0);
    expect(red.outcome).toMatchObject({ role: "test-author", outcome: "passed", baseCommit: wrong, diffCheck: { passed: true, outside: [] } });
    expect(red.gates).toMatchObject({ mode: "red", passed: true });

    const corrected = record("test-author", red.outcome.patch);
    const changed = git(work, "diff", "--name-only", wrong, corrected).split("\n").filter((path) => path !== "");
    expect(changed).toEqual([test]);

    const green = factoryBuild("implementer", corrected, "2", { patch: patchKey });
    expect(green.status, green.output).toBe(0);
    expect(green.outcome).toMatchObject({ role: "implementer", outcome: "passed", baseCommit: corrected });
    expect(green.gates).toMatchObject({ mode: "green", passed: true });
    // No session ran, and the patch is the seeded one.
    expect(green.turns).toBeUndefined();
    record("implementer", green.outcome.patch);
    expect(readFileSync(join(work, source), "utf8")).toBe(RIGHT);
  });
});
