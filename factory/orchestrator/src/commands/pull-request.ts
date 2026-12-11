/**
 * A closed pull request (`command --pull-request <n>`; add-acceptance-release, decision 15). The
 * webhook routes every `pull_request.closed` of the target's repository here, whoever closed it.
 * The task reads the pull request from the forge, never from the delivery, and finds the work item
 * by the head branch: the change id, or `archive-<change-id>` for a release's follow-up:
 * - unmerged, on the change branch: the work item is rejected (decision 16)
 * - merged, on the change branch: the change is released (decision 5)
 * - merged or closed, on the follow-up branch: nothing; Merge reads it
 * - a pull request still open, no work item, or one `released` or `rejected`: nothing, and no reply
 */
import { abortOpenAttempts, closeApproval, findOpenApproval, findWorkItemByChangeId, inTransaction, lockWorkItem, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import type { PullRequestStatus } from "@ceh/factory-forge";
import { AWAITING_ACCEPTANCE } from "../acceptance.ts";
import { approve } from "../approval.ts";
import { leaveTestQueueLocked } from "../test-environment.ts";
import { releaseExecutionName } from "./executions.ts";
import { requireTaskTokens, stopExecution, stopWorkItem, type ClosedContext } from "./handle.ts";
import { mergedByHandComment, rejectedComment } from "./replies.ts";

/** The branch a release's follow-up pull request archives a hand-merged change on (decision 18). */
export const ARCHIVE_BRANCH_PREFIX = "archive-";

export type PullRequestClosedContext = ClosedContext;

/**
 * - `ignored`: nothing changed and nothing was posted; `reason` says why, for the log.
 * - `rejected`: the work item is `rejected`.
 * - `released`: the change goes on to Release.
 */
export type PullRequestClosedOutcome =
  | { outcome: "ignored"; reason: string; workItem?: WorkItemRow }
  | { outcome: "rejected"; workItem: WorkItemRow; stopTaskError?: unknown; handoverError?: unknown }
  | { outcome: "released"; workItem: WorkItemRow; stopTaskError?: unknown };

/** The states a closed pull request no longer changes. */
const DONE: readonly string[] = ["released", "rejected"];
/** Who closed an approval when its pull request was closed unmerged: the delivery is not read, so a fixed name. */
const REJECTED_BY = "pull-request-closed";
/** Who closed an approval when its pull request was merged by hand. */
const MERGED_BY = "pull-request-merged";
const RELEASING = "releasing";

export async function handlePullRequestClosed(ctx: PullRequestClosedContext, number: number): Promise<PullRequestClosedOutcome> {
  const pr = await ctx.forge.getPullRequest(number);
  if (pr.state !== "closed") return { outcome: "ignored", reason: `pull request #${String(number)} is open` };
  const followUp = pr.headRef.startsWith(ARCHIVE_BRANCH_PREFIX);
  const changeId = followUp ? pr.headRef.slice(ARCHIVE_BRANCH_PREFIX.length) : pr.headRef;
  const workItem = await findWorkItemByChangeId(ctx.db, ctx.target.repository, changeId);
  if (workItem === undefined || (!followUp && workItem.branch !== pr.headRef)) {
    return { outcome: "ignored", reason: `pull request #${String(number)} is from ${pr.headRef}, no work item's branch` };
  }
  if (followUp) return { outcome: "ignored", reason: `pull request #${String(number)} is the follow-up of ${workItem.changeId}, which Merge reads`, workItem };
  if (DONE.includes(workItem.state)) return { outcome: "ignored", reason: `work item ${workItem.changeId} is ${workItem.state}`, workItem };
  if (!pr.merged) return reject(ctx, workItem, pr);
  return releaseByHand(ctx, workItem, pr);
}

type HandMerge =
  | { kind: "done"; workItem: WorkItemRow }
  | { kind: "underway"; workItem: WorkItemRow }
  | { kind: "resumed"; workItem: WorkItemRow }
  | { kind: "start"; workItem: WorkItemRow; announce: boolean; from: string; stopTaskError?: unknown };

/**
 * A merge by hand releases the change, whatever its state (decisions 5, 6 and 17). At acceptance
 * it is `/approve`: the approval is closed `merged-by-hand` and the paused execution goes on to
 * Release. Otherwise a running execution and its task are stopped as `/abort` stops them, its open
 * attempts closed `aborted`, the work item leaves `test`'s queue (a holder keeps `test`, the
 * release lock) and becomes `releasing`, and a new execution, `issue-<n>-release-<pr>`, starts:
 * its Adopt enters Release, which waits for `test` first. A `releasing` work item whose execution
 * runs is the factory's own merge, or one already handled: nothing more. One whose execution has
 * ended had its start lost, so it is started again, under the same name; a name taken already
 * counts as started.
 */
async function releaseByHand(ctx: PullRequestClosedContext, item: WorkItemRow, pr: PullRequestStatus): Promise<PullRequestClosedOutcome> {
  if (item.executionArn === null) return { outcome: "ignored", reason: `work item ${item.changeId} is a local run's`, workItem: item };
  const { executions } = ctx;
  if (executions === undefined) throw new Error("no Step Functions client configured");
  const decided = await inTransaction(ctx.db, async (tx): Promise<HandMerge> => {
    const locked = await lockWorkItem(tx, ctx.target.repository, item.issueNumber);
    if (locked === undefined || DONE.includes(locked.state)) return { kind: "done", workItem: locked ?? item };
    const arn = locked.executionArn ?? "";
    const running = (await executions.describe(arn)).status === "RUNNING";
    if (locked.state === RELEASING) return running ? { kind: "underway", workItem: locked } : { kind: "start", workItem: locked, announce: false, from: RELEASING };
    if (locked.state === AWAITING_ACCEPTANCE && running) {
      const approved = await approve({ db: tx, forge: ctx.forge, target: ctx.target, taskTokens: requireTaskTokens(ctx) }, locked, MERGED_BY, "merged-by-hand");
      if (approved.kind === "resumed") return { kind: "resumed", workItem: approved.workItem };
      // A token Step Functions no longer takes: the execution is stopped, and a new one releases.
    }
    const stopTaskError = running ? await stopExecution({ ...ctx, db: tx }, arn, `The work item's pull request #${String(pr.number)} was merged by hand.`) : undefined;
    await abortOpenAttempts(tx, locked.id);
    const open = await findOpenApproval(tx, locked.id);
    if (open !== undefined) await closeApproval(tx, locked.id, MERGED_BY, open.kind === "acceptance" ? "merged-by-hand" : "aborted");
    await leaveTestQueueLocked({ db: tx, target: ctx.target }, locked);
    const moved = await setWorkItemState(tx, locked.id, RELEASING, { from: locked.state });
    return { kind: "start", workItem: moved, announce: true, from: locked.state, ...(stopTaskError === undefined ? {} : { stopTaskError }) };
  });
  switch (decided.kind) {
    case "done":
      return { outcome: "ignored", reason: `work item ${item.changeId} is ${decided.workItem.state}`, workItem: decided.workItem };
    case "underway":
      return { outcome: "ignored", reason: `work item ${item.changeId} is releasing already`, workItem: decided.workItem };
    case "resumed":
      await ctx.forge.comment(item.issueNumber, mergedByHandComment(decided.workItem, pr.number, AWAITING_ACCEPTANCE));
      return { outcome: "released", workItem: decided.workItem };
    case "start":
      try {
        await executions.start(releaseExecutionName(item.issueNumber, pr.number), JSON.stringify({ issueNumber: item.issueNumber, resume: true }));
      } catch (error) {
        if (!(error instanceof Error && error.name === "ExecutionAlreadyExists")) throw error;
      }
      if (decided.announce) await ctx.forge.comment(item.issueNumber, mergedByHandComment(decided.workItem, pr.number, decided.from));
      return { outcome: "released", workItem: decided.workItem, ...(decided.stopTaskError === undefined ? {} : { stopTaskError: decided.stopTaskError }) };
  }
}

/**
 * Rejection is final (decision 16): under the work item's lock, anything running is stopped as
 * `/abort` stops it, the open approval is closed `rejected`, `test` is freed or the queue left,
 * and the work item is `rejected`. The issue gets one comment and stays open; the branch is left
 * as it is. Nothing is pushed, merged or deployed.
 */
async function reject(ctx: PullRequestClosedContext, item: WorkItemRow, pr: PullRequestStatus): Promise<PullRequestClosedOutcome> {
  const stopped = await inTransaction(ctx.db, async (tx) => {
    const locked = await lockWorkItem(tx, ctx.target.repository, item.issueNumber);
    if (locked === undefined || DONE.includes(locked.state)) return undefined;
    const cause = `The work item's pull request #${String(pr.number)} was closed without a merge.`;
    return stopWorkItem({ ...ctx, db: tx }, locked, { by: REJECTED_BY, cause }, { state: "rejected", outcome: "rejected" });
  });
  if (stopped === undefined) return { outcome: "ignored", reason: `work item ${item.changeId} was released or rejected meanwhile`, workItem: item };
  await ctx.forge.comment(item.issueNumber, rejectedComment(stopped.workItem, pr.number, stopped.from, stopped.freed?.held === true));
  return {
    outcome: "rejected",
    workItem: stopped.workItem,
    ...(stopped.stopTaskError === undefined ? {} : { stopTaskError: stopped.stopTaskError }),
    ...(stopped.freed?.handoverError === undefined ? {} : { handoverError: stopped.freed.handoverError }),
  };
}
