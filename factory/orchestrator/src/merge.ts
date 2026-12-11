/**
 * Merge (add-acceptance-release, decision 12): the factory merges the archived change's pull
 * request once every check the target names (`merge.checks`) has succeeded on its head, the
 * archive commit.
 *
 * - all named checks succeeded: merge with a merge commit, guarded by the head's SHA
 * - one is pending or missing: `wait` (exit 24, WaitMerge, then Merge again), for up to 60 minutes
 *   from the archive commit's time
 * - one failed, or the 60 minutes pass: escalate, naming the check and its link
 * - the head is not the archive commit (the owner pushed after it): escalate, saying that a merge
 *   by hand releases the change (decision 5)
 * - the forge refuses the merge (a conflict, or a protection rule): escalate with its message
 *
 * A pull request merged already is done, and Merge goes on. Each check is matched by name; the
 * combined status is never read. Every escalation merges nothing and frees `test`.
 */
import { checkVerdict, ForgeError, type CheckVerdict, type PullRequestStatus } from "@ceh/factory-forge";
import type { WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import { git, isArchiveCommit, RELEASING } from "./archive.ts";
import type { ArtifactStore } from "./build-io.ts";
import { escalateWith } from "./escalation.ts";
import type { HandlerContext } from "./handler.ts";
import { approvedHead, requireHolder } from "./prepare-test.ts";

/** How long Merge waits for the target's checks, from the archive commit's time. */
export const MERGE_WAIT_LIMIT_MS = 60 * 60_000;

export interface MergeContext extends HandlerContext {
  store: ArtifactStore;
  /** For freeing `test` when the work item escalates. */
  taskTokens: TaskTokens;
  /** A fresh clone of the target's repository, whose `origin` is the forge. */
  repo: string;
  now: () => number;
}

export type MergeOutcome =
  | { kind: "merged"; workItem: WorkItemRow; commit: string }
  | { kind: "wait"; workItem: WorkItemRow; waitingFor: string[] }
  | { kind: "escalate"; workItem: WorkItemRow; reason: string };

/** The forge's statuses for a merge it refused: not mergeable, the head moved, or a protection rule. */
const REFUSED = [405, 409, 422];

export async function merge(ctx: MergeContext, item: WorkItemRow): Promise<MergeOutcome> {
  if (item.state !== RELEASING) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not releasing`);
  await requireHolder(ctx, item);
  const pr = await changePullRequest(ctx, item);
  if (pr.merged) return { kind: "merged", workItem: item, commit: pr.mergeCommitSha ?? "" };

  await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${pr.headRef}:refs/remotes/origin/${pr.headRef}`);
  const head = pr.headSha;
  const accepted = await approvedHead(ctx, item);
  if (!(await isArchiveCommit(ctx.repo, head, item.changeId, accepted))) {
    return escalate(
      ctx,
      item,
      [
        `The factory did not merge \`${item.changeId}\`: the head of pull request #${String(pr.number)} is ${head.slice(0, 7)}, which is not the factory's archive commit of the accepted change. Someone pushed to \`${pr.headRef}\` after it.`,
        `Nothing was merged, and \`test\` is free for the next work item. To release this head as it is, merge the pull request by hand: the factory then releases the change, archiving it in a follow-up pull request. Or push a fix and reply \`/resume\`, which reviews the new head.`,
      ].join("\n\n"),
      `the pull request's head ${head.slice(0, 7)} is not the archive commit`,
    );
  }

  const checks = await ctx.forge.commitChecks(head);
  const verdicts = ctx.target.merge.checks.map((name) => checkVerdict(checks, name));
  const failed = verdicts.find((verdict) => verdict.state === "failure");
  if (failed !== undefined) {
    return escalate(ctx, item, checkBody(item, pr, head, [failed], "failed"), `the check ${failed.name} failed on ${head.slice(0, 7)}`);
  }
  const waiting = verdicts.filter((verdict) => verdict.state !== "success");
  if (waiting.length > 0) {
    const archivedAt = Number(await git(ctx.repo, "log", "-1", "--format=%ct", head)) * 1000;
    if (ctx.now() - archivedAt <= MERGE_WAIT_LIMIT_MS) return { kind: "wait", workItem: item, waitingFor: waiting.map((verdict) => verdict.name) };
    return escalate(ctx, item, checkBody(item, pr, head, waiting, "timed out"), `the checks ${waiting.map((verdict) => verdict.name).join(", ")} did not succeed within 60 minutes`);
  }

  try {
    const merged = await ctx.forge.mergePullRequest(pr.number, { sha: head, title: `Merge #${String(pr.number)}: ${item.changeId}` });
    return { kind: "merged", workItem: item, commit: merged.sha };
  } catch (error) {
    if (!(error instanceof ForgeError && error.status !== undefined && REFUSED.includes(error.status))) throw error;
    return escalate(
      ctx,
      item,
      [
        `The factory did not merge \`${item.changeId}\`: GitHub refused to merge pull request #${String(pr.number)} at ${head.slice(0, 7)}. Its message:`,
        `> ${error.message}`,
        `Nothing was merged, and \`test\` is free for the next work item. Resolve it on \`${pr.headRef}\` and reply \`/resume\`, or merge the pull request by hand, which releases the change.`,
      ].join("\n\n"),
      `the forge refused the merge: ${error.message}`,
    );
  }
}

/**
 * The work item's pull request: the open one from its branch, or the one the factory merged
 * already (its head is the archive commit). A merge by hand is archived in a follow-up pull
 * request (task 6.3).
 */
async function changePullRequest(ctx: MergeContext, item: WorkItemRow): Promise<PullRequestStatus> {
  const open = await ctx.forge.findPullRequest(item.branch);
  if (open !== undefined) return ctx.forge.getPullRequest(open.number);
  const merged = await ctx.forge.findMergedPullRequest(item.branch);
  if (merged === undefined) throw new NotApplicable(`work item ${item.changeId} has no open or merged pull request`);
  await git(ctx.repo, "fetch", "--quiet", "origin", merged.headSha);
  if (await isArchiveCommit(ctx.repo, merged.headSha, item.changeId)) return merged;
  throw new Error(`pull request #${String(merged.number)} of ${item.changeId} was merged by hand: its follow-up comes with task 6.3`);
}

function checkBody(item: WorkItemRow, pr: PullRequestStatus, head: string, verdicts: CheckVerdict[], how: "failed" | "timed out"): string {
  const lines = verdicts.map((verdict) => `- \`${verdict.name}\`: ${verdict.state}${"url" in verdict && verdict.url !== undefined ? ` (${verdict.url})` : ""}`);
  const what =
    how === "failed"
      ? `the check ${verdicts.map((verdict) => `\`${verdict.name}\``).join(", ")} failed on the archive commit ${head.slice(0, 7)} of pull request #${String(pr.number)}:`
      : `the checks it waits for did not succeed on the archive commit ${head.slice(0, 7)} of pull request #${String(pr.number)} within 60 minutes:`;
  return [
    `The factory did not merge \`${item.changeId}\`: ${what}`,
    lines.join("\n"),
    `Nothing was merged, and \`test\` is free for the next work item. Once the checks pass, merge the pull request by hand, which releases the change; or push a fix to \`${pr.headRef}\` and reply \`/resume\`, which reviews the new head.`,
  ].join("\n\n");
}

async function escalate(ctx: MergeContext, item: WorkItemRow, body: string, reason: string): Promise<MergeOutcome> {
  const transition = await escalateWith(ctx, item, body, reason);
  if (transition.kind !== "escalate") throw new Error("escalateWith did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}
