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
 * Each comment says how to go on (fix-spec-length-at-release, decision 6). A commit on top of the
 * archive commit can't be reviewed, since the active change folder is gone, so a fix starts by
 * resetting the branch to the accepted commit; on a follow-up, by fixing the default branch.
 *
 * After a merge by hand, it is the follow-up pull request that is merged (decision 18); a default
 * branch with no active folder needs none. A pull request merged already is done, and Merge goes
 * on. Each check is matched by name; the combined status is never read. Every escalation merges
 * nothing and frees `test`.
 */
import { checkVerdict, ForgeError, type CheckVerdict, type PullRequestStatus } from "@ceh/factory-forge";
import type { WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import { git, isArchiveCommit, RELEASING } from "./archive.ts";
import type { ArtifactStore } from "./build-io.ts";
import { escalateWith } from "./escalation.ts";
import type { HandlerContext } from "./handler.ts";
import { approvedHead, requireHolder } from "./prepare-test.ts";
import { releasePullRequest } from "./release-pull-request.ts";
import { AFTER_RESET, resetCommands } from "./reset-commands.ts";
import { recordReleaseStep } from "./release-step.ts";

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
  const release = await releasePullRequest(ctx, ctx.repo, item);
  const pr = release.kind === "hand-merged" ? (release.followUp ?? (release.active ? undefined : release.pr)) : release.pr;
  if (pr === undefined) throw new NotApplicable(`pull request #${String(release.pr.number)} of ${item.changeId} was merged by hand, and Archive has not opened its follow-up`);
  if (pr.merged) return merged(ctx, item, pr.mergeCommitSha ?? "");

  await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${pr.headRef}:refs/remotes/origin/${pr.headRef}`);
  const head = pr.headSha;
  // The change's own archive commit sits on the accepted head; a follow-up's on the default branch.
  const parent = release.kind === "open" ? await approvedHead(ctx, item) : undefined;
  if (release.kind === "open" && parent === undefined) throw new NotApplicable(`work item ${item.changeId} has no approving review, so nothing was accepted`);
  const stopped: Stopped = { pr, head, accepted: parent, defaultBranch: ctx.target.defaultBranch };
  if (!(await isArchiveCommit(ctx.repo, head, item.changeId, parent))) {
    return escalate(
      ctx,
      item,
      [
        `The factory did not merge \`${item.changeId}\`: the head of pull request #${String(pr.number)} is ${head.slice(0, 7)}, which is not the factory's archive commit of the accepted change. Someone pushed to \`${pr.headRef}\` after it.`,
        NOTHING_MERGED,
        howToGoOn(stopped),
      ].join("\n\n"),
      `the pull request's head ${head.slice(0, 7)} is not the archive commit`,
    );
  }

  const checks = await ctx.forge.commitChecks(head);
  const verdicts = ctx.target.merge.checks.map((name) => checkVerdict(checks, name));
  const failed = verdicts.find((verdict) => verdict.state === "failure");
  if (failed !== undefined) {
    return escalate(ctx, item, checkBody(item, stopped, [failed], "failed"), `the check ${failed.name} failed on ${head.slice(0, 7)}`);
  }
  const waiting = verdicts.filter((verdict) => verdict.state !== "success");
  if (waiting.length > 0) {
    const archivedAt = Number(await git(ctx.repo, "log", "-1", "--format=%ct", head)) * 1000;
    if (ctx.now() - archivedAt <= MERGE_WAIT_LIMIT_MS) {
      const checks = waiting.map((verdict) => verdict.name);
      await recordReleaseStep(ctx.db, item, { step: "waiting-for-checks", checks });
      return { kind: "wait", workItem: item, waitingFor: checks };
    }
    return escalate(ctx, item, checkBody(item, stopped, waiting, "timed out"), `the checks ${waiting.map((verdict) => verdict.name).join(", ")} did not succeed within 60 minutes`);
  }

  try {
    const done = await ctx.forge.mergePullRequest(pr.number, { sha: head, title: `Merge #${String(pr.number)}: ${item.changeId}` });
    return await merged(ctx, item, done.sha);
  } catch (error) {
    if (!(error instanceof ForgeError && error.status !== undefined && REFUSED.includes(error.status))) throw error;
    return escalate(
      ctx,
      item,
      [
        `The factory did not merge \`${item.changeId}\`: GitHub refused to merge pull request #${String(pr.number)} at ${head.slice(0, 7)}. Its message:`,
        `> ${error.message}`,
        NOTHING_MERGED,
        howToGoOn(stopped, {
          again: "If nothing on the branch has to change, such as for a protection rule, solve it on GitHub and reply `/resume`.",
          when: "If there is a conflict",
          fix: `git merge origin/${ctx.target.defaultBranch} # resolve the conflict and commit`,
        }),
      ].join("\n\n"),
      `the forge refused the merge: ${error.message}`,
    );
  }
}

async function merged(ctx: MergeContext, item: WorkItemRow, commit: string): Promise<MergeOutcome> {
  await recordReleaseStep(ctx.db, item, { step: "merged", commit });
  return { kind: "merged", workItem: item, commit };
}

const NOTHING_MERGED = "Nothing was merged, and `test` is free for the next work item.";

/** Where a merge stopped: the pull request, its head, and the accepted commit, which a follow-up pull request does not have. */
interface Stopped {
  pr: PullRequestStatus;
  head: string;
  accepted: string | undefined;
  defaultBranch: string;
}

/**
 * The ways on after a merge stopped (fix-spec-length-at-release, decision 6): `again` when nothing has
 * to change, a fix, and a merge by hand. The webhook ignores a follow-up's close, so that one needs a
 * `/resume` after a merge by hand too.
 */
function howToGoOn({ pr, head, accepted, defaultBranch }: Stopped, options: { again?: string; when?: string; fix?: string } = {}): string {
  const number = `#${String(pr.number)}`;
  const again = options.again === undefined ? [] : [`- ${options.again}`];
  if (accepted === undefined) {
    return [
      ...again,
      `- If something must change, fix it on \`${defaultBranch}\`, close pull request ${number} without merging it, then reply \`/resume\`: the factory archives the change again from the new head of \`${defaultBranch}\`. A conflict needs no fix, only the close and the \`/resume\`.`,
      `- Or merge pull request ${number} by hand and reply \`/resume\`, which deploys the change to production.`,
    ].join("\n");
  }
  return [
    [...again, "- To release this head as it is, merge the pull request by hand: the factory then releases the change."].join("\n"),
    `${options.when ?? "If something must change"}, don't push on top of the archive commit: the change's folder is archived there, so it can't be reviewed. Reset the branch to the accepted commit and commit the fix there:`,
    resetCommands({ branch: pr.headRef, accepted, head }, options.fix),
    AFTER_RESET,
  ].join("\n\n");
}

function checkBody(item: WorkItemRow, stopped: Stopped, verdicts: CheckVerdict[], how: "failed" | "timed out"): string {
  const { pr, head } = stopped;
  const lines = verdicts.map((verdict) => `- \`${verdict.name}\`: ${verdict.state}${"url" in verdict && verdict.url !== undefined ? ` (${verdict.url})` : ""}`);
  const what =
    how === "failed"
      ? `the check ${verdicts.map((verdict) => `\`${verdict.name}\``).join(", ")} failed on the archive commit ${head.slice(0, 7)} of pull request #${String(pr.number)}:`
      : `the checks it waits for did not succeed on the archive commit ${head.slice(0, 7)} of pull request #${String(pr.number)} within 60 minutes:`;
  return [
    `The factory did not merge \`${item.changeId}\`: ${what}`,
    lines.join("\n"),
    NOTHING_MERGED,
    howToGoOn(stopped, { again: "If nothing has to change, such as after a flaky test, run the check again on GitHub, and once it has succeeded, reply `/resume`." }),
  ].join("\n\n");
}

async function escalate(ctx: MergeContext, item: WorkItemRow, body: string, reason: string): Promise<MergeOutcome> {
  const transition = await escalateWith(ctx, item, body, reason);
  if (transition.kind !== "escalate") throw new Error("escalateWith did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}
