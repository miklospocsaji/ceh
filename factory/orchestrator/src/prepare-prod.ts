/**
 * PrepareProd (add-acceptance-release, decisions 13 and 14): production is the default branch's
 * head. After Merge, the worker clones the default branch, checks that its head contains the
 * release's merge commit (the change's, or its follow-up's after a merge by hand), and writes the
 * production deploy's input: `environment: prod`, the default branch and that head. The synth
 * task and the deployer then run as for `test`, and CheckProd checks the result.
 *
 * One deploy attempt per production deploy, in state `releasing`, role `deploy`; a retried
 * PrepareProd reuses the open one. Its number follows the change's test deploys, under the same
 * `deploys/<change-id>/<n>/`. Nothing is pushed: production follows the default branch.
 */
import type { DeployInput } from "@ceh/factory-artifacts";
import type { WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import { git, RELEASING } from "./archive.ts";
import type { ArtifactStore } from "./build-io.ts";
import { deployInputKey, deployNextKey, deployNumberOf } from "./deploy-io.ts";
import type { HandlerContext, Transition } from "./handler.ts";
import { openDeployAttempt, requireHolder } from "./prepare-test.ts";
import { releasePullRequest, type ReleasePullRequest } from "./release-pull-request.ts";
import { recordReleaseStep } from "./release-step.ts";

export interface PrepareProdContext extends HandlerContext {
  store: ArtifactStore;
  taskTokens: TaskTokens;
  /** A fresh clone of the target's repository, whose `origin` is the forge. */
  repo: string;
  /** What the synth task clones, with no token. */
  cloneUrl: string;
}

/** The commit that put the change on the default branch; undefined while it is not merged. */
export function releaseMergeCommit(release: ReleasePullRequest): string | undefined {
  switch (release.kind) {
    case "open":
      return undefined;
    case "factory-merged":
      return release.pr.mergeCommitSha ?? undefined;
    case "hand-merged":
      // The follow-up's merge archives the change; with no active folder, the hand merge is all.
      if (release.followUp !== undefined) return release.followUp.merged ? (release.followUp.mergeCommitSha ?? undefined) : undefined;
      return release.active ? undefined : (release.pr.mergeCommitSha ?? undefined);
  }
}

export async function prepareProd(ctx: PrepareProdContext, item: WorkItemRow): Promise<Transition> {
  if (item.state !== RELEASING) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not releasing`);
  await requireHolder(ctx, item);
  const release = await releasePullRequest(ctx, ctx.repo, item);
  const mergeCommit = releaseMergeCommit(release);
  if (mergeCommit === undefined) throw new NotApplicable(`work item ${item.changeId} is not merged yet, so production is not deployed`);
  const { defaultBranch } = ctx.target;
  await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`);
  const head = await git(ctx.repo, "rev-parse", `refs/remotes/origin/${defaultBranch}`);
  try {
    await git(ctx.repo, "merge-base", "--is-ancestor", mergeCommit, head);
  } catch {
    // The forge reported the merge before its branch moved; the retry reads it again.
    throw new Error(`the head ${head.slice(0, 7)} of ${defaultBranch} does not contain the merge commit ${mergeCommit.slice(0, 7)} of ${item.changeId}`);
  }

  const attempt = await openDeployAttempt(ctx, item, RELEASING);
  const deploy = deployNumberOf(attempt);
  const input: DeployInput = { target: ctx.target.name, changeId: item.changeId, deploy, environment: "prod", branch: defaultBranch, commit: head, cloneUrl: ctx.cloneUrl };
  await ctx.store.put(deployInputKey(item.changeId, deploy), `${JSON.stringify(input, null, 2)}\n`);
  await ctx.store.put(deployNextKey(item.changeId), `${JSON.stringify({ deploy })}\n`);
  await recordReleaseStep(ctx.db, item, { step: "deploying-production", deploy, commit: head });
  return { kind: "advance", workItem: item };
}
