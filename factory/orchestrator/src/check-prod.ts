/**
 * CheckProd (add-acceptance-release, decision 13): after SynthProd and DeployProd, it reads both
 * outcomes and runs the smoke check against `environments.prod.smoke` for the deployed commit,
 * every 5 seconds for 2 minutes, as for `test`.
 *
 * - **Released:** the deploy attempt closes with `{ commit }`; the pull request's body shows the
 *   release; the issue gets one comment with the production web URL, the commit and the cost per
 *   role; the work item is `released` and frees `test` (decision 6). The execution succeeds.
 * - **Escalate** (exit 3), at once, on any failed step or a task that left no outcome: no
 *   classifier runs and no second deploy starts. The comment names the step, the commit and the
 *   end of the log, and says that `/resume` deploys again; `test` is freed.
 */
import { DeployInput } from "@ceh/factory-artifacts";
import { closeAttempt, listAttempts, setWorkItemState, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import { RELEASING } from "./archive.ts";
import type { ArtifactStore } from "./build-io.ts";
import { logTail, readFailure, smokeCheck, type Failure, type Fetch } from "./check-test.ts";
import { deployInputKey, deployNumberOf } from "./deploy-io.ts";
import { escalateWith } from "./escalation.ts";
import { fence } from "./evidence.ts";
import type { HandlerContext } from "./handler.ts";
import { renderCostSection, writePullRequestBody } from "./pr-body.ts";
import { DEPLOY_ROLE } from "./prepare-test.ts";
import { freeTest } from "./test-environment.ts";

export const RELEASED = "released";

export interface CheckProdContext extends HandlerContext {
  store: ArtifactStore;
  /** For freeing `test` once released, or when the work item escalates. */
  taskTokens: TaskTokens;
  fetch: Fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export type CheckProdOutcome = { kind: "released"; workItem: WorkItemRow; commit: string } | { kind: "escalate"; workItem: WorkItemRow; reason: string };

/** The marker of the release comment, so a repeated CheckProd posts it once. */
export const releasedMarker = (workItemId: string): string => `<!-- factory-released: ${workItemId} -->`;

export async function checkProd(ctx: CheckProdContext, item: WorkItemRow): Promise<CheckProdOutcome> {
  const deploys = (await listAttempts(ctx.db, item.id)).filter((attempt) => attempt.state === RELEASING && attempt.role === DEPLOY_ROLE);
  const succeeded = deploys.filter((attempt) => attempt.outcome === "succeeded").at(-1);
  if (item.state === RELEASED && succeeded !== undefined) return { kind: "released", workItem: item, commit: committed(succeeded) };
  if (item.state !== RELEASING) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not releasing`);
  const attempt = deploys.find((candidate) => candidate.endedAt === null);
  // A crash after the deploy attempt closed: the release is reported again, once.
  if (attempt === undefined) {
    if (succeeded !== undefined) return released(ctx, item, committed(succeeded));
    throw new NotApplicable(`work item ${item.changeId} has no production deploy running; PrepareProd opens one`);
  }
  const input = DeployInput.parse(JSON.parse(await ctx.store.get(deployInputKey(item.changeId, deployNumberOf(attempt)))));
  if (input.environment !== "prod") throw new NotApplicable(`deploy ${String(deployNumberOf(attempt))} of ${item.changeId} is not a production deploy`);

  const failure = (await readFailure(ctx, item, deployNumberOf(attempt))) ?? (await smokeCheck(ctx, ctx.target.environments.prod.smoke, input.commit));
  if (failure !== undefined) {
    await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: failure.reason });
    return escalate(ctx, item, input.commit, deployNumberOf(attempt), failure);
  }
  await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result: { commit: input.commit } });
  return released(ctx, item, input.commit);
}

function committed(attempt: AttemptRow): string {
  const result = attempt.result as { commit?: unknown } | null;
  return typeof result?.commit === "string" ? result.commit : "";
}

/** The body, the comment (once), then `released`, then `test` freed: a crash in between repeats what is left. */
async function released(ctx: CheckProdContext, item: WorkItemRow, commit: string): Promise<CheckProdOutcome> {
  await writePullRequestBody(ctx, item, { productionCommit: commit });
  const marker = releasedMarker(item.id);
  if (!(await ctx.forge.listComments(item.issueNumber)).some((comment) => comment.body.includes(marker))) {
    const { prod } = ctx.target.environments;
    await ctx.forge.comment(
      item.issueNumber,
      [
        `The factory released \`${item.changeId}\`: the default branch's head ${commit} is deployed to production, and ${prod.smoke} answered with it. Try it on ${prod.web}.`,
        `The work item is now \`${RELEASED}\`, and \`test\` is free for the next work item.`,
        "Its final cost, per role:",
        await renderCostSection(ctx, item),
        marker,
      ].join("\n\n"),
    );
  }
  const workItem = await setWorkItemState(ctx.db, item.id, RELEASED, { from: RELEASING });
  await freeTest({ db: ctx.db, target: ctx.target, taskTokens: ctx.taskTokens }, workItem);
  return { kind: "released", workItem, commit };
}

async function escalate(ctx: CheckProdContext, item: WorkItemRow, commit: string, n: number, failure: Failure): Promise<CheckProdOutcome> {
  const log = logTail(failure.log);
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner: production deploy ${String(n)}, of the default branch's head ${commit}, failed at the \`${failure.step}\` step. ${failure.step === "smoke" ? failure.detail : `${failure.detail}.`}`,
    "A production deploy is not classified or deployed again: the change is merged, and production runs what CloudFormation left there.",
    log.trim() === "" ? `The \`${failure.step}\` step left no log.` : `The end of the \`${failure.step}\` step's log:\n\n${fence(log)}`,
    "`test` is free for the next work item. Once the cause is fixed, `/resume` deploys the default branch's head to production again: the new run waits for `test`, and archives and merges nothing again.",
  ].join("\n\n");
  const transition = await escalateWith(ctx, item, body, `production deploy ${String(n)} failed at ${failure.step}: ${failure.reason}`);
  if (transition.kind !== "escalate") throw new Error("escalateWith did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}
