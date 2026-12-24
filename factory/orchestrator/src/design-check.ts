/**
 * The design check (add-interim-contracts, decisions 6, 7 and 13): the target's `base` gates on a
 * design's pushed commit, in the build container with no session, before a design reviewer runs or
 * the owner is asked. Design opens the check's attempt and ends; the state machine (or the local run
 * loop) runs the build, and Design runs again and records the attempt from its outcome. Everything
 * is derived from the ledger and the store, so a crash at any point goes on where it stopped.
 */
import { BuildOutcome, DesignResult, GatesResult } from "@ceh/factory-artifacts";
import { closeAttempt, inTransaction, latestEvent, listAttempts, openAttempt, recordEvent, type AttemptRow, type Db, type TaskStatus, type WorkItemRow } from "@ceh/factory-ledger";
import type { RetryEvidence } from "@ceh/factory-roles";
import { DESIGN_CHECK_ROLE, designCheckPrefix, nextDesignCheckKey, type ArtifactStore, type NextDesignCheck } from "./build-io.ts";
import { failedChecks } from "./design-flaw.ts";
import { treeAt } from "./git.ts";
import type { HandlerContext } from "./handler.ts";

const DESIGN = "design";
const ARCHITECT = "architect";
const BUILD = "build";
const TEST_AUTHOR = "test-author";
/** A check without an outcome runs once more; the second in a row escalates. */
export const MAX_CRASHED_CHECKS = 2;

/** The event that records which commit a check's attempt is of, and the git tree of its contracts: `{ attempt, commit, contracts }`. */
const CHECK_EVENT = "design-check";
/** The event that keeps an accepted result until its commit is pushed, and its contracts' git tree: `{ attempt, result, committed, contracts }`. */
export const ACCEPTED_EVENT = "design-accepted";

export interface DesignCheckContext extends HandlerContext {
  store: ArtifactStore;
  /** What the build container clones, with no token. */
  cloneUrl: string;
}

export function isDesignCheck(attempt: AttemptRow): boolean {
  return attempt.state === DESIGN && attempt.role === DESIGN_CHECK_ROLE;
}

/** The accepted designs, oldest first: succeeded architect attempts. */
export function acceptedDesigns(attempts: readonly AttemptRow[]): AttemptRow[] {
  return attempts.filter(isAcceptedDesign);
}

function isAcceptedDesign(attempt: AttemptRow): boolean {
  return attempt.state === DESIGN && attempt.role === ARCHITECT && attempt.outcome === "succeeded";
}

/**
 * Whether the work item's design must be checked before anything builds on it: its contract files
 * are not the ones of the last check, or that check did not pass. So a design that changes only
 * `design.md` needs a check after a failed or crashed one, and none after a passed one. Design and
 * Adopt share this rule, which reads the ledger alone.
 */
export async function designCheckDue(db: Db, workItemId: string): Promise<boolean> {
  return (await designChecks(db, workItemId)).due;
}

/** The last accepted design that passed its check or needed none: the one that answers a `/revise` (decision 13). */
export async function lastSoundDesign(db: Db, workItemId: string): Promise<AttemptRow | undefined> {
  return (await designChecks(db, workItemId)).sound;
}

/** Follows the work item's accepted designs and checks, oldest first. */
async function designChecks(db: Db, workItemId: string): Promise<{ due: boolean; sound: AttemptRow | undefined }> {
  const trees = await contractTrees(db, workItemId);
  let due = false;
  let checked = false;
  /** The contracts of the latest check, if it passed; undefined also when they are not recorded. */
  let passed: string | undefined;
  let design: AttemptRow | undefined;
  let sound: AttemptRow | undefined;
  for (const attempt of await listAttempts(db, workItemId)) {
    if (isDesignCheck(attempt)) {
      checked = true;
      passed = attempt.outcome === "succeeded" ? trees.get(attempt.id) : undefined;
      if (attempt.outcome === "succeeded") due = false;
    } else if (isAcceptedDesign(attempt)) {
      design = attempt;
      // Before the first check, a design that changed no contract needs none.
      if (passed !== undefined && trees.get(attempt.id) === passed) due = false;
      else if (checked || DesignResult.parse(attempt.result).contracts.length > 0) due = true;
    } else continue;
    if (!due) sound = design;
  }
  return { due, sound };
}

/** The contracts' git tree by attempt: a check's at its commit, an accepted design's as it was committed. */
async function contractTrees(db: Db, workItemId: string): Promise<Map<string, string>> {
  const { rows } = await db.query<{ attempt: string; contracts: string }>(
    "SELECT data->>'attempt' AS attempt, data->>'contracts' AS contracts FROM events WHERE work_item_id = $1 AND kind = ANY($2) AND data->>'contracts' IS NOT NULL",
    [workItemId, [CHECK_EVENT, ACCEPTED_EVENT]],
  );
  return new Map(rows.map((row) => [row.attempt, row.contracts]));
}

/**
 * The scenarios whose tests the branch holds without their code (decision 7): those of tasks that
 * are not done and whose test author's attempt succeeded, which it does only once its commit is
 * pushed. Each attempt is of the task as planned when it ran, so the tasks of a replaced plan count
 * too, and an id that a re-plan used again is not mixed up. A scenario of a done task is never one.
 */
async function committedUnfinishedScenarios(db: Db, workItemId: string): Promise<string[]> {
  // Every plan's rows, oldest plan first: `listTasks` leaves the superseded ones out.
  const { rows: tasks } = await db.query<{ taskId: string; status: TaskStatus; scenarios: string[]; planAttemptId: string }>(
    'SELECT task_id AS "taskId", status, scenarios, plan_attempt_id::text AS "planAttemptId" FROM tasks WHERE work_item_id = $1 ORDER BY plan_attempt_id, id',
    [workItemId],
  );
  const done = new Set(tasks.filter((task) => task.status === "done").flatMap((task) => task.scenarios));
  const committed = (await listAttempts(db, workItemId))
    .filter((attempt) => attempt.state === BUILD && attempt.role === TEST_AUTHOR && attempt.outcome === "succeeded")
    .flatMap((attempt) => tasks.filter((task) => task.taskId === attempt.taskId && BigInt(task.planAttemptId) < BigInt(attempt.id)).at(-1)?.scenarios ?? []);
  return [...new Set(committed)].filter((title) => !done.has(title));
}

/**
 * Writes the next check's `input.json` and the issue's pointer to it, then opens its attempt with
 * the commit it is of: a crash before the open leaves nothing to record.
 */
export async function openDesignCheck(ctx: DesignCheckContext, item: WorkItemRow, worktree: string, commit: string): Promise<void> {
  const { db, store } = ctx;
  // Numbered over every check of the work item, aborted ones too, so none reuses a prefix.
  const n = (await listAttempts(db, item.id)).filter(isDesignCheck).length + 1;
  const prefix = designCheckPrefix(item.changeId, n);
  const input = {
    target: ctx.target.name,
    changeId: item.changeId,
    branch: item.branch,
    baseCommit: commit,
    cloneUrl: ctx.cloneUrl,
    toleratedScenarios: await committedUnfinishedScenarios(db, item.id),
  };
  const contracts = await treeAt(worktree, commit, ctx.target.contracts);
  const next: NextDesignCheck = { input: `${prefix}/input.json` };
  await store.put(next.input, `${JSON.stringify(input, null, 2)}\n`);
  await store.put(nextDesignCheckKey(item.issueNumber), `${JSON.stringify(next, null, 2)}\n`);
  await inTransaction(db, async (tx) => {
    const attempt = await openAttempt(tx, { workItemId: item.id, state: DESIGN, role: DESIGN_CHECK_ROLE, storePrefix: prefix });
    await recordEvent(tx, item.id, CHECK_EVENT, { attempt: attempt.id, commit, contracts });
  });
}

/** Closes an open check from its outcome: succeeded, failed with `base` and its gates, or `no-outcome`. */
export async function recordDesignCheck(ctx: DesignCheckContext, attempt: AttemptRow): Promise<void> {
  const gates = await readGates(ctx, attempt);
  if (gates === undefined) await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: "no-outcome" });
  else await closeAttempt(ctx.db, attempt.id, gates.passed ? { outcome: "succeeded", gates } : { outcome: "failed", failureReason: "base", gates });
}

/** The check's gates result; undefined without a valid outcome of this check's commit. */
async function readGates({ db, store }: DesignCheckContext, attempt: AttemptRow): Promise<GatesResult | undefined> {
  const prefix = attempt.storePrefix ?? "";
  if (!(await store.exists(`${prefix}/outcome.json`))) return undefined;
  const outcome = BuildOutcome.safeParse(parseJson(await store.get(`${prefix}/outcome.json`)));
  if (!outcome.success || outcome.data.gates === undefined || outcome.data.baseCommit !== (await checkedCommit(db, attempt))) return undefined;
  const gates = GatesResult.safeParse(parseJson(await store.get(outcome.data.gates)));
  return gates.success && gates.data.mode === "base" && gates.data.passed === (outcome.data.outcome === "passed") ? gates.data : undefined;
}

/** The commit a check is of; undefined when it is not the work item's latest check. */
export async function checkedCommit(db: Db, attempt: AttemptRow): Promise<string | undefined> {
  const data = (await latestEvent(db, attempt.workItemId, CHECK_EVENT))?.data as { attempt?: unknown; commit?: unknown } | undefined;
  return data?.attempt === attempt.id && typeof data.commit === "string" ? data.commit : undefined;
}

/** A failed check as the architect's evidence; the prompt fences it as untrusted. */
export function checkEvidence(check: AttemptRow): RetryEvidence {
  const evidence = [
    "The design was committed, and the target's typecheck, lint and unit tests ran on that commit. The failed checks:",
    failedChecks(check.gates),
    "Revise the design and its contracts so that existing code still compiles and existing tests still pass.",
  ].join("\n\n");
  return { reason: "base", evidence };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
