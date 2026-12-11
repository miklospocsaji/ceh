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
import { findWorkItemByChangeId, inTransaction, lockWorkItem, type WorkItemRow } from "@ceh/factory-ledger";
import type { PullRequestStatus } from "@ceh/factory-forge";
import { stopWorkItem, type ClosedContext } from "./handle.ts";
import { rejectedComment } from "./replies.ts";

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
  throw new Error(`pull request #${String(number)} of ${workItem.changeId} was merged: a merge by hand comes with task 5.3`);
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
