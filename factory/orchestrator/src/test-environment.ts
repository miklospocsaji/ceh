/**
 * The target's `test` environment and its queue (add-test-deploy design, "The lock"). One work
 * item holds `test` at a time; the others wait, first come first served, with their AcquireTest
 * paused on a task token, so waiting costs nothing.
 *
 * Both operations run in one transaction that locks the work item's row, then the environment's
 * (always in that order). A handover changes only the queue and the holder, never another work
 * item's row, so two of them cannot deadlock.
 */
import {
  environmentStatus,
  firstInQueue,
  holdEnvironment,
  inTransaction,
  leaveEnvironmentQueue,
  lockEnvironment,
  lockWorkItem,
  queueForEnvironment,
  releaseEnvironment,
  type Db,
  type EnvironmentRow,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import type { Target } from "@ceh/factory-target";
import type { TaskTokens } from "./approval.ts";

/** The environment's name in the ledger. */
export const TEST_ENVIRONMENT = "test";

/** What a waiting AcquireTest is resumed with: it holds `test`, and the deploy goes on. */
export const ACQUIRED_OUTPUT = JSON.stringify({ exitCode: 0 });

/** Step Functions' errors for a token it no longer knows: the waiting execution has ended. */
const DEAD_TOKEN = new Set(["TaskDoesNotExist", "TaskTimedOut", "InvalidToken"]);

export interface TestLockContext {
  db: Db;
  /** Whose `test` environment: the target's repository. */
  target: Pick<Target, "repository">;
  /** SendTaskSuccess, for the work item that gets `test`. */
  taskTokens: TaskTokens;
}

/** A work item named for a reply or a comment. */
export interface HolderRef {
  workItemId: string;
  issueNumber: number;
}

/**
 * - `held: true`: the work item holds `test`, and its token has been answered.
 * - `held: false`: it waits, behind `holder` if one holds `test`. With no holder, a handover
 *   failed (`handoverError`), and the next acquire or free hands over again.
 */
export type AcquireOutcome = ({ held: true } | { held: false; holder: HolderRef | undefined }) & {
  /** Why handing `test` to the first in the queue failed, for the log. */
  handoverError?: unknown;
};

export interface FreeOutcome {
  /** The work item held `test`. */
  held: boolean;
  /** The work item waited for `test`. */
  queued: boolean;
  /** Who got `test` from this free; undefined if no one did. */
  next: HolderRef | undefined;
  /** Why handing `test` over failed, for the log; `test` stays free and the queue as it was. */
  handoverError?: unknown;
}

/**
 * Asks for `test` with the task token of the work item's paused AcquireTest: queues it, then
 * hands `test` over, which gives a free `test` with an empty queue to it at once. A work item
 * that holds `test` already gets its new token answered.
 */
export async function acquireTest(ctx: TestLockContext, workItem: WorkItemRow, taskToken: string): Promise<AcquireOutcome> {
  return inTransaction(ctx.db, async (tx) => {
    await lockWorkItem(tx, workItem.repository, workItem.issueNumber);
    const environment = await lockEnvironment(tx, ctx.target.repository, TEST_ENVIRONMENT);
    if (environment.holder === workItem.id) {
      await ctx.taskTokens.succeed(taskToken, ACQUIRED_OUTPUT);
      return { held: true };
    }
    await queueForEnvironment(tx, environment.id, workItem.id, taskToken);
    const handover = await handOver(tx, ctx, environment);
    const { holder } = await environmentStatus(tx, ctx.target.repository, TEST_ENVIRONMENT);
    const failed = handover.error === undefined ? {} : { handoverError: handover.error };
    if (holder?.workItemId === workItem.id) return { held: true, ...failed };
    return { held: false, holder: holder === undefined ? undefined : { workItemId: holder.workItemId, issueNumber: holder.issueNumber }, ...failed };
  });
}

/**
 * Frees `test` if the work item holds it and takes it off the queue, then hands `test` to the
 * next in the queue. For a work item that neither holds nor waits it does nothing, so every stop
 * can call it. Locks the work item's row; a caller that holds that lock already, in its own
 * transaction, uses `freeTestLocked`.
 */
export async function freeTest(ctx: TestLockContext, workItem: WorkItemRow): Promise<FreeOutcome> {
  return inTransaction(ctx.db, async (tx) => {
    await lockWorkItem(tx, workItem.repository, workItem.issueNumber);
    return freeTestLocked({ ...ctx, db: tx }, workItem);
  });
}

/** `freeTest` inside the caller's transaction, `ctx.db`, which holds the work item's row lock already. */
/** Takes the work item out of `test`'s queue, under the caller's lock; a holder keeps `test` (add-acceptance-release, decision 6). */
export async function leaveTestQueueLocked(ctx: Pick<TestLockContext, "db" | "target">, workItem: WorkItemRow): Promise<boolean> {
  const environment = await lockEnvironment(ctx.db, ctx.target.repository, TEST_ENVIRONMENT);
  return leaveEnvironmentQueue(ctx.db, environment.id, workItem.id);
}

export async function freeTestLocked(ctx: TestLockContext, workItem: WorkItemRow): Promise<FreeOutcome> {
  const environment = await lockEnvironment(ctx.db, ctx.target.repository, TEST_ENVIRONMENT);
  const released = await releaseEnvironment(ctx.db, environment.id, workItem.id);
  if (!released.held && !released.queued) return { ...released, next: undefined };
  const handover = await handOver(ctx.db, ctx, { ...environment, holder: released.held ? null : environment.holder });
  return { ...released, next: handover.next, ...(handover.error === undefined ? {} : { handoverError: handover.error }) };
}

/**
 * While `test` is free, answers the first waiting work item's token and makes it the holder. A
 * token Step Functions no longer knows drops that entry, and the next one is tried. Any other
 * error leaves `test` free and the queue as it is: the next acquire or free hands over again.
 * Runs under the environment's row lock.
 */
async function handOver(db: Db, ctx: TestLockContext, environment: EnvironmentRow): Promise<{ next: HolderRef | undefined; error?: unknown }> {
  if (environment.holder !== null) return { next: undefined };
  for (;;) {
    const first = await firstInQueue(db, environment.id);
    if (first === undefined) return { next: undefined };
    try {
      await ctx.taskTokens.succeed(first.taskToken, ACQUIRED_OUTPUT);
    } catch (error) {
      if (error instanceof Error && DEAD_TOKEN.has(error.name)) {
        await releaseEnvironment(db, environment.id, first.workItemId);
        continue;
      }
      return { next: undefined, error };
    }
    await holdEnvironment(db, environment.id, first.workItemId);
    const { holder } = await environmentStatus(db, ctx.target.repository, TEST_ENVIRONMENT);
    return { next: holder === undefined ? undefined : { workItemId: holder.workItemId, issueNumber: holder.issueNumber } };
  }
}
