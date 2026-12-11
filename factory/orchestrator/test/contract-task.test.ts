// add-contract-tasks task 1.2: a task with no source files is built by the test author alone, in
// green mode, and its passed attempt commits its tests with the tick. The fake build runner, the
// real local ledger and a temp remote, as step.test.ts.
import { closeAttempt, listAttempts, listTasks, openAttempt, reopenTask, setWorkItemState, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { MAX_TEST_AUTHOR_ATTEMPTS, type StepResult } from "../src/step.ts";
import { buildTask as buildTaskOf, currentWorkItem, TEST_FILE, useBuildHarness, type Harness } from "./build-harness.ts";
import type { FakeBuildStep } from "./fake-build-runner.ts";
import { CHANGE, CHANGE_ID, changedFiles, git, PLAN, plannedWorkItem, planStep, remoteHead, subjectsSince, TASKS_MD, useWorkItemFixture } from "./work-item-fixture.ts";

const f = useWorkItemFixture("contract_task");
const builds = useBuildHarness(f);

/** PLAN with task 1.1 a contract task: no source files. */
const CONTRACT_PLAN = { tasks: PLAN.tasks.map((task) => (task.id === "1.1" ? { ...task, files: [] } : task)) };
/** The test author's build of the contract task: its test file only, which passes against the contracts. */
const CONTRACT_TESTS: FakeBuildStep = { files: { [TEST_FILE]: 'import { expect, it } from "vitest";\n\nit("Scenario: Lookups are imported", () => {\n  expect(true).toBe(true);\n});\n' } };
const FAILED: FakeBuildStep = { ...CONTRACT_TESTS, outcome: "failed", output: "AssertionError: expected 'Hungarian' to be 'hu'" };

const planned = (): Promise<WorkItemRow> => plannedWorkItem(f, planStep(TASKS_MD, CONTRACT_PLAN));
const current = (): Promise<WorkItemRow> => currentWorkItem(f);
const buildTask = (h: Harness, taskId: string): Promise<StepResult[]> => buildTaskOf(f, h, taskId);
const attemptsOf = async (workItem: WorkItemRow, role: string): Promise<AttemptRow[]> => (await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === role);

describe("step: a contract task (add-contract-tasks)", { timeout: 60_000 }, () => {
  it("Scenario: Contract task is built by the test author alone", async () => {
    const workItem = await planned();
    const h = builds.create([CONTRACT_TESTS]);

    const results = await buildTask(h, "1.1");

    expect(results.map((result) => result.kind)).toEqual(["build", "done"]);
    expect(h.build.calls.map((call) => [call.next.role, call.next.mode])).toEqual([["test-author", "session"]]);
    // Its gates cover the scenarios done so far, its own included, as an implementer's do.
    expect(h.build.calls[0]?.input.coveredSoFar).toEqual(["Lookups are imported"]);
    const [tested, ...rest] = await attemptsOf(workItem, "test-author");
    expect(rest).toEqual([]);
    expect(tested).toMatchObject({ outcome: "succeeded", gates: { mode: "green", passed: true } });
    expect(await attemptsOf(workItem, "implementer")).toEqual([]);
    expect((await listTasks(f.db.pool, workItem.id)).find((task) => task.taskId === "1.1")?.status).toBe("done");
  });

  it("Scenario: Contract task is ticked with its tests", async () => {
    const workItem = await planned();
    const planHead = remoteHead(f);
    const h = builds.create([CONTRACT_TESTS]);

    await buildTask(h, "1.1");

    const head = remoteHead(f);
    expect(git(f.remote, "rev-parse", `${head}^`)).toBe(planHead);
    expect(subjectsSince(f, planHead)).toEqual([`test(${CHANGE_ID}): task 1.1 Parse the lookups`]);
    expect(changedFiles(f, head)).toEqual([TEST_FILE, `${CHANGE}/tasks.md`].sort());
    const tasksMd = git(f.remote, "show", `${head}:${CHANGE}/tasks.md`);
    expect(tasksMd).toContain("- [x] 1.1 Parse the lookups");
    expect(tasksMd).toContain("- [ ] 1.2 Parse the books");
    expect((await listTasks(f.db.pool, workItem.id)).map((task) => [task.taskId, task.status, task.doneCommit])).toEqual([
      ["1.1", "done", head],
      ["1.2", "pending", null],
    ]);
  });

  it("Scenario: Failed contract task retries the test author", async () => {
    const workItem = await planned();
    const h = builds.create(Array.from({ length: MAX_TEST_AUTHOR_ATTEMPTS }, () => FAILED));

    const results = await buildTask(h, "1.1");

    expect(h.build.calls.map((call) => call.next.role)).toEqual(Array.from({ length: MAX_TEST_AUTHOR_ATTEMPTS }, () => "test-author"));
    expect(h.build.calls[1]?.input.evidence?.reason).toBe("green");
    expect(h.build.calls[1]?.input.evidence?.evidence).toContain("expected 'Hungarian' to be 'hu'");
    expect(results.at(-1)).toMatchObject({ kind: "escalate" });
    expect((await current()).state).toBe("escalated");
    // A test author's failures are not classified.
    expect(h.classifierCalls).toEqual([]);
    expect(await attemptsOf(workItem, "implementer")).toEqual([]);
    const [comment] = f.forge.comments.filter((entry) => entry.body.includes("escalated")).slice(-1);
    expect(comment?.body).toContain(`the test author failed ${String(MAX_TEST_AUTHOR_ATTEMPTS)} attempts`);
  });

  it("Scenario: Reopened contract task is rebuilt by the test author", async () => {
    const workItem = await planned();
    const h = builds.create([CONTRACT_TESTS, CONTRACT_TESTS]);
    await buildTask(h, "1.1");

    // A review whose finding about the code of task 1.1 reopens it: for a task the implementer
    // builds, that would start with the implementer.
    const review = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "reviewing", role: "reviewer" });
    const finding = { severity: "major", location: "app/contracts/src/lookups.ts:3", summary: "The list misses Dutch.", task: "1.1", kind: "code" } as const;
    await closeAttempt(f.db.pool, review.id, { outcome: "succeeded", result: { verdict: "changes-requested", findings: [finding] } });
    await reopenTask(f.db.pool, workItem.id, "1.1", review.id);
    await setWorkItemState(f.db.pool, workItem.id, "build", { from: "build" });

    const results = await buildTask(h, "1.1");

    expect(results.map((result) => result.kind)).toEqual(["build", "done"]);
    expect(h.build.calls.map((call) => call.next.role)).toEqual(["test-author", "test-author"]);
    expect(h.build.calls[1]?.input).toMatchObject({ reviewFindings: [finding], fixRound: true });
    expect(await attemptsOf(workItem, "implementer")).toEqual([]);
    expect((await listTasks(f.db.pool, workItem.id)).find((task) => task.taskId === "1.1")?.status).toBe("done");
  });
});

describe("step: a task built by an earlier task (add-contract-tasks)", { timeout: 60_000 }, () => {
  it("Scenario: Task built already is done with its tests", async () => {
    const workItem = await plannedWorkItem(f);
    const planHead = remoteHead(f);
    // The test author's tests pass at once, and its gates ran green: an earlier task built the code.
    const h = builds.create([{ ...CONTRACT_TESTS, built: true }]);

    const results = await buildTask(h, "1.1");

    expect(results.map((result) => result.kind)).toEqual(["build", "done"]);
    expect(h.build.calls.map((call) => call.next.role)).toEqual(["test-author"]);
    // Every test author gets the scenarios done so far, for the green checks it may run.
    expect(h.build.calls[0]?.input.coveredSoFar).toEqual(["Lookups are imported"]);
    expect(await attemptsOf(workItem, "implementer")).toEqual([]);
    const head = remoteHead(f);
    expect(subjectsSince(f, planHead)).toEqual([`test(${CHANGE_ID}): task 1.1 Parse the lookups`]);
    expect(git(f.remote, "show", `${head}:${CHANGE}/tasks.md`)).toContain("- [x] 1.1 Parse the lookups");
    expect((await listTasks(f.db.pool, workItem.id)).find((task) => task.taskId === "1.1")).toMatchObject({ status: "done", doneCommit: head });
  });
});

