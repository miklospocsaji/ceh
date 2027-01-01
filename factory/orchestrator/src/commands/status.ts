/**
 * `/status` (add-owner-commands design, "/status"): where the work item stands, from the ledger
 * only. No Step Functions call, so it answers the same in the cloud and locally. With add-reviewer
 * it names the review rounds, and the limit the last failed attempt stopped on, if it did: the
 * role is loaded by name for its limits (D9). With add-qa-explorer it names the QA rounds and the
 * verdict of the last QA run that ended, and with add-qa-skip-check how far the current one is, from
 * the event each session records as it opens. With add-acceptance-release it names the acceptance revisions, the
 * release step (recorded as an event by each Release state) and, once released, the production
 * commit.
 */
import { environmentStatus, heldEnvironment, listAttempts, listComments, listTasks, workItemCost, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { limitMessage, loadRole, proposalRevisionRole, questionRole, type Role } from "@ceh/factory-roles";
import type { HandlerContext } from "../handler.ts";
import { currentQaProgress, lastQaRun, MAX_QA_ROUNDS } from "../qa-run.ts";
import { MAX_REVIEW_ROUNDS } from "../review.ts";
import { MAX_REVISIONS } from "../feedback.ts";
import { describeReleaseStep, latestReleaseStep } from "../release-step.ts";
import { TRIAGE_STATE } from "../resume.ts";
import { TEST_ENVIRONMENT } from "../test-environment.ts";
import type { StatusFigures } from "./replies.ts";

/** The role in the mode the attempt ran in, for a mode with limits of its own: a question, or Triage's revision of the specs. */
function modeOf(role: Role, attempt: AttemptRow, target: HandlerContext["target"]): Role {
  if (attempt.state.endsWith("-question")) return questionRole(role);
  return attempt.state === TRIAGE_STATE && role.name === "proposal-author" ? proposalRevisionRole(role, target) : role;
}

/** What the last failed attempt's limit was, if it stopped on one; a role that cannot be loaded names none. */
async function lastLimit(ctx: Pick<HandlerContext, "target">, attempts: readonly AttemptRow[]): Promise<string | undefined> {
  const failed = attempts.filter((attempt) => attempt.outcome === "failed").at(-1);
  const reason = failed?.failureReason ?? undefined;
  if (failed === undefined || (reason !== "max-turns" && reason !== "budget")) return undefined;
  try {
    const role = await loadRole(failed.role, ctx.target);
    return limitMessage(modeOf(role, failed, ctx.target), reason);
  } catch {
    return undefined;
  }
}

/** The figures `/status` reports; undefined without a work item. */
export async function statusFigures(ctx: Pick<HandlerContext, "db" | "target">, workItem: WorkItemRow | undefined): Promise<StatusFigures | undefined> {
  if (workItem === undefined) return undefined;
  const [tasks, attempts, costUsd] = await Promise.all([listTasks(ctx.db, workItem.id), listAttempts(ctx.db, workItem.id), workItemCost(ctx.db, workItem.id)]);
  const pending = tasks.find((task) => task.status === "pending");
  const releaseStep = workItem.state === "releasing" ? await latestReleaseStep(ctx.db, workItem) : undefined;
  const step =
    workItem.state === "build"
      ? pending === undefined
        ? "every task is built"
        : `task ${pending.taskId}, ${pending.title}`
      : releaseStep === undefined
        ? `\`${workItem.state}\``
        : describeReleaseStep(releaseStep);
  return {
    changeId: workItem.changeId,
    state: workItem.state,
    step,
    tasks: tasks.length === 0 ? undefined : { done: tasks.filter((task) => task.status === "done").length, total: tasks.length },
    reviewRounds: { done: workItem.reviewRounds, limit: MAX_REVIEW_ROUNDS },
    qa: { rounds: workItem.qaRounds, limit: MAX_QA_ROUNDS, verdict: lastQaRun(attempts)?.verdict, progress: await currentQaProgress(ctx.db, workItem, attempts) },
    limit: await lastLimit(ctx, attempts),
    attempts: attempts.length,
    costUsd,
    ...(await testFigures(ctx, workItem)),
    ...(await acceptanceFigures(ctx, workItem, attempts)),
  };
}

/** The states at and after acceptance, where `/status` counts the acceptance revisions. */
const ACCEPTANCE_STATES: readonly string[] = ["awaiting-acceptance", "releasing", "released"];

/** The acceptance revisions, at or after acceptance, and the production commit once released (add-acceptance-release). */
async function acceptanceFigures(ctx: Pick<HandlerContext, "db" | "target">, workItem: WorkItemRow, attempts: readonly AttemptRow[]): Promise<Pick<StatusFigures, "revisions" | "production">> {
  const done = (await listComments(ctx.db, workItem.id)).filter((comment) => comment.verb === "revise" && comment.outcome === "applied" && comment.stateMet === "awaiting-acceptance").length;
  const revisions = done > 0 || ACCEPTANCE_STATES.includes(workItem.state) ? { revisions: { done, limit: MAX_REVISIONS } } : {};
  if (workItem.state !== "released") return revisions;
  const deployed = attempts.filter((attempt) => attempt.state === "releasing" && attempt.role === "deploy" && attempt.outcome === "succeeded").at(-1)?.result as { commit?: unknown } | null | undefined;
  const commit = typeof deployed?.commit === "string" ? deployed.commit : undefined;
  return commit === undefined ? revisions : { ...revisions, production: { web: ctx.target.environments.prod.web, commit } };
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
