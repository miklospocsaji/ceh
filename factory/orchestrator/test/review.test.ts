// The Review handler (add-reviewer task 4.3): a built work item on a temp remote, the real local
// ledger, an FsStore, and the reviewer and the classifier scripted in one fake role runner.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { listAttempts, listTasks, markTaskDone, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed } from "@ceh/factory-roles";
import { yamlLimits } from "@ceh/factory-roles/testing";
import { describe, expect, it } from "vitest";
import { NotApplicable } from "../src/approval.ts";
import { worktreePath } from "../src/git.ts";
import { openPr } from "../src/open-pr.ts";
import { MAX_REVIEW_ROUNDS, review, type ReviewOutcome } from "../src/review.ts";
import { testTarget } from "@ceh/factory-target/testing";
import { classified, currentWorkItem, useBuildHarness } from "./build-harness.ts";
import type { FakeStep } from "./fake-role-runner.ts";
import { APPROVE, builtWorkItem as builtFixture, finding, ownerPush, reviewed } from "./review-fixture.ts";
import { CHANGE, CHANGE_ID, git, remoteHead, subjectsSince, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const f = useWorkItemFixture("review");
const builds = useBuildHarness(f);

const SHA = "0123456789abcdef0123456789abcdef01234567";
const builtWorkItem = (): Promise<WorkItemRow> => builtFixture(f, builds);

async function runReview(steps: FakeStep[]): Promise<{ outcome: ReviewOutcome; calls: ReturnType<typeof builds.review>["calls"] }> {
  const r = builds.review(steps);
  const outcome = await review(r.ctx, await currentWorkItem(f));
  return { outcome, calls: r.calls };
}

const attemptsOf = async (role: string) => (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).filter((attempt) => attempt.role === role);
const statuses = async () => (await listTasks(f.db.pool, (await currentWorkItem(f)).id)).map((task) => [task.taskId, task.status]);

/** Ticks the reopened tasks in the ledger again, as their rebuild would. */
async function rebuilt(tasks: readonly string[]): Promise<void> {
  const workItem = await currentWorkItem(f);
  for (const task of tasks) await markTaskDone(f.db.pool, workItem.id, task, SHA);
}

describe("review", { timeout: 120_000 }, () => {
  it("Scenario: Review runs after the last task", async () => {
    await builtWorkItem();
    expect((await currentWorkItem(f)).state).toBe("build");
    let during: { dir: string; files: string[]; mode: number } | undefined;
    const inputDir = join(f.home, "review", CHANGE_ID, "1");
    const steps: FakeStep[] = [
      {
        ...APPROVE,
        during: () => {
          during = { dir: inputDir, files: readdirSync(inputDir).sort(), mode: statSync(inputDir).mode & 0o777 };
          return Promise.resolve();
        },
      },
    ];

    const { outcome, calls } = await runReview(steps);

    expect(outcome).toMatchObject({ kind: "approve", workItem: { state: "reviewing" } });
    expect((await currentWorkItem(f)).state).toBe("reviewing");
    // One reviewer attempt in state review, with its review as its result.
    const reviews = await attemptsOf("reviewer");
    expect(reviews).toEqual([expect.objectContaining({ state: "review", outcome: "succeeded", result: { verdict: "approve", findings: [] } })]);
    // The session ran in the worktree at the branch head, with the input folder to read beside it.
    expect(calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(calls[0]?.item.worktree).toBe(worktreePath(CHANGE_ID, f.home));
    expect(calls[0]?.item.inputDir).toBe(inputDir);
    expect(calls[0]?.item.prompt).toContain(inputDir);
    expect(calls[0]?.item.prompt).toContain(remoteHead(f));
    expect(during).toEqual({ dir: inputDir, files: ["README.md", "already-passing.json", "diff.patch", "gates", "issue.md", "tasks.json"], mode: 0o555 });
    // The artifact store holds the input folder and the review; the local folder is gone.
    const store = builds.store();
    expect(await store.exists(`work-items/${CHANGE_ID}/review/1/input/diff.patch`)).toBe(true);
    expect(JSON.parse(await store.get(`work-items/${CHANGE_ID}/review/1/review.json`))).toEqual({ verdict: "approve", findings: [] });
    expect(existsSync(inputDir)).toBe(false);
    // The attempt names its prefix, and the head the review read is beside its review.
    expect(reviews[0]?.storePrefix).toBe(`work-items/${CHANGE_ID}/review/1`);
    expect(await store.get(`work-items/${CHANGE_ID}/review/1/commit.txt`)).toBe(`${remoteHead(f)}\n`);
  });

  it("Scenario: Approving review goes on to the pull request", async () => {
    await builtWorkItem();
    const { outcome, calls } = await runReview([reviewed("approve", [finding("minor", "1.2")])]);

    expect(outcome.kind).toBe("approve");
    // The pull request opens after it.
    expect(await openPr({ db: f.db.pool, forge: f.forge, target: TARGET, store: builds.store() }, await currentWorkItem(f))).toMatchObject({ kind: "advance", workItem: { state: "pr-open" } });
    expect(f.forge.pullRequests).toHaveLength(1);
    // No task is reopened and the classifier does not run.
    expect(await statuses()).toEqual([
      ["1.1", "done"],
      ["1.2", "done"],
      ["2.1", "done"],
    ]);
    expect(calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(await attemptsOf("failure-classifier")).toEqual([]);
  });

  it("finds a finished review on a repeated Review and does not run the session again", async () => {
    await builtWorkItem();
    await runReview([APPROVE]);
    const { outcome, calls } = await runReview([]);
    expect(outcome.kind).toBe("approve");
    expect(calls).toEqual([]);
    expect(await attemptsOf("reviewer")).toHaveLength(1);
  });

  it("refuses a work item with unfinished tasks", async () => {
    await builtWorkItem();
    await f.db.pool.query("UPDATE tasks SET status = 'pending', done_commit = NULL WHERE task_id = '2.1'");
    await expect(runReview([APPROVE])).rejects.toBeInstanceOf(NotApplicable);
  });

  it("Scenario: Invalid review is retried", async () => {
    await builtWorkItem();
    let state: string | undefined;
    const second: FakeStep = {
      ...APPROVE,
      during: async () => {
        state = (await currentWorkItem(f)).state;
      },
    };

    const { outcome, calls } = await runReview([reviewed("changes-requested", [finding("major", "9.9")]), second]);

    expect(outcome.kind).toBe("approve");
    expect(calls.map((call) => call.role)).toEqual(["reviewer", "reviewer"]);
    expect(calls[0]?.evidence).toBeUndefined();
    expect(calls[1]?.evidence?.reason).toBe("invalid-result");
    expect(calls[1]?.evidence?.evidence).toContain("9.9");
    expect(calls[1]?.item.prompt).toContain("9.9");
    expect(state).toBe("reviewing");
    // A fresh input folder per attempt.
    expect(calls[1]?.item.inputDir).toBe(join(f.home, "review", CHANGE_ID, "2"));
  });

  it("Scenario: Finding with an unknown task is refused", async () => {
    await builtWorkItem();
    await runReview([reviewed("changes-requested", [finding("major", "9.9")]), APPROVE]);
    const [first] = await attemptsOf("reviewer");
    expect(first).toMatchObject({ outcome: "failed", failureReason: "invalid-result" });
  });

  it("escalates after three failed reviewer attempts", async () => {
    await builtWorkItem();
    const fail: FakeStep = { fail: new AttemptFailed("invalid-result", "no structured output") };
    const { outcome, calls } = await runReview([fail, fail, fail]);
    expect(outcome).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "reviewing" } });
    expect(calls).toHaveLength(3);
  });

  it("Scenario: Reviewer stopped on a limit escalates at once", async () => {
    await builtWorkItem();
    const { outcome, calls } = await runReview([{ fail: new AttemptFailed("max-turns", "error_max_turns") }, APPROVE]);
    expect(calls).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing" });
  });

  it("Scenario: Escalation names the reviewer's turn cap", async () => {
    await builtWorkItem();
    const comments = f.forge.comments.length;
    await runReview([{ fail: new AttemptFailed("max-turns", "error_max_turns") }]);
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    for (const text of ["`reviewer`", "`maxTurns`", String(yamlLimits("reviewer.yaml").maxTurns), "`factory/roles/reviewer.yaml`"]) expect(body).toContain(text);
  });

  it("Scenario: Review is classified with one label", async () => {
    await builtWorkItem();
    const findings = [finding("major", "1.2", "code", "Books without a title are dropped."), finding("minor", "1.1", "test", "Name the case.")];
    const { calls } = await runReview([reviewed("changes-requested", findings), classified("bug", "Both findings are fixable in the tasks' own files.")]);

    expect(calls.map((call) => call.role)).toEqual(["reviewer", "failure-classifier"]);
    expect(calls[1]?.item.prompt).toContain("Books without a title are dropped.");
    const classifier = await attemptsOf("failure-classifier");
    expect(classifier).toEqual([expect.objectContaining({ state: "review", outcome: "succeeded" })]);
    const [reviewAttempt] = await attemptsOf("reviewer");
    expect(reviewAttempt?.classification).toEqual({ kind: "bug", evidence: "Both findings are fixable in the tasks' own files." });
  });

  it("Scenario: Infra label on a review counts as a bug", async () => {
    await builtWorkItem();
    const { outcome } = await runReview([reviewed("changes-requested", [finding("major", "1.2")]), classified("infra", "The registry was down.")]);
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { state: "build" } });
  });

  it("Scenario: Test defect on a review counts as a bug", async () => {
    await builtWorkItem();
    const { outcome } = await runReview([reviewed("changes-requested", [finding("major", "1.2")]), classified("test-defect", "The test's mock is wrong.")]);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { state: "build" } });
    const [reviewAttempt] = await attemptsOf("reviewer");
    const label = reviewAttempt?.classification as { kind: string; evidence: string };
    expect(label.kind).toBe("bug");
    expect(label.evidence).toContain("`test-defect`");
    expect(label.evidence).toContain("The test's mock is wrong.");
    expect(f.forge.comments.at(-1)?.body).toContain("`bug`");
  });

  it("counts a failed classifier as a bug", async () => {
    await builtWorkItem();
    const { outcome } = await runReview([reviewed("changes-requested", [finding("major", "1.1")]), { fail: new AttemptFailed("budget", "error_max_budget_usd") }]);
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.1"] });
  });

  it("Scenario: Finding without a task reopens the last task", async () => {
    await builtWorkItem();
    const { outcome } = await runReview([reviewed("changes-requested", [finding("blocker", null)]), classified("bug", "Fixable.")]);
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["2.1"] });
    expect(await statuses()).toEqual([
      ["1.1", "done"],
      ["1.2", "done"],
      ["2.1", "pending"],
    ]);
  });

  it("Scenario: Fix round is announced on the issue", async () => {
    const workItem = await builtWorkItem();
    const head = remoteHead(f);
    const comments = f.forge.comments.length;
    const findings = [finding("major", "2.1", "code", "The report counts skipped lookups."), finding("blocker", "1.2", "test", "The test asserts nothing."), finding("minor", "1.1")];

    const { outcome } = await runReview([reviewed("changes-requested", findings), classified("bug", "Fixable in the tasks.")]);

    // Reopened in plan order.
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.1", "1.2", "2.1"] });
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain("Review round 1");
    for (const text of ["major", "blocker", "minor", "2.1", "1.2", "code", "test", "The report counts skipped lookups.", "The test asserts nothing.", "`bug`"]) expect(body, text).toContain(text);
    expect(body).toContain("Reopened tasks: 1.1, 1.2, 2.1.");

    // One commit unticks them in tasks.md, as the bot, with the review attempt in its trailer.
    const [reviewAttempt] = await attemptsOf("reviewer");
    expect(subjectsSince(f, head)).toEqual([`chore(${CHANGE_ID}): reopen tasks 1.1, 1.2, 2.1 for review round 1`]);
    expect(git(f.remote, "log", "-1", "--format=%B", `refs/heads/${CHANGE_ID}`)).toContain(`Factory-Review: ${reviewAttempt?.id ?? "?"}`);
    const tasksMd = git(f.remote, "show", `refs/heads/${CHANGE_ID}:${CHANGE}/tasks.md`);
    for (const line of ["- [ ] 1.1 Parse the lookups", "- [ ] 1.2 Parse the books", "- [ ] 2.1 Report the import"]) expect(tasksMd).toContain(line);
    // In the ledger, pending and named by the review.
    const tasks = await listTasks(f.db.pool, workItem.id);
    expect(tasks.map((task) => [task.status, task.reopenedBy])).toEqual([
      ["pending", reviewAttempt?.id],
      ["pending", reviewAttempt?.id],
      ["pending", reviewAttempt?.id],
    ]);
  });

  it("Scenario: Third changes-requested escalates", async () => {
    await builtWorkItem();
    const bug = classified("bug", "Fixable.");
    expect(MAX_REVIEW_ROUNDS).toBe(2);

    const first = await runReview([reviewed("changes-requested", [finding("major", "1.2")]), bug]);
    expect(first.outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect((await currentWorkItem(f)).reviewRounds).toBe(1);
    await rebuilt(["1.2"]);
    const second = await runReview([reviewed("changes-requested", [finding("major", "2.1")]), bug]);
    expect(second.outcome).toMatchObject({ kind: "fix-round", tasks: ["2.1"] });
    expect((await currentWorkItem(f)).reviewRounds).toBe(2);
    await rebuilt(["2.1"]);
    const comments = f.forge.comments.length;

    const third = await runReview([reviewed("changes-requested", [finding("blocker", "1.1", "code", "The third review's finding.")])]);

    expect(third.outcome).toMatchObject({ kind: "escalate" });
    expect(third.calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing", reviewRounds: 3 });
    expect((await statuses()).every(([, status]) => status === "done")).toBe(true);
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain("The third review's finding.");
    expect(body).toMatch(/round limit \(2\) is reached/);
  });

  it("Scenario: Spec ambiguity from review escalates", async () => {
    await builtWorkItem();
    const comments = f.forge.comments.length;
    const question = "The spec does not say whether a book without lookups is reported.";

    const { outcome } = await runReview([reviewed("changes-requested", [finding("major", "2.1", "code", "Books without lookups are reported.")]), classified("spec-ambiguity", question)]);

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing" });
    expect((await statuses()).every(([, status]) => status === "done")).toBe(true);
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain("Books without lookups are reported.");
    expect(body).toContain(question);
    expect(body).toContain(CHANGE_ID);
  });
});

describe("a review counts only for the head it read (task 7.1a)", { timeout: 120_000 }, () => {
  const CHANGES = reviewed("changes-requested", [finding("major", "1.2")]);
  const INVALID: FakeStep = { result: { verdict: "maybe" } };

  it("runs the reviewer again for a finished review with no commit.txt, as every review before the fix", async () => {
    await builtWorkItem();
    await runReview([APPROVE]);
    // A review written before the fix: its attempt names no prefix, so it has no commit.txt.
    await f.db.pool.query("UPDATE attempts SET store_prefix = NULL WHERE role = 'reviewer'");

    const { outcome, calls } = await runReview([APPROVE]);

    expect(outcome.kind).toBe("approve");
    expect(calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect((await attemptsOf("reviewer")).map((attempt) => attempt.outcome)).toEqual(["succeeded", "succeeded"]);
  });

  it("runs the reviewer again on the new head for a finished review of an older head", async () => {
    await builtWorkItem();
    await runReview([APPROVE]);
    const head = ownerPush(f);

    const { outcome, calls } = await runReview([APPROVE]);

    expect(outcome.kind).toBe("approve");
    expect(calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(calls[0]?.item.prompt).toContain(head);
    expect(await builds.store().get(`work-items/${CHANGE_ID}/review/2/commit.txt`)).toBe(`${head}\n`);
  });

  it("does not count a stale review as a failed reviewer attempt", async () => {
    await builtWorkItem();
    await runReview([APPROVE]);
    ownerPush(f);

    // Two invalid results, then a third attempt: the stale review used none of the three.
    const { outcome, calls } = await runReview([INVALID, INVALID, APPROVE]);

    expect(outcome.kind).toBe("approve");
    expect(calls).toHaveLength(3);
  });

  it("does not route a stale changes-requested review that was not routed, nor count it as a round", async () => {
    await builtWorkItem();
    // The review requests changes, then the task crashes before the classifier answers.
    const crash = builds.review([], {
      runRole: (role) => (role.name === "reviewer" ? Promise.resolve({ verdict: "changes-requested", findings: [finding("major", "1.1")] }) : Promise.reject(new Error("the task crashed"))),
    });
    await expect(review(crash.ctx, await currentWorkItem(f))).rejects.toThrow("the task crashed");
    expect(await statuses()).toEqual([
      ["1.1", "done"],
      ["1.2", "done"],
      ["2.1", "done"],
    ]);
    ownerPush(f);

    const { outcome } = await runReview([CHANGES, classified("bug", "Fixable.")]);

    // Only the new review's task is reopened, in round 1.
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { reviewRounds: 1 } });
    expect(await statuses()).toEqual([
      ["1.1", "done"],
      ["1.2", "pending"],
      ["2.1", "done"],
    ]);
  });

  it("finishes routing a review whose tasks are reopened, though its reopening commit moved the head", async () => {
    await builtWorkItem();
    expect((await runReview([CHANGES, classified("bug", "Fixable.")])).outcome.kind).toBe("fix-round");
    // The task crashed after reopening, before the work item left reviewing.
    await f.db.pool.query("UPDATE work_items SET state = 'reviewing' WHERE id = $1", [(await currentWorkItem(f)).id]);

    const { outcome, calls } = await runReview([]);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { reviewRounds: 1 } });
    expect(calls).toEqual([]);
  });
});
