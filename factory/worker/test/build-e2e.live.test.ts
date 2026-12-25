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
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBuildE2e, git, put } from "./build-e2e.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FIXTURE = join(REPO_ROOT, "factory/roles/test/fixtures/add-lookup-counts");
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

const e2e = createBuildE2e({
  parentPrefix: "vocab-build-e2e-",
  changeId: CHANGE_ID,
  task: TASK,
  coveredSoFar: SCENARIOS,
  // The fixture change with its design and one-task plan.
  prepare: (work) => {
    for (const path of ["proposal.md", "specs/vocab-import/spec.md", ".openspec.yaml"]) {
      mkdirSync(dirname(join(work, CHANGE, path)), { recursive: true });
      copyFileSync(join(FIXTURE, path), join(work, CHANGE, path));
    }
    copyFileSync(join(FIXTURE, "design-e2e.md"), join(work, CHANGE, "design.md"));
    copyFileSync(join(FIXTURE, "tasks-e2e.md"), join(work, CHANGE, "tasks.md"));
  },
});
const { factoryBuild, record } = e2e;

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

beforeAll(e2e.start, 900_000);
afterAll(e2e.stop);

describe("end to end in the build container", () => {
  it("the test author's outcome passes the red gate, then the implementer's passes the green gate", { timeout: 2_400_000 }, () => {
    const { base, work } = e2e.paths();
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
    const { base, work, remote, store } = e2e.paths();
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
