/**
 * Triage (add-acceptance-release, decisions 3, 9 and 10): after the owner's `/revise` at
 * acceptance, the reviewer maps the comment onto the plan's tasks, in Review's place.
 *
 * `triage --issue <n>`, a waitForTaskToken worker task like Review, answering `{ exitCode, tasks }`:
 * 1. Accepts `reviewing`, which the `/revise` set, with an applied acceptance `/revise` to map.
 * 2. Runs the reviewer in revision mode (`overlays/revise.md`, read-only) in the change branch's
 *    worktree at its head, with Review's input folder plus `revision.md`: the owner's comment,
 *    fenced as the owner's feedback. Its attempts are in state `reviewing` and name the comment.
 *    The result must be `changes-requested`, its findings naming plan tasks or none: an `approve`,
 *    a result that fails the schema or a task not in the plan is an invalid result, retried with its
 *    evidence, up to MAX_TRIAGE_ATTEMPTS. The third failure, or a limit, escalates and frees `test`.
 * 3. No classifier runs: the owner's feedback is always a fix round. The named tasks are reopened
 *    as in a review fix round (one bot commit unticks them, `Factory-Review: <attempt id>`), the
 *    review and QA round counts start again at 0, the issue gets one comment with the findings and
 *    the reopened tasks, and the work item is `build` (answer 14). It keeps `test`.
 * A repeated Triage whose mapping succeeded routes it again, in `reviewing` or `build`, and runs no
 * second session.
 */
import { CodeReviewRevisionResult, type CodeReviewFinding } from "@ceh/factory-artifacts";
import {
  closeAttempt,
  listAttempts,
  listComments,
  listTasks,
  openAttempt,
  setQaRounds,
  setReviewRounds,
  setWorkItemState,
  type AttemptRow,
  type CommentRow,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import { AttemptFailed, limitMessage, renderFindings, renderRevisionPrompt, reviewerRevisionRole, type RetryEvidence, type Role, type RunRole } from "@ceh/factory-roles";
import { NotApplicable } from "./approval.ts";
import type { ArtifactStore } from "./build-io.ts";
import { commandText } from "./feedback.ts";
import { escalateWith } from "./escalation.ts";
import { fence } from "./evidence.ts";
import { ensureWorktree, resetToRemoteHead, type GitIdentity } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { counts, TRIAGE_STATE } from "./resume.ts";
import { commitReopened, removeReviewInput, tasksToReopen, writeReviewInput } from "./review.ts";

export { TRIAGE_STATE } from "./resume.ts";

/** Mapping attempts per acceptance revision before the work item escalates. */
export const MAX_TRIAGE_ATTEMPTS = 3;
const REVIEWING = "reviewing";
const BUILD = "build";
const REVIEW_TRAILER = "Factory-Review";
/** Failures that are never retried: a limit, which only a changed YAML line moves, and a wrong auth mode. */
const NO_RETRY: readonly string[] = ["max-turns", "budget", "auth-mode-mismatch"];

export interface TriageContext extends HandlerContext {
  runRole: RunRole;
  /** The reviewer as for a review; Triage runs its revision mode. */
  reviewer: Role;
  store: ArtifactStore;
  /** The local clone the work item's worktree is added to. */
  repo: string;
  /** The factory's home directory; defaults to `factoryHome()`. */
  home?: string;
  committer?: GitIdentity;
}

/**
 * - `fix-round`: the named tasks are reopened, in plan order, and the work item is `build` (exit 14).
 * - `escalate`: the work item is escalated, and `test` is free (exit 3).
 */
export type TriageOutcome = { kind: "fix-round"; workItem: WorkItemRow; tasks: string[] } | { kind: "escalate"; workItem: WorkItemRow; reason: string };

/** The marker that ties the round's issue comment to the mapping attempt, so a repeated Triage posts it once. */
export const triageMarker = (attemptId: string): string => `<!-- factory-triage: ${attemptId} -->`;

export async function triage(ctx: TriageContext, item: WorkItemRow): Promise<TriageOutcome> {
  const { db } = ctx;
  // A Triage repeated after it set `build` (the task died before it answered) routes its mapping again.
  if (item.state !== REVIEWING && item.state !== BUILD) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not revised at acceptance`);
  const revision = await latestRevision(ctx, item);
  if (revision === undefined) throw new NotApplicable(`work item ${item.changeId} has no applied /revise at acceptance to map`);

  const tasks = await listTasks(db, item.id);
  const worktree = await ensureWorktree({ repo: ctx.repo, changeId: item.changeId, branch: item.branch, ...(ctx.home === undefined ? {} : { home: ctx.home }) });
  await resetToRemoteHead(worktree, item.branch, item.changeId);

  const ofRevision = (await listAttempts(db, item.id)).filter((attempt) => attempt.state === TRIAGE_STATE && attempt.role === ctx.reviewer.name && attempt.commentIds.includes(revision.id));
  // A crash can leave an attempt open; it counts as failed, and toward the limit.
  for (const attempt of ofRevision.filter((a) => a.endedAt === null)) await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "error" });
  const mapped = ofRevision.find((attempt) => attempt.outcome === "succeeded");
  if (mapped !== undefined) return route(ctx, item, mapped, worktree);
  if (item.state === BUILD) throw new NotApplicable(`work item ${item.changeId} is build, and no mapping of its revision succeeded`);

  const role = reviewerRevisionRole(ctx.reviewer);
  const planIds = new Set(tasks.map((task) => task.taskId));
  const text = commandText(revision);
  let used = ofRevision.filter((attempt) => counts(attempt, undefined)).length;
  let evidence: RetryEvidence | undefined;
  while (used < MAX_TRIAGE_ATTEMPTS) {
    used += 1;
    const n = (await listAttempts(db, item.id)).filter((attempt) => attempt.role === ctx.reviewer.name).length + 1;
    const input = await writeReviewInput(ctx, item, worktree, n, { revision: text });
    const prompt = renderRevisionPrompt({ changeId: item.changeId, commit: input.commit, inputDir: input.dir, ...(evidence === undefined ? {} : { evidence }) });
    const attempt = await openAttempt(db, { workItemId: item.id, state: TRIAGE_STATE, role: ctx.reviewer.name, storePrefix: input.storePrefix, commentIds: [revision.id] });
    let result: unknown;
    try {
      result = await ctx.runRole(role, { id: item.id, changeId: item.changeId, worktree, issue: { title: "", body: "" }, changeFiles: [], specs: [], inputDir: input.dir, prompt, attemptId: attempt.id }, evidence);
    } catch (error) {
      if (!(error instanceof AttemptFailed)) {
        await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "error" });
        throw error;
      }
      await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: error.reason });
      evidence = { reason: error.reason, evidence: error.evidence };
      if (NO_RETRY.includes(error.reason)) return await escalate(ctx, item, role, used, evidence);
      continue;
    } finally {
      await removeReviewInput(input.dir);
    }
    const problem = mappingProblem(result, planIds);
    if (problem !== undefined) {
      await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "invalid-result" });
      evidence = { reason: "invalid-result", evidence: problem };
      continue;
    }
    const closed = await closeAttempt(db, attempt.id, { outcome: "succeeded", result });
    await ctx.store.put(`${input.storePrefix}/review.json`, `${JSON.stringify(result, null, 2)}\n`);
    return route(ctx, item, closed, worktree);
  }
  return escalate(ctx, item, role, used, evidence);
}

/** The latest applied `/revise` that met the work item awaiting acceptance. */
async function latestRevision(ctx: TriageContext, item: WorkItemRow): Promise<CommentRow | undefined> {
  return (await listComments(ctx.db, item.id)).filter((comment) => comment.verb === "revise" && comment.outcome === "applied" && comment.stateMet === "awaiting-acceptance").at(-1);
}

/** Why a mapping is not acceptable: the schema, `approve` included, then a finding's task not in the plan; undefined if it is. */
function mappingProblem(result: unknown, planIds: ReadonlySet<string>): string | undefined {
  const parsed = CodeReviewRevisionResult.safeParse(result);
  if (!parsed.success) return parsed.error.issues.map((issue) => `review.json: ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n");
  if (parsed.data.findings.length === 0) return "review.json: findings: an owner revision needs at least one finding, naming the task whose code or tests must change, or null.";
  const unknown = [...new Set(parsed.data.findings.flatMap((finding) => (finding.task === null || planIds.has(finding.task) ? [] : [finding.task])))];
  if (unknown.length === 0) return undefined;
  return `The findings name tasks that are not in the plan: ${unknown.join(", ")}. Use only task ids from tasks.json (${[...planIds].join(", ")}), or null for a change that belongs to no task.`;
}

/** Reopens the mapping's tasks, starts the round counts again, comments once and sets `build`. */
async function route(ctx: TriageContext, item: WorkItemRow, attempt: AttemptRow, worktree: string): Promise<TriageOutcome> {
  const { db } = ctx;
  const findings = CodeReviewRevisionResult.parse(attempt.result).findings;
  const ids = tasksToReopen(findings, await listTasks(db, item.id));
  await commitReopened({ ...ctx }, item, worktree, ids, {
    trailer: REVIEW_TRAILER,
    attemptId: attempt.id,
    message: `chore(${item.changeId}): reopen tasks ${ids.join(", ")} for the owner's revision\n\nThe owner revised issue #${String(item.issueNumber)} at acceptance.`,
  });
  await setReviewRounds(db, item.id, 0);
  await setQaRounds(db, item.id, 0);
  const marker = triageMarker(attempt.id);
  if (!(await ctx.forge.listComments(item.issueNumber)).some((comment) => comment.body.includes(marker))) {
    await ctx.forge.comment(item.issueNumber, roundComment(item, findings, ids, marker));
  }
  const current = item.state === BUILD ? item : await setWorkItemState(db, item.id, BUILD, { from: REVIEWING });
  return { kind: "fix-round", workItem: { ...current, reviewRounds: 0, qaRounds: 0 }, tasks: ids };
}

function roundComment(item: WorkItemRow, findings: readonly CodeReviewFinding[], reopened: readonly string[], marker: string): string {
  return [
    `The reviewer mapped your revision of \`${item.changeId}\` onto the plan. The findings (severity, kind, task, location: summary):`,
    fence(renderFindings(findings)),
    `Reopened tasks: ${reopened.join(", ")}. The build roles change them with your comment, then the change is reviewed, deployed to \`test\` and checked by QA, and the factory asks for your acceptance again. The review and QA rounds start again from 0. This work item keeps \`test\` meanwhile.`,
    marker,
  ].join("\n\n");
}

async function escalate(ctx: TriageContext, item: WorkItemRow, role: Role, used: number, last: RetryEvidence | undefined): Promise<TriageOutcome> {
  const limit = limitMessage(role, last?.reason);
  const summary =
    limit !== undefined
      ? `The reviewer stopped on a limit while it mapped your revision. ${limit}`
      : `The reviewer could not map your revision onto the plan: ${String(used)} attempts failed${last === undefined ? "" : `, the last one with \`${last.reason}\``}.`;
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner. ${summary}`,
    ...(last === undefined || limit !== undefined ? [] : ["Evidence from the last attempt:", fence(last.evidence)]),
    "`test` is free. Reply `/resume` with what the build roles should change.",
  ].join("\n\n");
  const transition = await escalateWith(ctx, item, body, `triage escalated after ${String(used)} attempt(s): ${last?.reason ?? "no attempts left"}`);
  if (transition.kind !== "escalate") throw new Error("escalation did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}
