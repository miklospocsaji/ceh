/**
 * End to end in Docker, the test author of a partly built task (fix-red-gate-built-scenarios task
 * 5.2): the one task of the fixture change `add-lookup-counts`, through `factory-build` in vocab's
 * build image, on vocab's default branch plus the change, code that builds the first of its two
 * scenarios, and that scenario's test, in a file the task does not name.
 *
 * The test author must find the older test, leave it as it is and declare it as passing already,
 * and write a failing test for the other scenario, so that the red gate passes. No implementer runs.
 *
 * Beside `build-e2e.live.test.ts`, so it runs alone. Api-key mode, with the role's own budget: at
 * most $4, but for the turn that crosses it. Needs Docker and ANTHROPIC_API_KEY in .env.local. The
 * cost, the turns and the wall time are printed for the task's record.
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TestResult } from "@ceh/factory-artifacts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBuildE2e, git, put } from "./build-e2e.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FIXTURE = join(REPO_ROOT, "factory/roles/test/fixtures/add-lookup-counts");
const CHANGE_ID = "add-lookup-counts";
const CHANGE = `openspec/changes/${CHANGE_ID}`;
const BUILT = "Lookups of one word are counted";
const OPEN = "Words differing only in case are counted together";
const SOURCE_FILE = "app/domain/src/lookup-counts.ts";
const TASK_TEST = "app/domain/test/lookup-counts.test.ts";
/** Not among the task's test files, as `auth.test.ts` was in vocab issue #69. */
const OLDER_TEST_FILE = "app/domain/test/lookups.test.ts";
const TASK = {
  id: "1.1",
  title: "Count lookups per word",
  dependsOn: [],
  files: [SOURCE_FILE],
  scenarios: [BUILT, OPEN],
  tests: [TASK_TEST],
};

/** Counts by exact spelling: right for `BUILT`, and a wrong count, not an error, for `OPEN`. */
const SOURCE = `/** Counts how often each word occurs in \`words\`. */
export function countLookups(words: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}
`;
const OLDER_TEST = `  it("Scenario: ${BUILT}", () => {
    const counts = countLookups(["serendipity", "quixotic", "serendipity", "serendipity"]);
    expect(counts).toEqual(new Map([["serendipity", 3], ["quixotic", 1]]));
  });
`;
const OLDER_TESTS = `import { describe, expect, it } from "vitest";
import { countLookups } from "../src/lookup-counts.ts";

describe("lookups", () => {
${OLDER_TEST}
  it("counts nothing without lookups", () => {
    expect(countLookups([]).size).toBe(0);
  });
});
`;

const e2e = createBuildE2e({
  parentPrefix: "vocab-build-partly-built-",
  changeId: CHANGE_ID,
  task: TASK,
  coveredSoFar: TASK.scenarios,
  prepare: (work) => {
    for (const [from, to] of [["proposal.md"], ["specs/vocab-import/spec.md"], [".openspec.yaml"], ["design-e2e.md", "design.md"], ["tasks-e2e.md", "tasks.md"]] as const) {
      const path = join(work, CHANGE, to ?? from);
      mkdirSync(dirname(path), { recursive: true });
      copyFileSync(join(FIXTURE, from), path);
    }
    put(work, SOURCE_FILE, SOURCE);
    put(work, OLDER_TEST_FILE, OLDER_TESTS);
  },
});
const { factoryBuild, record } = e2e;

beforeAll(e2e.start, 900_000);
afterAll(e2e.stop);

describe("a partly built task, in the build container", () => {
  it("the test author declares the older test, leaves it alone and writes a failing one for the rest", { timeout: 1_800_000 }, () => {
    const { base, work } = e2e.paths();
    const red = factoryBuild("test-author", base, "1");
    expect(red.status, red.output).toBe(0);
    expect(red.outcome).toMatchObject({ role: "test-author", outcome: "passed", baseCommit: base, diffCheck: { passed: true, outside: [] } });
    expect(red.gates).toMatchObject({ mode: "red", passed: true });

    // Declared by its file and scenario. A second test of the built scenario may be declared too, the open one never.
    const older = { file: OLDER_TEST_FILE, scenario: BUILT };
    const result = TestResult.parse(red.outcome.roleResult);
    expect(result.alreadyPassing).toContainEqual({ ...older, reason: expect.any(String) as string });
    expect(result.alreadyPassing.map((entry) => entry.scenario)).not.toContain(OPEN);

    // The gate accepted it. With no test missing and none of the open scenario accepted, that one's tests all fail.
    const check = red.gates?.checks.find((entry) => entry.name === "red");
    expect(check).toMatchObject({ passed: true, missing: [], tests: [] });
    expect(check?.alreadyPassing).toContainEqual({ ...older, name: `lookups Scenario: ${BUILT}`, reason: expect.any(String) as string });
    expect(check?.alreadyPassing?.map((entry) => entry.scenario)).not.toContain(OPEN);

    // The open scenario's test is new, in the task's test file.
    const next = record("test-author", red.outcome.patch);
    expect(git(work, "diff", "--name-only", base, next).split("\n")).toContain(TASK_TEST);
    expect(readFileSync(join(work, TASK_TEST), "utf8")).toContain(`Scenario: ${OPEN}`);

    // The older test's whole block is as it was; its file may only have gained something beside it.
    expect(readFileSync(join(work, OLDER_TEST_FILE), "utf8")).toContain(OLDER_TEST);
  });
});
