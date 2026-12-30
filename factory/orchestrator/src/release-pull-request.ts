/**
 * The pull requests a release reads (add-acceptance-release, decisions 5 and 18): the change's,
 * open or merged, and, after a merge by hand, the follow-up that archives the change from
 * `archive-<change-id>`.
 */
import type { PullRequestStatus } from "@ceh/factory-forge";
import type { ArtifactStore } from "./build-io.ts";
import { approvedHead } from "./prepare-test.ts";
import type { WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable } from "./approval.ts";
import { git, isArchiveCommit } from "./archive.ts";
import type { HandlerContext } from "./handler.ts";
import type { ResetCommands } from "./reset-commands.ts";

/** The branch a release's follow-up pull request archives a hand-merged change on (decision 18). */
export const ARCHIVE_BRANCH_PREFIX = "archive-";

export function followUpBranch(changeId: string): string {
  return `${ARCHIVE_BRANCH_PREFIX}${changeId}`;
}

export type ReleasePullRequest =
  /** Open: the factory archives the change on its branch, then merges it. */
  | { kind: "open"; pr: PullRequestStatus }
  /** Merged by the factory: its head is the archive commit. */
  | { kind: "factory-merged"; pr: PullRequestStatus }
  /** Merged by hand; `followUp` is the archive's pull request, open or merged, and `active` whether the default branch still holds the change's folder. */
  | { kind: "hand-merged"; pr: PullRequestStatus; followUp: PullRequestStatus | undefined; active: boolean };

/**
 * The work item's pull request, read from the forge. `repo` is a clone whose `origin` is the
 * forge; the default branch is fetched into it. A work item with no open or merged pull request
 * has nothing to release.
 */
export async function releasePullRequest(ctx: Pick<HandlerContext, "forge" | "target">, repo: string, item: WorkItemRow): Promise<ReleasePullRequest> {
  const open = await ctx.forge.findPullRequest(item.branch);
  if (open !== undefined) return { kind: "open", pr: await ctx.forge.getPullRequest(open.number) };
  const merged = await ctx.forge.findMergedPullRequest(item.branch);
  if (merged === undefined) throw new NotApplicable(`work item ${item.changeId} has no open or merged pull request`);
  const { defaultBranch } = ctx.target;
  // The merge commit is on the default branch, and the pull request's head is its parent.
  await git(repo, "fetch", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`);
  if (await isArchiveCommit(repo, merged.headSha, item.changeId)) return { kind: "factory-merged", pr: merged };
  const branch = followUpBranch(item.changeId);
  const openFollowUp = await ctx.forge.findPullRequest(branch);
  const followUp = openFollowUp === undefined ? await ctx.forge.findMergedPullRequest(branch) : await ctx.forge.getPullRequest(openFollowUp.number);
  const active = (await git(repo, "ls-tree", "-d", "--name-only", `refs/remotes/origin/${defaultBranch}`, `openspec/changes/${item.changeId}`)) !== "";
  return { kind: "hand-merged", pr: merged, followUp, active };
}

/**
 * Whether the owner pushed to the change branch after acceptance (add-acceptance-release,
 * "Commands and resuming"): its pull request is open, and its head is neither the accepted commit
 * nor that commit's archive commit. Such a head is reviewed before it is released.
 */
export async function ownerPushedAfterAcceptance(
  ctx: Pick<HandlerContext, "db" | "forge" | "target"> & { store: ArtifactStore; repo: string },
  item: WorkItemRow,
): Promise<boolean> {
  const open = await ctx.forge.findPullRequest(item.branch);
  if (open === undefined) return false;
  const pr = await ctx.forge.getPullRequest(open.number);
  const accepted = await approvedHead(ctx, item);
  if (pr.headSha === accepted) return false;
  await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${item.branch}:refs/remotes/origin/${item.branch}`);
  return !(accepted !== undefined && (await isArchiveCommit(ctx.repo, pr.headSha, item.changeId, accepted)));
}

/**
 * Whether the change branch was changed after its archive commit (fix-spec-length-at-release,
 * decision 7): its pull request is open, its head is neither the accepted commit nor that commit's
 * archive commit, and the head no longer holds the active change folder. Review and QA read that
 * folder, so such a head can't go on. Returns what the commands that reset the branch need.
 */
export async function changedAfterArchive(
  ctx: Pick<HandlerContext, "db" | "forge" | "target"> & { store: ArtifactStore; repo: string },
  item: WorkItemRow,
): Promise<ResetCommands | undefined> {
  if (!(await ownerPushedAfterAcceptance(ctx, item))) return undefined;
  const accepted = await approvedHead(ctx, item);
  if (accepted === undefined) return undefined;
  // `ownerPushedAfterAcceptance` fetched the branch.
  const head = await git(ctx.repo, "rev-parse", `refs/remotes/origin/${item.branch}`);
  const active = (await git(ctx.repo, "ls-tree", "-d", "--name-only", head, `openspec/changes/${item.changeId}`)) !== "";
  return active ? undefined : { branch: item.branch, accepted, head };
}
