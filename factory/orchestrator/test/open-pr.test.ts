// Open PR (add-build-loop task 3.9; add-reviewer task 4.7): one pull request for the change branch
// once Review approved, with the approving review posted on it as one COMMENT review.
import { execFileSync } from "node:child_process";
import { closeAttempt, listAttempts, listTasks, markTaskDone, openAttempt, recordComment, setQaRounds } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { NotApplicable } from "../src/approval.ts";
import { openPr } from "../src/open-pr.ts";
import { renderPullRequestBody } from "../src/pr-body.ts";
import { review } from "../src/review.ts";
import { buildTask, classified, CODE, codeFor, currentWorkItem, TESTS, testsFor, useBuildHarness } from "./build-harness.ts";
import type { FakeStep } from "./fake-role-runner.ts";
import { APPROVE, finding, ownerPush, reviewed } from "./review-fixture.ts";
import { CHANGE_ID, ISSUE, plannedWorkItem, useWorkItemFixture } from "./work-item-fixture.ts";
import { testTarget } from "@ceh/factory-target/testing";

const TARGET = testTarget();
const SHA = "0123456789abcdef0123456789abcdef01234567";

const f = useWorkItemFixture("open_pr");
const builds = useBuildHarness(f);

/** The fixture's plan, both tasks built and ticked. */
async function builtWorkItem() {
  const workItem = await plannedWorkItem(f);
  const h = builds.create([TESTS, CODE, testsFor("app/domain/test/books.test.ts", "app/domain/src/books.ts", "Books are imported"), codeFor("app/domain/src/books.ts")]);
  expect((await buildTask(f, h, "1.1")).at(-1)?.kind).toBe("done");
  expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
  expect((await listTasks(f.db.pool, workItem.id)).map((task) => task.status)).toEqual(["done", "done"]);
  return workItem;
}

async function runReview(steps: FakeStep[]) {
  return review(builds.review(steps).ctx, await currentWorkItem(f));
}

/** Built and reviewed: the review approved, and the work item is `reviewing`. */
async function approvedWorkItem(approval: FakeStep = APPROVE) {
  const workItem = await builtWorkItem();
  expect((await runReview([approval])).kind).toBe("approve");
  return workItem;
}

const open = (target = TARGET) => async () => openPr({ db: f.db.pool, forge: f.forge, target, store: builds.store() }, await currentWorkItem(f));

describe("open-pr", { timeout: 60_000 }, () => {
  it("Scenario: Pull request is opened once", async () => {
    await approvedWorkItem();
    const comments = f.forge.comments.length;

    const first = await open()();
    const second = await open()();

    expect(first).toMatchObject({ kind: "advance", workItem: { state: "pr-open" } });
    expect(second).toMatchObject({ kind: "advance", workItem: { state: "pr-open" } });
    expect((await currentWorkItem(f)).state).toBe("pr-open");

    // Exactly one pull request, from the change branch into master.
    expect(f.forge.pullRequests).toHaveLength(1);
    const [pr] = f.forge.pullRequests;
    expect(pr).toMatchObject({ head: CHANGE_ID, base: "master" });
    expect(pr?.title).toContain(CHANGE_ID);
    // Its body lists the tasks, the review rounds, each role's cost and the issue.
    const body = pr?.body ?? "";
    expect(body).toContain("1.1");
    expect(body).toContain("Parse the lookups");
    expect(body).toContain("1.2");
    expect(body).toContain("Parse the books");
    expect(body).toContain("## Review");
    for (const role of ["proposal-author", "planner", "test-author", "implementer", "reviewer"]) expect(body).toContain(role);
    expect(body).toMatch(/tokens/);
    expect(body).toMatch(/\$\d+\.\d{2}/);
    expect(body).toContain(`#${String(ISSUE.number)}`);

    // One comment on the issue, linking it.
    expect(f.forge.comments).toHaveLength(comments + 1);
    expect(f.forge.comments.at(-1)).toMatchObject({ issueNumber: ISSUE.number, body: expect.stringContaining(pr?.url ?? "no url") as unknown });
  });

  it("Scenario: Pull request targets the default branch", async () => {
    await approvedWorkItem();
    // A repository whose default branch is not master.
    execFileSync("git", ["branch", "main", "master"], { cwd: f.remote });

    await open(testTarget({ defaultBranch: "main" }))();

    expect(f.forge.pullRequests).toHaveLength(1);
    expect(f.forge.pullRequests[0]).toMatchObject({ head: CHANGE_ID, base: "main" });
  });

  it("Scenario: No pull request before Review approves", async () => {
    await builtWorkItem();
    expect((await runReview([reviewed("changes-requested", [finding("major", "1.2")]), classified("bug", "Fixable.")])).kind).toBe("fix-round");
    // The reopened task is done again, but the latest review requested changes.
    await markTaskDone(f.db.pool, (await currentWorkItem(f)).id, "1.2", SHA);
    await f.db.pool.query("UPDATE work_items SET state = 'reviewing' WHERE issue_number = $1", [ISSUE.number]);

    await expect(open()()).rejects.toBeInstanceOf(NotApplicable);
    expect(f.forge.pullRequests).toEqual([]);
  });

  it("Scenario: Pull request refuses an approval of another head", async () => {
    await approvedWorkItem();
    ownerPush(f);

    await expect(open()()).rejects.toBeInstanceOf(NotApplicable);
    expect(f.forge.pullRequests).toEqual([]);
    expect((await currentWorkItem(f)).state).toBe("reviewing");
  });

  it("refuses an approval with no commit.txt, as a review written before task 7.1a", async () => {
    await approvedWorkItem();
    await f.db.pool.query("UPDATE attempts SET store_prefix = NULL WHERE role = 'reviewer'");

    await expect(open()()).rejects.toThrow(/older head|no record/);
    expect(f.forge.pullRequests).toEqual([]);
  });

  it("refuses a built work item that has not been reviewed", async () => {
    await builtWorkItem();
    await expect(open()()).rejects.toThrow(/build/);
    expect(f.forge.pullRequests).toEqual([]);
  });

  it("Scenario: Review is posted as a comment review", async () => {
    const minors = [finding("minor", "1.1", "code", "Rename parse to parseLookups."), finding("minor", null, "test", "Name the empty case.")];
    await approvedWorkItem(reviewed("approve", minors));

    await open()();
    await open()();

    const pr = f.forge.pullRequests[0];
    const reviews = f.forge.reviews.get(pr?.number ?? -1) ?? [];
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ author: "ceh-app[bot]", state: "COMMENTED" });
    for (const text of ["Rename parse to parseLookups.", "Name the empty case.", "minor", "1.1", "app/domain/src/lookups.ts:3", "test", "code"]) expect(reviews[0]?.body, text).toContain(text);
  });

  it("Scenario: Approving review with no findings is posted", async () => {
    await approvedWorkItem();
    await open()();
    const reviews = f.forge.reviews.get(f.forge.pullRequests[0]?.number ?? -1) ?? [];
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.state).toBe("COMMENTED");
    expect(reviews[0]?.body).toMatch(/approved with no findings/i);
  });

  it("Scenario: Pull request body summarises the review rounds", async () => {
    await builtWorkItem();
    const three = [finding("blocker", "1.2"), finding("major", "1.1"), finding("minor", "1.1")];
    expect((await runReview([reviewed("changes-requested", three), classified("bug", "Fixable.")])).kind).toBe("fix-round");
    const workItem = await currentWorkItem(f);
    for (const task of ["1.1", "1.2"]) await markTaskDone(f.db.pool, workItem.id, task, SHA);
    expect((await runReview([APPROVE])).kind).toBe("approve");

    await open()();

    const body = f.forge.pullRequests[0]?.body ?? "";
    const section = body.slice(body.indexOf("## Review"));
    expect(section).toContain("Review approved in round 2.");
    expect(section).toMatch(/Round 1: `changes-requested`, 3 findings \(1 blocker, 1 major, 1 minor\), labelled `bug`/);
    expect(section).toMatch(/Round 2: `approve`, no findings/);
  });

  it("Scenario: Pull request says what its cost means", async () => {
    // Every attempt in api-key mode: the cost was charged to the factory's API key.
    const body = await prBodyWithAuthMode("api-key");
    expect(body).toContain("charged to the factory's API key");
    expect(body).not.toMatch(/no money/i);
  });

  it("says no money was charged per token when every attempt ran on the subscription", async () => {
    const body = await prBodyWithAuthMode("subscription");
    expect(body).toContain("no money was charged per token");
    expect(body).not.toContain("API key");
  });

  it("refuses a work item whose tasks are not all done", async () => {
    await plannedWorkItem(f);

    await expect(open()()).rejects.toThrow(/build/);
    expect(f.forge.pullRequests).toEqual([]);
  });
});

/** Builds and approves a planned work item, sets every attempt's auth mode, opens its PR and returns the body. */
async function prBodyWithAuthMode(mode: "api-key" | "subscription"): Promise<string> {
  const workItem = await approvedWorkItem();
  await f.db.pool.query("UPDATE attempts SET auth_mode = $2 WHERE work_item_id = $1", [workItem.id, mode]);

  await open()();
  return f.forge.pullRequests.at(-1)?.body ?? "";
}

describe("the pull request body (add-acceptance-release task 4.5)", { timeout: 60_000 }, () => {

  it("Scenario: Pull request body shows the latest cost", async () => {
    // add-acceptance-release task 4.5: the body is rewritten from the ledger at every OpenPullRequest.
    const workItem = await approvedWorkItem();
    await open()();
    const before = f.forge.pullRequests[0]?.body ?? "";
    expect(before).toContain("QA rounds: 0");

    // A QA fix round rebuilt task 1.2 at a new commit, for $1.25 more, and Review approved the head again.
    const NEW = "fedcba9876543210fedcba9876543210fedcba98";
    await f.db.pool.query("UPDATE tasks SET status = 'pending', done_commit = NULL WHERE work_item_id = $1 AND task_id = '1.2'", [workItem.id]);
    await markTaskDone(f.db.pool, workItem.id, "1.2", NEW);
    const fix = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "build", role: "implementer", taskId: "1.2" });
    await closeAttempt(f.db.pool, fix.id, { outcome: "succeeded" });
    await f.db.pool.query("UPDATE attempts SET cost_usd_estimate = 1.25 WHERE id = $1", [fix.id]);
    await setQaRounds(f.db.pool, workItem.id, 1);
    await f.db.pool.query("UPDATE work_items SET state = 'reviewing' WHERE id = $1", [workItem.id]);
    const total = (await listAttempts(f.db.pool, workItem.id)).reduce((sum, attempt) => sum + (attempt.costUsdEstimate ?? 0), 0);

    await open()();

    expect(f.forge.pullRequests).toHaveLength(1);
    const body = f.forge.pullRequests[0]?.body ?? "";
    expect(body).toContain(`- [x] 1.2 Parse the books (${NEW.slice(0, 7)})`);
    expect(body).toContain("QA rounds: 1");
    expect(body).toContain(`**$${total.toFixed(2)}**`);
    expect(body).not.toBe(before);
  });

  it("Scenario: Reused pull request is not announced again", async () => {
    await approvedWorkItem();
    await open()();
    const announced = f.forge.comments.filter((comment) => comment.body.includes("opened a pull request")).length;
    expect(announced).toBe(1);
    const workItem = await currentWorkItem(f);
    // A fix round, or a resumed work item, passes OpenPullRequest again with its pull request open.
    await f.db.pool.query("UPDATE work_items SET state = 'reviewing' WHERE id = $1", [workItem.id]);
    const pr = f.forge.pullRequests[0];
    if (pr === undefined) throw new Error("no pull request");
    pr.body = "stale";

    expect(await open()()).toMatchObject({ kind: "advance", workItem: { state: "pr-open" } });

    expect(f.forge.comments.filter((comment) => comment.body.includes("opened a pull request"))).toHaveLength(1);
    expect(f.forge.pullRequests[0]?.body).toContain("## Tasks");
  });

  it("renders the acceptance revisions and, once released, the production commit", async () => {
    const workItem = await approvedWorkItem();
    await open()();
    await recordComment(f.db.pool, {
      workItemId: workItem.id,
      repository: TARGET.repository,
      issueNumber: ISSUE.number,
      githubCommentId: 777,
      author: TARGET.owner,
      verb: "revise",
      body: "/revise say Import",
      outcome: "applied",
      stateMet: "awaiting-acceptance",
    });

    const body = await renderPullRequestBody({ db: f.db.pool }, await currentWorkItem(f), { productionCommit: SHA });

    expect(body).toContain("Acceptance revisions: 1");
    expect(body).toContain("## Release");
    expect(body).toContain(SHA);
  });
});
