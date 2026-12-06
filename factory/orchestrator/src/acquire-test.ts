/**
 * AcquireTest (add-test-deploy design, "Flow" and "The lock"): once its pull request is open, a
 * work item becomes `awaiting-test` and asks for the target's `test` environment with the task
 * token of its paused state. A free `test` goes to it at once, which answers the token and starts
 * the deploy. Otherwise it waits in the queue at no cost, and its issue gets one comment naming the
 * work item that holds `test` and how that one frees it.
 */
import { environmentStatus, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import type { HandlerContext } from "./handler.ts";
import { acquireTest, TEST_ENVIRONMENT, type HolderRef } from "./test-environment.ts";

export const PR_OPEN = "pr-open";
export const AWAITING_TEST = "awaiting-test";

export interface AcquireTestContext extends HandlerContext {
  taskTokens: TaskTokens;
}

/**
 * - `held`: the work item holds `test`, and its token is answered.
 * - `waiting`: it is in the queue, behind `holder` if one holds `test`; its token waits.
 * `handoverError` is why a handover failed, for the log.
 */
export type AcquireTestOutcome = ({ kind: "held" } | { kind: "waiting"; holder: HolderRef | undefined }) & { workItem: WorkItemRow; handoverError?: unknown };

export async function acquireTestState(ctx: AcquireTestContext, item: WorkItemRow, taskToken: string): Promise<AcquireTestOutcome> {
  if (item.state !== PR_OPEN && item.state !== AWAITING_TEST) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not waiting for the test environment`);
  const workItem = item.state === PR_OPEN ? await setWorkItemState(ctx.db, item.id, AWAITING_TEST, { from: PR_OPEN }) : item;

  // A repeated AcquireTest keeps its place, and its issue has had its comment.
  const before = await environmentStatus(ctx.db, ctx.target.repository, TEST_ENVIRONMENT);
  const queuedBefore = before.queue.some((entry) => entry.workItemId === workItem.id);

  const outcome = await acquireTest(ctx, workItem, taskToken);
  const failed = outcome.handoverError === undefined ? {} : { handoverError: outcome.handoverError };
  if (outcome.held) return { kind: "held", workItem, ...failed };
  if (!queuedBefore) await ctx.forge.comment(workItem.issueNumber, waitingComment(workItem, outcome.holder));
  return { kind: "waiting", workItem, holder: outcome.holder, ...failed };
}

function waitingComment(item: WorkItemRow, holder: HolderRef | undefined): string {
  if (holder === undefined) {
    return `\`${item.changeId}\` is reviewed and its pull request is open. It waits for the \`test\` environment, which is free but could not be handed over yet; the next work item that frees or asks for \`test\` hands it over.`;
  }
  const issue = `#${String(holder.issueNumber)}`;
  return [
    `\`${item.changeId}\` is reviewed and its pull request is open. It waits for the \`test\` environment, which ${issue} holds.`,
    `\`test\` is freed when issue ${issue} closes, as merging its pull request does, or when ${issue} is aborted with \`/abort\`. Then this work item is deployed to \`test\`, first come first served.`,
  ].join("\n\n");
}
