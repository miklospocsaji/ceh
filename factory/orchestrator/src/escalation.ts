/**
 * A handler's escalation: the comment first, then the state, so a crash in between repeats the
 * comment rather than losing it. Then `test` is freed (add-qa-explorer, decision 6): Build and
 * Review run while a QA fix round holds it, so every escalation, the one path they all take, lets
 * the next work item have it. `freeTest` does nothing for a work item that neither holds `test`
 * nor waits for it.
 */
import { heldEnvironment, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import type { HandlerContext, Transition } from "./handler.ts";
import { freeTest } from "./test-environment.ts";

export async function escalateWith(ctx: HandlerContext, item: WorkItemRow, body: string, reason: string): Promise<Transition> {
  // Only a local run has no task tokens, and it never holds `test`: refuse before saying anything.
  if (ctx.taskTokens === undefined && (await heldEnvironment(ctx.db, item.id)) !== undefined) {
    throw new Error(`work item ${item.changeId} holds or waits for an environment, and escalating it needs the Step Functions client to free it`);
  }
  await ctx.forge.comment(item.issueNumber, body);
  const workItem = await setWorkItemState(ctx.db, item.id, "escalated", { from: item.state });
  if (ctx.taskTokens !== undefined) await freeTest({ db: ctx.db, target: ctx.target, taskTokens: ctx.taskTokens }, workItem);
  return { kind: "escalate", workItem, reason };
}
