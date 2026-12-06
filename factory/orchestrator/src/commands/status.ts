/**
 * `/status` (add-owner-commands design, "/status"): where the work item stands, from the ledger
 * only. No Step Functions call, so it answers the same in the cloud and locally. With add-reviewer
 * it names the review rounds, and the limit the last failed attempt stopped on, if it did: the
 * role is loaded by name for its limits (D9).
 */
import { environmentStatus, heldEnvironment, listAttempts, listTasks, workItemCost, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { limitMessage, loadRole, questionRole } from "@ceh/factory-roles";
import type { HandlerContext } from "../handler.ts";
import { MAX_REVIEW_ROUNDS } from "../review.ts";
import { TEST_ENVIRONMENT } from "../test-environment.ts";
import type { StatusFigures } from "./replies.ts";

/** What the last failed attempt's limit was, if it stopped on one; a role that cannot be loaded names none. */
async function lastLimit(ctx: Pick<HandlerContext, "target">, attempts: readonly AttemptRow[]): Promise<string | undefined> {
  const failed = attempts.filter((attempt) => attempt.outcome === "failed").at(-1);
  const reason = failed?.failureReason ?? undefined;
  if (failed === undefined || (reason !== "max-turns" && reason !== "budget")) return undefined;
  try {
    const role = await loadRole(failed.role, ctx.target);
    return limitMessage(failed.state.endsWith("-question") ? questionRole(role) : role, reason);
  } catch {
    return undefined;
  }
}

/** The figures `/status` reports; undefined without a work item. */
export async function statusFigures(ctx: Pick<HandlerContext, "db" | "target">, workItem: WorkItemRow | undefined): Promise<StatusFigures | undefined> {
  if (workItem === undefined) return undefined;
  const [tasks, attempts, costUsd] = await Promise.all([listTasks(ctx.db, workItem.id), listAttempts(ctx.db, workItem.id), workItemCost(ctx.db, workItem.id)]);
  const pending = tasks.find((task) => task.status === "pending");
  const step =
    workItem.state !== "build" ? `\`${workItem.state}\`` : pending === undefined ? "every task is built" : `task ${pending.taskId}, ${pending.title}`;
  return {
    changeId: workItem.changeId,
    state: workItem.state,
    step,
    tasks: tasks.length === 0 ? undefined : { done: tasks.filter((task) => task.status === "done").length, total: tasks.length },
    reviewRounds: { done: workItem.reviewRounds, limit: MAX_REVIEW_ROUNDS },
    limit: await lastLimit(ctx, attempts),
    attempts: attempts.length,
    costUsd,
    ...(await testFigures(ctx, workItem)),
  };
}

/** Whether the work item holds `test` or waits for it; nothing for one that does neither. */
async function testFigures(ctx: Pick<HandlerContext, "db" | "target">, workItem: WorkItemRow): Promise<Pick<StatusFigures, "test">> {
  if ((await heldEnvironment(ctx.db, workItem.id))?.name === TEST_ENVIRONMENT) {
    return { test: { holds: true, web: ctx.target.environments.test.web, issueNumber: workItem.issueNumber } };
  }
  const { holder, queue } = await environmentStatus(ctx.db, ctx.target.repository, TEST_ENVIRONMENT);
  const at = queue.findIndex((entry) => entry.workItemId === workItem.id);
  return at < 0 ? {} : { test: { holds: false, holder: holder?.issueNumber, position: at + 1 } };
}
