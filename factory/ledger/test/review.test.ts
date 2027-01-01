// Migration 0008 and its queries (add-reviewer task 3.1): review rounds, reopened tasks, reviews.
import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import {
  closeAttempt,
  createWorkItem,
  findWorkItemByIssue,
  latestReview,
  listReviews,
  listTasks,
  markTaskDone,
  openAttempt,
  reopenTask,
  setReviewRounds,
  storePlan,
  takeOverTasks,
  type PlanTaskInput,
} from "../src/queries.ts";
import { createTestDatabase, type TestDatabase } from "../src/testing.ts";

const REPOSITORY = "miklospocsaji/vocab";
const SHA = "0123456789abcdef0123456789abcdef01234567";

let db: TestDatabase;
let nextIssue = 1;

beforeAll(async () => {
  db = await createTestDatabase("review");
  await migrate(db.pool);
  return () => db.close();
});

async function newWorkItem(state = "build"): Promise<{ id: string; issueNumber: number }> {
  const issueNumber = nextIssue++;
  const item = await createWorkItem(db.pool, { repository: REPOSITORY, issueNumber, changeId: `add-review-${String(issueNumber)}`, branch: `add-review-${String(issueNumber)}`, state });
  return { id: item.id, issueNumber };
}

async function attempt(workItemId: string, state: string, role: string, result?: unknown, outcome: "succeeded" | "failed" = "succeeded"): Promise<string> {
  const opened = await openAttempt(db.pool, { workItemId, state, role });
  await closeAttempt(db.pool, opened.id, outcome === "succeeded" ? { outcome, result } : { outcome, failureReason: "invalid-result" });
  return opened.id;
}

const task = (id: string): PlanTaskInput => ({ id, title: `Task ${id}`, dependsOn: [], files: [`src/${id}.ts`], scenarios: [`Scenario of ${id}`], tests: [`test/${id}.test.ts`] });

/** A work item whose plan of 1.1, 1.2 and 2.1 is done. */
async function builtWorkItem(): Promise<{ id: string; issueNumber: number; planId: string }> {
  const item = await newWorkItem();
  const planId = await attempt(item.id, "plan", "planner");
  await storePlan(db.pool, { workItemId: item.id, planAttemptId: planId, tasks: [task("1.1"), task("1.2"), task("2.1")] });
  for (const id of ["1.1", "1.2", "2.1"]) await markTaskDone(db.pool, item.id, id, SHA);
  return { ...item, planId };
}

const REVIEW = { verdict: "changes-requested", findings: [{ severity: "major", location: "src/1.2.ts", summary: "Wrong.", task: "1.2", kind: "code" }] };
const APPROVE = { verdict: "approve", findings: [] };

describe("migration 0008", () => {
  it("adds review_rounds, 0 by default, and tasks.reopened_by, null by default", async () => {
    const item = await builtWorkItem();
    const row = await findWorkItemByIssue(db.pool, REPOSITORY, item.issueNumber);
    expect(row?.reviewRounds).toBe(0);
    expect((await listTasks(db.pool, item.id)).map((t) => t.reopenedBy)).toEqual([null, null, null]);
  });

  it("refuses a reopened_by that is no attempt", async () => {
    const item = await builtWorkItem();
    await expect(db.pool.query("UPDATE tasks SET reopened_by = 999999999 WHERE work_item_id = $1", [item.id])).rejects.toThrow(/foreign key/);
  });
});

describe("reopenTask", () => {
  it("sets a done task pending, with no commit and the review attempt that reopened it", async () => {
    const item = await builtWorkItem();
    const review = await attempt(item.id, "review", "reviewer", REVIEW);
    const reopened = await reopenTask(db.pool, item.id, "1.2", review);
    expect(reopened).toMatchObject({ taskId: "1.2", status: "pending", doneCommit: null, reopenedBy: review });
    const tasks = await listTasks(db.pool, item.id);
    expect(tasks.map((t) => [t.taskId, t.status])).toEqual([
      ["1.1", "done"],
      ["1.2", "pending"],
      ["2.1", "done"],
    ]);
    // Its place in the plan is kept.
    expect(tasks[1]?.position).toBe(2);
  });

  it("is idempotent for the same attempt", async () => {
    const item = await builtWorkItem();
    const review = await attempt(item.id, "review", "reviewer", REVIEW);
    const first = await reopenTask(db.pool, item.id, "1.2", review);
    expect(await reopenTask(db.pool, item.id, "1.2", review)).toEqual(first);
  });

  it("refuses a pending task another attempt did not reopen, and an unknown task", async () => {
    const item = await builtWorkItem();
    const review = await attempt(item.id, "review", "reviewer", REVIEW);
    await reopenTask(db.pool, item.id, "1.2", review);
    const other = await attempt(item.id, "review", "reviewer", REVIEW);
    await expect(reopenTask(db.pool, item.id, "1.2", other)).rejects.toThrow(/1\.2/);
    await expect(reopenTask(db.pool, item.id, "9.9", review)).rejects.toThrow(/9\.9/);
  });

  it("a reopened task is done again with its new commit, and keeps reopened_by", async () => {
    const item = await builtWorkItem();
    const review = await attempt(item.id, "review", "reviewer", REVIEW);
    await reopenTask(db.pool, item.id, "1.2", review);
    const other = "fedcba9876543210fedcba9876543210fedcba98";
    expect(await markTaskDone(db.pool, item.id, "1.2", other)).toMatchObject({ status: "done", doneCommit: other, reopenedBy: review });
  });
});

describe("takeOverTasks", () => {
  it("gives an owner revision's mapping the pending tasks an older attempt reopened, and the named ones, once", async () => {
    const item = await builtWorkItem();
    const review = await attempt(item.id, "review", "reviewer", REVIEW);
    await reopenTask(db.pool, item.id, "1.2", review);
    const replan = await attempt(item.id, "plan", "planner");
    await storePlan(db.pool, { workItemId: item.id, planAttemptId: replan, tasks: [task("1.1"), task("1.2"), task("2.1"), task("3.1"), task("3.2")] });
    const mapping = await attempt(item.id, "reviewing", "reviewer", REVIEW);

    const taken = await takeOverTasks(db.pool, item.id, mapping, ["1.1", "3.1"]);

    // 1.1 is done, which only `reopenTask` changes, and 3.2 is new and not named.
    expect(taken.map((t) => t.taskId)).toEqual(["1.2", "3.1"]);
    const all = await listTasks(db.pool, item.id);
    expect(Object.fromEntries(all.map((t) => [t.taskId, [t.status, t.reopenedBy]]))).toEqual({
      "1.1": ["done", null],
      "1.2": ["pending", mapping],
      "2.1": ["done", null],
      "3.1": ["pending", mapping],
      "3.2": ["pending", null],
    });
    expect(await takeOverTasks(db.pool, item.id, mapping, ["3.1"])).toEqual([]);
    expect(await reopenTask(db.pool, item.id, "1.2", mapping)).toMatchObject({ status: "pending", reopenedBy: mapping });
  });
});

describe("storePlan after a reopen", () => {
  it("carries reopened_by onto the re-planned row of the same task id", async () => {
    const item = await builtWorkItem();
    const review = await attempt(item.id, "review", "reviewer", REVIEW);
    await reopenTask(db.pool, item.id, "1.2", review);
    const replan = await attempt(item.id, "plan", "planner");
    const tasks = await storePlan(db.pool, { workItemId: item.id, planAttemptId: replan, tasks: [task("1.1"), task("1.2"), task("1.3"), task("2.1")] });
    // Done rows keep their old positions, so compare by task id.
    const byId = [...tasks].sort((a, b) => a.taskId.localeCompare(b.taskId));
    expect(byId.map((t) => [t.taskId, t.status, t.reopenedBy, t.planAttemptId])).toEqual([
      ["1.1", "done", null, item.planId],
      ["1.2", "pending", review, replan],
      ["1.3", "pending", null, replan],
      ["2.1", "done", null, item.planId],
    ]);
  });
});

describe("review rounds and reviews", () => {
  it("setReviewRounds stores the count", async () => {
    const item = await builtWorkItem();
    expect((await setReviewRounds(db.pool, item.id, 2)).reviewRounds).toBe(2);
    expect((await findWorkItemByIssue(db.pool, REPOSITORY, item.issueNumber))?.reviewRounds).toBe(2);
    await expect(setReviewRounds(db.pool, item.id, -1)).rejects.toThrow();
  });

  it("latestReview is the newest finished reviewer attempt, and listReviews every one, oldest first", async () => {
    const item = await builtWorkItem();
    expect(await latestReview(db.pool, item.id)).toBeUndefined();
    expect(await listReviews(db.pool, item.id)).toEqual([]);

    const first = await attempt(item.id, "review", "reviewer", REVIEW);
    // A failed reviewer attempt and the classifier's attempt in state review are no reviews.
    await attempt(item.id, "review", "reviewer", undefined, "failed");
    await attempt(item.id, "review", "failure-classifier", { kind: "bug", evidence: "x" });
    const second = await attempt(item.id, "review", "reviewer", APPROVE);
    // An open reviewer attempt is not finished.
    await openAttempt(db.pool, { workItemId: item.id, state: "review", role: "reviewer" });

    expect((await latestReview(db.pool, item.id))?.id).toBe(second);
    expect((await latestReview(db.pool, item.id))?.result).toEqual(APPROVE);
    expect((await listReviews(db.pool, item.id)).map((review) => review.id)).toEqual([first, second]);
  });
});
