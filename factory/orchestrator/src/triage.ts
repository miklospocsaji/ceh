/**
 * Triage (add-acceptance-release, decisions 3, 9 and 10; fix-revise-updates-spec): after the owner's
 * `/revise` at acceptance, the proposal author writes it into the specs, then the reviewer maps the
 * comment onto the plan's tasks, in Review's place.
 *
 * `triage --issue <n>`, a waitForTaskToken worker task like Review, answering `{ exitCode, tasks }`:
 * 1. Accepts `reviewing`, which the `/revise` set, with an applied acceptance `/revise` to map. Both
 *    sessions get its text and that of each `/resume` given for it; their attempts are in state
 *    `reviewing` and name those comments.
 * 2. Revises the specs (`revise-specs.ts`): one commit, or none when nothing contradicts the comment.
 *    A revision that is on the branch is not repeated, unless a newer `/resume` has text it never got.
 * 3. Runs the reviewer in revision mode (`overlays/revise.md`, read-only) in the change branch's
 *    worktree at its head, with Review's input folder plus `revision.md`, the owner's words fenced as
 *    feedback, and `open-findings.json`, what the unfinished tasks were reopened with, if there are any.
 *    The result must be `changes-requested`, its findings naming plan tasks or none: an `approve`,
 *    a result that fails the schema or a task not in the plan is an invalid result, retried with its
 *    evidence. A mapping from before the latest revision of the specs is not used.
 * 4. Each step has MAX_TRIAGE_ATTEMPTS, counted again after the `/resume` of an escalation. The third
 *    failure, or a limit, escalates and frees `test`, with no task reopened.
 * 5. No classifier runs: the owner's feedback is always a fix round. The mapping takes over every
 *    unfinished task that was reopened before, so their builds get its findings and no earlier ones,
 *    and the done tasks it names are reopened as in a review fix round (one bot commit unticks them,
 *    `Factory-Review: <attempt id>`). The review and QA round counts start again at 0, the issue gets
 *    one comment with what changed in the specs, the findings and the tasks, and the work item is
 *    `build` (answer 14, with every unfinished task). It keeps `test` if it holds it.
 * A repeated Triage whose mapping succeeded routes it again, in `reviewing` or `build`, and runs no
 * session.
 */
import { CodeReviewRevisionResult, SpecRevisionResult, type CodeReviewFinding } from "@ceh/factory-artifacts";
import { closeAttempt, heldEnvironment, listAttempts, listTasks, openAttempt, setQaRounds, setReviewRounds, setWorkItemState, takeOverTasks, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, limitMessage, renderFindings, renderRevisionPrompt, reviewerRevisionRole, type RetryEvidence, type Role } from "@ceh/factory-roles";
import { NotApplicable } from "./approval.ts";
import type { ArtifactStore } from "./build-io.ts";
import { commandText } from "./feedback.ts";
import { escalateWith } from "./escalation.ts";
import { fence } from "./evidence.ts";
import { ensureWorktree, resetToRemoteHead } from "./git.ts";
import { counts, retriesSince, TRIAGE_STATE, triageProgress, type TriageProgress } from "./resume.ts";
import { commitReopened, removeReviewInput, tasksToReopen, writeReviewInput } from "./review.ts";
import { committedRevisions, MAX_TRIAGE_ATTEMPTS, NO_RETRY, reviseSpecs, type SpecRevisionContext, type StepFailure } from "./revise-specs.ts";
import { fixRoundOf } from "./step.ts";

export { TRIAGE_STATE } from "./resume.ts";
export { MAX_TRIAGE_ATTEMPTS } from "./revise-specs.ts";

const REVIEWING = "reviewing";
const BUILD = "build";
const REVIEW_TRAILER = "Factory-Review";

export interface TriageContext extends SpecRevisionContext {
  /** The reviewer as for a review; Triage runs its revision mode. */
  reviewer: Role;
  store: ArtifactStore;
  /** The local clone the work item's worktree is added to. */
  repo: string;
  /** The factory's home directory; defaults to `factoryHome()`. */
  home?: string;
}

/**
 * - `fix-round`: `tasks` are the unfinished tasks, in plan order, and the work item is `build` (exit 14).
 * - `escalate`: the work item is escalated, and `test` is free (exit 3).
 */
export type TriageOutcome = { kind: "fix-round"; workItem: WorkItemRow; tasks: string[] } | { kind: "escalate"; workItem: WorkItemRow; reason: string };

/** The marker that ties the round's issue comment to the mapping attempt, so a repeated Triage posts it once. */
export const triageMarker = (attemptId: string): string => `<!-- factory-triage: ${attemptId} -->`;

export async function triage(ctx: TriageContext, item: WorkItemRow): Promise<TriageOutcome> {
  const { db } = ctx;
  // A Triage repeated after it set `build` (the task died before it answered) routes its mapping again.
  if (item.state !== REVIEWING && item.state !== BUILD) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not revised at acceptance`);
  const progress = await triageProgress(db, item.id);
  if (progress === undefined) throw new NotApplicable(`work item ${item.changeId} has no applied /revise at acceptance to map`);

  const worktree = await ensureWorktree({ repo: ctx.repo, changeId: item.changeId, branch: item.branch, ...(ctx.home === undefined ? {} : { home: ctx.home }) });
  await resetToRemoteHead(worktree, item.branch, item.changeId);

  // A crash can leave an attempt open; it counts as failed, and toward the limit.
  for (const attempt of progress.attempts.filter((a) => a.endedAt === null)) await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "error" });
  if (progress.mapping !== undefined) return route(ctx, item, progress.mapping, worktree);
  if (item.state === BUILD) throw new NotApplicable(`work item ${item.changeId} is build, and no mapping of its revision succeeded`);

  const revised = await reviseSpecs(ctx, item, worktree, progress);
  if (revised.kind === "failed") return escalateRevision(ctx, item, revised.failure);
  const mapped = await mapRevision(ctx, item, worktree, progress, revised.attempt);
  return mapped.kind === "failed" ? escalateMapping(ctx, item, worktree, mapped.failure) : route(ctx, item, mapped.attempt, worktree);
}

/** Runs the reviewer's mapping of the comment on the revised specs until one is acceptable, at most MAX_TRIAGE_ATTEMPTS times since `revision`. */
async function mapRevision(ctx: TriageContext, item: WorkItemRow, worktree: string, progress: TriageProgress, revision: AttemptRow): Promise<{ kind: "mapped"; attempt: AttemptRow } | { kind: "failed"; failure: StepFailure }> {
  const { db } = ctx;
  const { revise, resumes } = progress;
  const role = reviewerRevisionRole(ctx.reviewer);
  const planIds = new Set((await listTasks(db, item.id)).map((task) => task.taskId));
  const open = await openFindings(ctx, item);
  const resetAt = await retriesSince(db, item.id);
  let used = progress.attempts.filter((attempt) => attempt.role === role.name && BigInt(attempt.id) > BigInt(revision.id) && counts(attempt, resetAt)).length;
  let last: RetryEvidence | undefined;
  while (used < MAX_TRIAGE_ATTEMPTS) {
    used += 1;
    const n = (await listAttempts(db, item.id)).filter((attempt) => attempt.role === role.name).length + 1;
    const input = await writeReviewInput(ctx, item, worktree, n, { revision: commandText(revise), guidance: resumes.map(commandText), ...(open === undefined ? {} : { openFindings: open }) });
    const prompt = renderRevisionPrompt({ changeId: item.changeId, commit: input.commit, inputDir: input.dir, openFindings: open !== undefined, ...(last === undefined ? {} : { evidence: last }) });
    const attempt = await openAttempt(db, { workItemId: item.id, state: TRIAGE_STATE, role: role.name, storePrefix: input.storePrefix, commentIds: [revise.id, ...resumes.map((resume) => resume.id)] });
    let result: unknown;
    try {
      result = await ctx.runRole(role, { id: item.id, changeId: item.changeId, worktree, issue: { title: "", body: "" }, changeFiles: [], specs: [], inputDir: input.dir, prompt, attemptId: attempt.id }, last);
    } catch (error) {
      if (!(error instanceof AttemptFailed)) {
        await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "error" });
        throw error;
      }
      await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: error.reason });
      last = { reason: error.reason, evidence: error.evidence };
      if (NO_RETRY.includes(error.reason)) break;
      continue;
    } finally {
      await removeReviewInput(input.dir);
    }
    const problem = mappingProblem(result, planIds);
    if (problem !== undefined) {
      await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "invalid-result" });
      last = { reason: "invalid-result", evidence: problem };
      continue;
    }
    const closed = await closeAttempt(db, attempt.id, { outcome: "succeeded", result });
    await ctx.store.put(`${input.storePrefix}/review.json`, `${JSON.stringify(result, null, 2)}\n`);
    return { kind: "mapped", attempt: closed };
  }
  return { kind: "failed", failure: { role, used, last } };
}

/** What the unfinished tasks were reopened with, for the mapping to replace; undefined when that is nothing. */
async function openFindings(ctx: TriageContext, item: WorkItemRow): Promise<{ tasks: unknown[] } | undefined> {
  const tasks: unknown[] = [];
  for (const task of (await listTasks(ctx.db, item.id)).filter((row) => row.status === "pending")) {
    const fix = await fixRoundOf(ctx, item, task);
    const findings = fix?.findings ?? [];
    const qa = fix?.qa ?? { scenarios: [], findings: [] };
    if (findings.length + qa.scenarios.length + qa.findings.length === 0) continue;
    tasks.push({ id: task.taskId, ...(fix?.qa === undefined ? { findings } : { qa }) });
  }
  return tasks.length === 0 ? undefined : { tasks };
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

/** Applies the mapping to the tasks, starts the round counts again, comments once and sets `build`. */
async function route(ctx: TriageContext, item: WorkItemRow, mapping: AttemptRow, worktree: string): Promise<TriageOutcome> {
  const { db } = ctx;
  const findings = CodeReviewRevisionResult.parse(mapping.result).findings;
  const tasks = await applyMapping(ctx, item, mapping, findings, worktree);
  await setReviewRounds(db, item.id, 0);
  await setQaRounds(db, item.id, 0);
  const marker = triageMarker(mapping.id);
  if (!(await ctx.forge.listComments(item.issueNumber)).some((comment) => comment.body.includes(marker))) {
    await ctx.forge.comment(item.issueNumber, await roundComment(ctx, item, worktree, findings, tasks, marker));
  }
  const current = item.state === BUILD ? item : await setWorkItemState(db, item.id, BUILD, { from: REVIEWING });
  return { kind: "fix-round", workItem: { ...current, reviewRounds: 0, qaRounds: 0 }, tasks: tasks.unfinished };
}

interface MappedTasks {
  /** The tasks the findings name, in plan order. */
  named: string[];
  /** The other tasks of the mapping: unfinished ones it took over with no finding of their own. */
  takenOver: string[];
  /** Every unfinished task, in plan order: what the build loop builds. */
  unfinished: string[];
}

/**
 * Gives the tasks to the mapping (fix-revise-updates-spec, decision 6): it takes the unfinished ones
 * over, and reopens the done ones its findings name, in one commit that unticks them. Repeat-safe.
 */
async function applyMapping(ctx: TriageContext, item: WorkItemRow, mapping: AttemptRow, findings: readonly CodeReviewFinding[], worktree: string): Promise<MappedTasks> {
  const before = await listTasks(ctx.db, item.id);
  const named = tasksToReopen(findings, before);
  await takeOverTasks(ctx.db, item.id, mapping.id, named);
  const done = before.filter((task) => task.status === "done" && named.includes(task.taskId)).map((task) => task.taskId);
  // An unfinished task is not ticked, so only the done ones make a commit.
  if (done.length > 0) {
    await commitReopened(ctx, item, worktree, done, {
      trailer: REVIEW_TRAILER,
      attemptId: mapping.id,
      message: `chore(${item.changeId}): reopen tasks ${done.join(", ")} for the owner's revision\n\nThe owner revised issue #${String(item.issueNumber)} at acceptance.`,
    });
  }
  const unfinished = (await listTasks(ctx.db, item.id)).filter((task) => task.status === "pending");
  return {
    named,
    takenOver: unfinished.filter((task) => task.reopenedBy === mapping.id && !named.includes(task.taskId)).map((task) => task.taskId),
    unfinished: unfinished.map((task) => task.taskId),
  };
}

/** The round's one comment: what the specs now say, what they do not hold, the findings and the tasks. What a session wrote is fenced. */
async function roundComment(ctx: TriageContext, item: WorkItemRow, worktree: string, findings: readonly CodeReviewFinding[], tasks: MappedTasks, marker: string): Promise<string> {
  const progress = await triageProgress(ctx.db, item.id);
  const changed = await whatChanged(ctx, item, worktree, progress);
  const latest = progress?.revision === undefined ? undefined : SpecRevisionResult.parse(progress.revision.result);
  const list = (entries: readonly string[]) => fence(entries.map((entry) => `- ${entry}`).join("\n"));
  const keeps = (await heldEnvironment(ctx.db, item.id)) !== undefined;
  return [
    ...(changed.length === 0 ? [`Nothing in the specs of \`${item.changeId}\` contradicted your revision, so they did not change.`] : changed),
    ...(latest === undefined || latest.notInSpecs.length === 0 ? [] : ["The specs do not hold these parts of your revision, since no scenario covers them. They are built anyway:", list(latest.notInSpecs)]),
    ...(latest === undefined || latest.staleDocuments.length === 0 ? [] : ["These documents still say otherwise, and no role may correct them:", list(latest.staleDocuments.map(({ path, says }) => `${path}: ${says}`))]),
    "The reviewer mapped your revision onto the plan. The findings (severity, kind, task, location: summary):",
    fence(renderFindings(findings)),
    `Reopened tasks: ${tasks.named.join(", ")}.${tasks.takenOver.length === 0 ? "" : ` Still unfinished, and now built without their earlier findings: ${tasks.takenOver.join(", ")}.`}`,
    `The build roles change them with your comment, then the change is reviewed, deployed to \`test\`${keeps ? "" : " once that is free"} and checked by QA, and the factory asks for your acceptance again. The review and QA rounds start again from 0.${keeps ? " This work item keeps `test` meanwhile." : ""}`,
    marker,
  ].join("\n\n");
}

/** What the committed revisions of the specs changed, in the sessions' fenced words, as paragraphs of a comment; none without one. */
async function whatChanged(ctx: TriageContext, item: WorkItemRow, worktree: string, progress: TriageProgress | undefined): Promise<string[]> {
  const changes = progress === undefined ? [] : (await committedRevisions(ctx, worktree, progress)).map((attempt) => SpecRevisionResult.parse(attempt.result).whatChanged);
  if (changes.length === 0) return [];
  return [`The proposal author revised the specs of \`${item.changeId}\` for your revision. ${changes.length === 1 ? "What changed:" : `What changed, in ${String(changes.length)} steps, oldest first:`}`, ...changes.map(fence)];
}

function escalateRevision(ctx: TriageContext, item: WorkItemRow, failure: StepFailure): Promise<TriageOutcome> {
  return escalate(ctx, item, failure, {
    limit: "The proposal author stopped on a limit while it revised the specs for your revision.",
    failed: "The proposal author could not revise the specs for your revision",
    next: "No task was reopened, and nothing of the failed attempts was committed. Reply `/resume` to try the revision again. Text after it is added to your revision, such as the value you want if you named none.",
  });
}

async function escalateMapping(ctx: TriageContext, item: WorkItemRow, worktree: string, failure: StepFailure): Promise<TriageOutcome> {
  const changed = await whatChanged(ctx, item, worktree, await triageProgress(ctx.db, item.id));
  return escalate(ctx, item, failure, {
    limit: "The reviewer stopped on a limit while it mapped your revision.",
    failed: "The reviewer could not map your revision onto the plan",
    ...(changed.length === 0 ? {} : { changed: [...changed, "This revision of the specs stays on the branch."] }),
    next: "No task was reopened. Reply `/resume` to map the revision again. Text after it is added to your revision as further guidance.",
  });
}

async function escalate(ctx: TriageContext, item: WorkItemRow, { role, used, last }: StepFailure, says: { limit: string; failed: string; changed?: string[]; next: string }): Promise<TriageOutcome> {
  const limit = limitMessage(role, last?.reason);
  const summary = limit !== undefined ? `${says.limit} ${limit}` : `${says.failed}: ${String(used)} attempt${used === 1 ? "" : "s"} failed${last === undefined ? "" : `, the last one with \`${last.reason}\``}.`;
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner. ${summary}`,
    ...(last === undefined || limit !== undefined ? [] : ["Evidence from the last attempt:", fence(last.evidence)]),
    ...(says.changed ?? []),
    `${says.next} This work item no longer holds \`test\`.`,
  ].join("\n\n");
  const transition = await escalateWith(ctx, item, body, `triage escalated after ${String(used)} ${role.name} attempt(s): ${last?.reason ?? "no attempts left"}`);
  if (transition.kind !== "escalate") throw new Error("escalation did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}
