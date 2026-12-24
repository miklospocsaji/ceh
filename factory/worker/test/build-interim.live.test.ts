/**
 * End to end in Docker, a task that finishes an interim form (add-interim-contracts task 6.2): the
 * one task of the fixture change `require-lookup-counts`, through `factory-build` in vocab's build
 * image, on vocab's default branch plus the change, its interim contract and the code that uses it.
 *
 * The test author must write the task's tests and add the field to the existing test data, while the
 * contract still has its interim form. Then, with its patch committed, the implementer must write
 * the code and the final form, and change no other contract and no test.
 *
 * Beside `build-e2e.live.test.ts`, so it runs alone. Api-key mode, with the roles' own budgets, $4
 * for the test author and $6 for the implementer: at most $10, but for the turn that crosses each.
 * Needs Docker and ANTHROPIC_API_KEY in .env.local.
 */
import { appendFileSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CHANGE,
  CHANGE_ID,
  CONTRACT_EXPORT,
  CONTRACT_FILE,
  DATA_TEST,
  EXISTING_CODE,
  FINAL_CONTRACT,
  FIXTURE,
  FORM,
  INTERIM_CONTRACT,
  SCENARIOS,
  SOURCE_FILE,
} from "../../roles/test/interim-change.ts";
import { createBuildE2e, git, put } from "./build-e2e.ts";

const TASK_TEST = "app/domain/test/word-summary.test.ts";
const TASK = {
  id: "1.1",
  title: "Count the lookups of each word summary",
  dependsOn: [],
  files: [SOURCE_FILE, CONTRACT_FILE],
  scenarios: SCENARIOS,
  tests: [TASK_TEST, DATA_TEST],
};

const e2e = createBuildE2e({
  parentPrefix: "vocab-build-interim-",
  changeId: CHANGE_ID,
  task: TASK,
  coveredSoFar: SCENARIOS,
  prepare: (work) => {
    for (const [from, to] of [["proposal.md"], ["specs/vocab-import/spec.md"], [".openspec.yaml"], ["design-build.md", "design.md"], ["tasks-build.md", "tasks.md"]] as const) {
      const path = join(work, CHANGE, to ?? from);
      mkdirSync(dirname(path), { recursive: true });
      copyFileSync(join(FIXTURE, from), path);
    }
    put(work, CONTRACT_FILE, INTERIM_CONTRACT);
    appendFileSync(join(work, "app/contracts/src/index.ts"), CONTRACT_EXPORT);
    for (const [path, content] of Object.entries(EXISTING_CODE)) put(work, path, content);
  },
});
const { factoryBuild, record } = e2e;

beforeAll(e2e.start, 900_000);
afterAll(e2e.stop);

describe("a task that finishes an interim form, in the build container", () => {
  it("the test author prepares the test data, then the implementer writes the final form", { timeout: 2_400_000 }, () => {
    const { base, work } = e2e.paths();
    const changedBetween = (from: string, to: string) => git(work, "diff", "--name-only", from, to).split("\n").filter((path) => path !== "");

    const red = factoryBuild("test-author", base, "1", { finishes: [FORM] });
    expect(red.status, red.output).toBe(0);
    expect(red.outcome).toMatchObject({ role: "test-author", outcome: "passed", baseCommit: base, diffCheck: { passed: true, outside: [] } });
    expect(red.gates).toMatchObject({ mode: "red", passed: true });

    const next = record("test-author", red.outcome.patch);
    const byTestAuthor = changedBetween(base, next);
    expect(byTestAuthor).toEqual(expect.arrayContaining([TASK_TEST, DATA_TEST]));
    expect(byTestAuthor.filter((path) => !path.startsWith("app/domain/test/"))).toEqual([]);
    expect(readFileSync(join(work, DATA_TEST), "utf8")).toMatch(/\blookups\b/);

    const green = factoryBuild("implementer", next, "1", { finishes: [FORM] });
    expect(green.status, green.output).toBe(0);
    expect(green.outcome).toMatchObject({ role: "implementer", outcome: "passed", baseCommit: next, diffCheck: { passed: true, outside: [] } });
    expect(green.gates).toMatchObject({ mode: "green", passed: true });
    expect(green.gates?.checks.map((check) => check.name)).toEqual(["typecheck", "lint", "unit", "spec", "coverage"]);

    // The task's code and its contract file, no other contract and no test.
    const code = changedBetween(next, record("implementer", green.outcome.patch));
    expect(code).toContain(SOURCE_FILE);
    expect(code.filter((path) => path.startsWith("app/contracts/"))).toEqual([CONTRACT_FILE]);
    expect(code.filter((path) => path.includes("/test/"))).toEqual([]);
    // Exactly the final form the design names, and nothing else in the file.
    expect(readFileSync(join(work, CONTRACT_FILE), "utf8")).toBe(FINAL_CONTRACT);
  });
});
