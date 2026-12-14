/**
 * add-acceptance-release tasks 5.1 to 5.3: a closed pull request, through the `command` task
 * (`command --pull-request <n>`, design.md, decisions 5, 15, 16 and 17), on the deploy fixture.
 */
import { environmentStatus, findOpenApproval, findWorkItemByIssue, listAttempts, openApproval, openAttempt, type WorkItemRow } from "@ceh/factory-ledger";
import { beforeEach, describe, expect, it } from "vitest";
import { handlePullRequestClosed, type PullRequestClosedContext } from "../src/commands/pull-request.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { APPROVAL_OUTPUT } from "../src/approval.ts";
import { handleIssueClosed } from "../src/commands/handle.ts";
import { qaAttemptPrefix } from "../src/qa-io.ts";
import { QA_ROLE } from "../src/qa-run.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { changeIdOf, reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { executionAlreadyExists, FakeEcsTasks, FakeExecutions, submitted, taskArn } from "./fake-executions.ts";
import { git } from "./work-item-fixture.ts";

const f = useDeployFixture("pull_request_closed");

let executions: FakeExecutions;
let ecsTasks: FakeEcsTasks;
beforeEach(() => {
  executions = new FakeExecutions();
  ecsTasks = new FakeEcsTasks();
});

function context(): PullRequestClosedContext {
  return { db: f.db.pool, forge: f.forge, target: TARGET, executions, ecsTasks, taskTokens: f.tokens };
}

const current = async (issueNumber: number): Promise<WorkItemRow | undefined> => findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);

/** A pull request from `head`, closed unmerged; returns its number. */
async function closed(head: string): Promise<number> {
  if (git(f.remote, "branch", "--list", head) === "") git(f.remote, "branch", head, "master");
  const pr = await f.forge.openPullRequest({ head, base: "master", title: head, body: "" });
  f.forge.closePullRequest(pr.number);
  return pr.number;
}

describe("a closed pull request reaches the command task (task 5.1)", { timeout: 60_000 }, () => {
  it("Scenario: Pull request of no work item is ignored", async () => {
    await reviewedWorkItem(f, 40);
    const before = await current(40);
    const number = await closed("someone-elses-branch");

    const outcome = await handlePullRequestClosed(context(), number);

    expect(outcome).toMatchObject({ outcome: "ignored" });
    expect(f.forge.comments).toEqual([]);
    expect(await current(40)).toEqual(before);
    expect(executions.stops).toEqual([]);
    expect(executions.starts).toEqual([]);
  });

  it("ignores the follow-up archive branch, a released or rejected work item, and a pull request still open", async () => {
    const item = await reviewedWorkItem(f, 40);
    const followUp = await closed(`archive-${changeIdOf(40)}`);
    expect(await handlePullRequestClosed(context(), followUp)).toMatchObject({ outcome: "ignored", workItem: { id: item.id } });

    const open = await f.forge.openPullRequest({ head: changeIdOf(40), base: "master", title: "open", body: "" });
    expect(await handlePullRequestClosed(context(), open.number)).toMatchObject({ outcome: "ignored" });
    f.forge.closePullRequest(open.number);

    for (const state of ["released", "rejected"]) {
      await f.db.pool.query("UPDATE work_items SET state = $2 WHERE id = $1", [item.id, state]);
      expect(await handlePullRequestClosed(context(), open.number)).toMatchObject({ outcome: "ignored", workItem: { state } });
    }
    expect(f.forge.comments).toEqual([]);
  });
});

const executionOf = (issueNumber: number) => `arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-${String(issueNumber)}-a1b2c3`;
const QA_TASK = taskArn("qa0123456789abcd");
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);

/** A reviewed work item of a cloud execution that asked for `test`, with its pull request open: it holds `test`, or waits. */
async function asking(issueNumber: number): Promise<{ workItem: WorkItemRow; pr: number }> {
  const item = await reviewedWorkItem(f, issueNumber);
  await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [item.id, executionOf(issueNumber)]);
  const pr = await f.forge.openPullRequest({ head: changeIdOf(issueNumber), base: "master", title: `Add thing ${String(issueNumber)}`, body: "" });
  f.forge.addIssue({ number: pr.number, title: pr.title });
  const found = await current(issueNumber);
  if (found === undefined) throw new Error("no work item");
  await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, found, `token-${String(issueNumber)}`);
  f.forge.comments.length = 0;
  return { workItem: (await current(issueNumber)) ?? found, pr: pr.number };
}

describe("rejection (task 5.2)", { timeout: 60_000 }, () => {
  it("Scenario: Pull request closed at acceptance rejects", async () => {
    const { workItem, pr } = await asking(40);
    await f.db.pool.query("UPDATE work_items SET state = 'awaiting-acceptance' WHERE id = $1", [workItem.id]);
    await openApproval(f.db.pool, { workItemId: workItem.id, taskToken: "acceptance-40", kind: "acceptance" });
    await asking(41);
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([41]);
    f.forge.closePullRequest(pr);

    const outcome = await handlePullRequestClosed(context(), pr);

    expect(outcome).toMatchObject({ outcome: "rejected" });
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(40)]);
    const { rows } = await f.db.pool.query<{ kind: string; state: string; outcome: string }>("SELECT kind, state, outcome FROM approvals WHERE work_item_id = $1", [workItem.id]);
    expect(rows).toEqual([{ kind: "acceptance", state: "closed", outcome: "rejected" }]);
    expect(await current(40)).toMatchObject({ state: "rejected", stoppedIn: "awaiting-acceptance" });
    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("token-41");
    // The issue stays open with one comment; nothing is pushed, merged or deployed.
    expect((await f.forge.getIssue(40)).state).toBe("open");
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatch(/rejected/);
    expect(comments[0]).toContain(`#${String(pr)}`);
    expect(f.forge.merges).toEqual([]);
    expect(executions.starts).toEqual([]);
  });

  it("Scenario: Pull request closed during QA rejects", async () => {
    const { workItem, pr } = await asking(40);
    await f.db.pool.query("UPDATE work_items SET state = 'qa' WHERE id = $1", [workItem.id]);
    await openAttempt(f.db.pool, { workItemId: workItem.id, state: "qa", role: QA_ROLE, storePrefix: qaAttemptPrefix(workItem.changeId, 1) });
    executions.histories.set(executionOf(40), [submitted(QA_TASK)]);
    f.forge.closePullRequest(pr);

    const outcome = await handlePullRequestClosed(context(), pr);

    expect(outcome).toMatchObject({ outcome: "rejected" });
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(40)]);
    expect(ecsTasks.stops.map((stop) => stop.taskArn)).toEqual([QA_TASK]);
    expect((await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === QA_ROLE)).toMatchObject([{ outcome: "aborted" }]);
    expect(await current(40)).toMatchObject({ state: "rejected", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    expect(await findOpenApproval(f.db.pool, workItem.id)).toBeUndefined();
  });

  it("takes a waiting work item out of the queue, stops nothing that has ended, and comments once when repeated", async () => {
    await asking(40);
    const { workItem, pr } = await asking(41);
    executions.statuses.set(executionOf(41), "SUCCEEDED");
    f.forge.closePullRequest(pr);

    expect(await handlePullRequestClosed(context(), pr)).toMatchObject({ outcome: "rejected" });
    expect(await handlePullRequestClosed(context(), pr)).toMatchObject({ outcome: "ignored" });

    expect(executions.stops).toEqual([]);
    expect((await status()).queue).toEqual([]);
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(await current(41)).toMatchObject({ id: workItem.id, state: "rejected" });
    expect(commentsOn(41)).toHaveLength(1);
  });
});

const releaseInput = (issueNumber: number) => JSON.stringify({ issueNumber, resume: true });

describe("merges by hand (task 5.3)", { timeout: 60_000 }, () => {
  /** #40 holds `test` and awaits acceptance, its approval open. */
  async function atAcceptance(): Promise<{ workItem: WorkItemRow; pr: number }> {
    const asked = await asking(40);
    await f.db.pool.query("UPDATE work_items SET state = 'awaiting-acceptance' WHERE id = $1", [asked.workItem.id]);
    await openApproval(f.db.pool, { workItemId: asked.workItem.id, taskToken: "acceptance-40", kind: "acceptance" });
    f.tokens.successes.length = 0;
    return asked;
  }

  it("Scenario: Hand merge at acceptance releases", async () => {
    const { workItem, pr } = await atAcceptance();
    await f.forge.mergeByHand(pr);

    const outcome = await handlePullRequestClosed(context(), pr);

    expect(outcome).toMatchObject({ outcome: "released" });
    expect(f.tokens.successes).toEqual([{ taskToken: "acceptance-40", output: APPROVAL_OUTPUT }]);
    expect(await current(40)).toMatchObject({ id: workItem.id, state: "releasing" });
    expect((await status()).holder?.issueNumber).toBe(40);
    // The paused execution goes on to Release: nothing is stopped, and no other execution starts.
    expect(executions.stops).toEqual([]);
    expect(executions.starts).toEqual([]);
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatch(/merged by hand/);
  });

  it("Scenario: Acceptance closed by a merge records it", async () => {
    const { workItem, pr } = await atAcceptance();
    await f.forge.mergeByHand(pr);

    await handlePullRequestClosed(context(), pr);

    const { rows } = await f.db.pool.query<{ kind: string; state: string; outcome: string; resolved_by: string }>("SELECT kind, state, outcome, resolved_by FROM approvals WHERE work_item_id = $1", [workItem.id]);
    expect(rows).toEqual([{ kind: "acceptance", state: "closed", outcome: "merged-by-hand", resolved_by: "pull-request-merged" }]);
  });

  it("Scenario: Hand merge while a role runs releases", async () => {
    const { workItem, pr } = await asking(40);
    await f.db.pool.query("UPDATE work_items SET state = 'qa' WHERE id = $1", [workItem.id]);
    await openAttempt(f.db.pool, { workItemId: workItem.id, state: "qa", role: QA_ROLE, storePrefix: qaAttemptPrefix(workItem.changeId, 1) });
    executions.histories.set(executionOf(40), [submitted(QA_TASK)]);
    await f.forge.mergeByHand(pr);

    const outcome = await handlePullRequestClosed(context(), pr);

    expect(outcome).toMatchObject({ outcome: "released" });
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(40)]);
    expect(ecsTasks.stops.map((stop) => stop.taskArn)).toEqual([QA_TASK]);
    expect((await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === QA_ROLE)).toMatchObject([{ outcome: "aborted" }]);
    expect(executions.starts).toEqual([{ name: `issue-40-release-${String(pr)}`, input: releaseInput(40) }]);
    expect(await current(40)).toMatchObject({ state: "releasing" });
    // It keeps `test`, the release lock (decision 6).
    expect((await status()).holder?.issueNumber).toBe(40);
  });

  it("Scenario: Hand merge without test waits for it", async () => {
    await asking(40);
    const { workItem, pr } = await asking(42);
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([42]);
    // #42 escalated: it left the queue, and nothing runs.
    await f.db.pool.query("DELETE FROM environment_queue WHERE work_item_id = $1", [workItem.id]).catch(() => undefined);
    await f.db.pool.query("UPDATE work_items SET state = 'escalated' WHERE id = $1", [workItem.id]);
    executions.statuses.set(executionOf(42), "FAILED");
    await f.forge.mergeByHand(pr);

    const outcome = await handlePullRequestClosed(context(), pr);

    expect(outcome).toMatchObject({ outcome: "released" });
    expect(executions.stops).toEqual([]);
    expect(executions.starts).toEqual([{ name: `issue-42-release-${String(pr)}`, input: releaseInput(42) }]);
    expect(await current(42)).toMatchObject({ state: "releasing" });
    // AcquireRelease, in the new execution, queues it behind #40 (task 6.4); until then #40 holds `test`.
    expect((await status()).holder?.issueNumber).toBe(40);
    expect((await status()).queue).toEqual([]);
  });

  it("a hand merge of a work item that waits for test takes it out of the queue, and a repeated delivery starts nothing more", async () => {
    await asking(40);
    const { pr } = await asking(41);
    await f.db.pool.query("UPDATE work_items SET state = 'awaiting-test' WHERE issue_number = 41");
    await f.forge.mergeByHand(pr);

    expect(await handlePullRequestClosed(context(), pr)).toMatchObject({ outcome: "released" });
    // The new execution has not run Adopt yet, so the start is repeated; its name is taken.
    executions.failNextStart = executionAlreadyExists();
    expect(await handlePullRequestClosed(context(), pr)).toMatchObject({ outcome: "released" });

    expect((await status()).queue).toEqual([]);
    expect(await current(41)).toMatchObject({ state: "releasing" });
    expect(executions.starts).toHaveLength(1);
    expect(commentsOn(41)).toHaveLength(1);
  });

  it("Scenario: Issue closed by the factory's merge changes nothing", async () => {
    const { workItem, pr } = await asking(40);
    await f.db.pool.query("UPDATE work_items SET state = 'releasing' WHERE id = $1", [workItem.id]);
    const head = await f.forge.getPullRequest(pr);
    await f.forge.mergePullRequest(pr, { sha: head.headSha, title: `Merge #${String(pr)}` });

    const outcome = await handleIssueClosed(context(), 40);

    expect(outcome.outcome).toBe("nothing");
    expect(await current(40)).toMatchObject({ state: "releasing" });
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(executions.stops).toEqual([]);
    expect(commentsOn(40)).toEqual([]);
  });
});
