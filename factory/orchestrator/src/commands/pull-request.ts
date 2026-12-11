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
import { findWorkItemByChangeId, type WorkItemRow } from "@ceh/factory-ledger";
import type { ClosedContext } from "./handle.ts";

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
  throw new Error(`pull request #${String(number)} of ${workItem.changeId} was ${pr.merged ? "merged" : "closed"}: ${pr.merged ? "a merge by hand comes with task 5.3" : "rejection comes with task 5.2"}`);
}
