/**
 * The `command` task's handler (add-owner-commands design, "Command handler"): one owner command,
 * read from the forge by its comment id, decided by the work item's state, answered once.
 *
 * 1. The comment is read through the Forge. One not by the target's owner (compared ignoring
 *    case), on another issue than the task's, missing, or holding no command is InvalidCommand:
 *    nothing is recorded, done or posted. The webhook's check is the gate; this is the proof.
 * 2. In one transaction: the issue's work item is locked (`SELECT … FOR UPDATE`), so commands on
 *    one work item are decided one at a time; the comment is recorded, and a comment recorded
 *    already ends here as a `duplicate`, with no effect and no reply; the command is decided by
 *    the table below, its effect applied and its outcome recorded. No role session runs here.
 * 3. After the commit, the one reply is posted. A crash in between leaves the command applied and
 *    unanswered, and a redelivery does not repeat it: `/status` shows where it stands. A
 *    `/question` (add-approval-feedback) opens its attempt under the lock, and its session runs
 *    after the commit, so an `/approve` or `/revise` meanwhile goes through at once; its reply is
 *    the answer.
 *
 * | Work item state                  | /approve                       | /revise, /question             | /abort              | /resume                  | /status, /help |
 * | none                             | refused: nothing awaits        | refused: nothing awaits        | refused: nothing runs | refused: no work item  | applied        |
 * | intake … plan, reviewing         | busy                           | busy                           | applied: stops      | refused: running         | applied        |
 * | awaiting-{proposal,design}-appr. | applied (refused if none open) | applied, or refused (limits)   | applied: stops      | refused: running         | applied        |
 * | build                            | refused: nothing awaits        | refused: `/abort`, a new issue | applied: stops      | refused: running         | applied        |
 * | aborted, escalated               | refused: `/resume`             | refused: `/resume`             | refused: nothing runs | applied: starts        | applied        |
 * | pr-open                          | refused: the PR is open        | refused: the PR is open        | refused: nothing runs | refused: the PR is open | applied        |
 * | deploying-test, qa               | busy                           | busy                           | applied: stops      | refused: running         | applied        |
 * | awaiting-test                    | refused: waits for `test`      | refused: waits for `test`      | applied: stops      | refused: running         | applied        |
 * | pr-open, holding `test`          | refused: the PR is open        | refused: the PR is open        | applied: frees test | refused: the PR is open | applied        |
 *
 * Stopping a work item frees the target's `test` environment if it holds it, or takes it off its
 * queue (add-test-deploy). A closed issue of a `pr-open` work item that holds `test`, as a merge
 * closes it, only frees `test` and comments once; the work item stays `pr-open`.
 *
 * A `/resume` with no text of a work item escalated after a `changes-requested` review is refused:
 * it resumes as a fix round, and the builders need the owner's guidance (add-reviewer). So is one
 * of a work item escalated on a QA run's report (add-qa-explorer, `qaEscalation`).
 * Neither is refused while an acceptance `/revise` is unfinished: that is finished first, in Triage,
 * and needs no text (fix-revise-updates-spec, decision 7).
 * A `/resume` is refused, too, of a work item stopped in `releasing` whose unmerged branch was changed after its archive
 * commit: the reply gives the commands that reset it (fix-spec-length-at-release, decision 7).
 * An unknown verb is `unknown` in every state. `/resume` is "running" while DescribeExecution says
 * so, whatever the state; a work item in a running state whose execution ended (stopped or failed
 * outside the factory) can be resumed. A local run's work item, with no execution, answers `/abort`
 * and `/resume` with `pnpm factory run` (add-work-item-resume).
 */
import { ForgeError, type IssueComment } from "@ceh/factory-forge";
import {
  findWorkItemByIssue,
  abortOpenAttempts,
  closeApproval,
  environmentStatus,
  heldEnvironment,
  closeAttempt,
  findOpenApproval,
  inTransaction,
  lockWorkItem,
  openAttempt,
  openQuestionAttempt,
  recordComment,
  setCommentOutcome,
  setWorkItemState,
  stageComments,
  stageQuestions,
  workItemCost,
  type CommentOutcome,
  type CommentRow,
  type Stage,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import { effectiveAuthMode, questionLimits, specRevisionLimits, type Role, type RunRole } from "@ceh/factory-roles";
import type { Approver, Reviser, TaskTokens } from "../approval.ts";
import type { ArtifactStore } from "../build-io.ts";
import { pendingDesignFlaw } from "../design-flaw.ts";
import { MAX_QUESTIONS, MAX_REVISIONS } from "../feedback.ts";
import type { HandlerContext } from "../handler.ts";
import { resumeTarget } from "../intake.ts";
import type { ResetCommands } from "../reset-commands.ts";
import { triageProgress } from "../resume.ts";
import { freeTestLocked, TEST_ENVIRONMENT, type FreeOutcome } from "../test-environment.ts";
import { ABORT_ERROR, clusterOf, latestOpenTask, resumeExecutionName, type EcsTasks, type Executions } from "./executions.ts";
import { parseCommand, type Command, type KnownVerb } from "./parse.ts";
import { answerQuestion, type PendingQuestion } from "./question.ts";
import {
  abortedReply,
  busyReply,
  doneReply,
  helpReply,
  issueClosedComment,
  localRunReply,
  nothingAwaitsDuringBuildReply,
  nothingAwaitsReply,
  nothingRunsReply,
  testFreedOnCloseComment,
  waitingForTestReply,
  overBudgetReply,
  pullRequestOpenReply,
  questionBusyReply,
  questionLimitReply,
  questionNeedsTextReply,
  resumeArchivedBranchReply,
  resumeClosedIssueReply,
  resumeFailedReply,
  releasingReply,
  resumeNeedsGuidanceReply,
  resumeNoWorkItemReply,
  resumePullRequestOpenReply,
  resumeRunningReply,
  finishingRevisionReply,
  resumingReply,
  revisedReply,
  reviseFailedReply,
  reviseNeedsTextReply,
  revisionLimitReply,
  statusReply,
  unknownReply,
} from "./replies.ts";
import { statusFigures } from "./status.ts";

export type { Approver as CommandApprover } from "../approval.ts";

/** What a `/question` needs: the authors whose question mode answers it, and a runner. */
export interface QuestionContext {
  /** Runs the question session; it records into the question's attempt, named on the work item. */
  runRole: RunRole;
  proposalAuthor: Role;
  architect: Role;
  /** The reviewer, who maps a revision and answers at acceptance; the worker always gives it. */
  reviewer?: Role;
  /** The artifact store, where each task's last green gates are, for a question at acceptance; the worker always gives it. */
  store?: ArtifactStore;
  /** Where the fresh clone for an answer goes; defaults to the system's temp directory. */
  home?: string;
}

export interface CommandContext extends HandlerContext {
  /** The state machine's executions, for `/abort`, `/resume` and a closed issue; absent in a local run. */
  executions?: Executions;
  /** ECS, for stopping the task a stopped execution leaves running; absent in a local run. */
  ecsTasks?: EcsTasks;
  /** Applies an `/approve` to a work item awaiting approval: SendTaskSuccess in the cloud, the local approval in a local run. */
  approve: Approver;
  /** Applies a `/revise` that passed its checks: SendTaskSuccess with the decision `revise` in the cloud, the state alone locally. */
  revise: Reviser;
  question: QuestionContext;
  /** Where the budget check reads FACTORY_AUTH_MODE, as the sessions' runner does; defaults to `process.env`, as there. */
  env?: Record<string, string | undefined>;
  /** Step Functions' SendTaskSuccess, for handing a freed `test` to the next in its queue; absent in a local run. */
  taskTokens?: TaskTokens;
  /**
   * Whether the change branch was changed after its archive commit, with what resets it
   * (fix-spec-length-at-release, decision 7). It needs a clone, so it is asked only for a `/resume` of
   * a work item stopped in `releasing` whose pull request is not merged. Absent in a local run.
   */
  changedAfterArchive?: (workItem: WorkItemRow) => Promise<ResetCommands | undefined>;
}

/** A comment the task must not act on; the worker exits 2. */
export class InvalidCommand extends Error {
  override readonly name = "InvalidCommand";
}

/** Handling a command failed after it was read; `command` names it for the fixed reply. */
export class CommandFailed extends Error {
  override readonly name = "CommandFailed";
  readonly command: Command;

  constructor(command: Command, cause: unknown) {
    super(`/${command.written} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.command = command;
  }
}

/**
 * What the command came to: the outcome the ledger records, or `duplicate` for a comment
 * recorded already, which changed nothing and was not answered again.
 */
export interface CommandOutcome {
  outcome: CommentOutcome | "duplicate";
  command: Command;
  /** The issue's work item as the command met it. */
  workItem: WorkItemRow | undefined;
  /** An `/approve` or `/revise` whose resume failed, or a `/question` whose session failed on something else than its own limits. */
  error?: unknown;
  /** An applied `/approve` of a design whose confirmation could not be posted. */
  commentError?: unknown;
  /** An `/abort` whose StopTask failed; the abort went on. */
  stopTaskError?: unknown;
}

/** What a closed issue came to: the work item aborted, `test` freed by a `pr-open` holder, or nothing ran. */
export interface ClosedOutcome {
  outcome: "aborted" | "freed" | "nothing";
  workItem: WorkItemRow | undefined;
  /** A StopTask that failed; the abort went on. */
  stopTaskError?: unknown;
  /** Handing a freed `test` to the next in its queue failed; the next free or acquire hands it over. */
  handoverError?: unknown;
}

/** The context a closed issue needs: no command is applied, so no approver or question session. */
export type ClosedContext = Pick<CommandContext, "db" | "forge" | "target" | "executions" | "ecsTasks" | "taskTokens">;

/**
 * The issue was closed (`command --issue <n> --closed`): a running work item is stopped as by
 * `/abort`, and the issue gets one fixed comment. Anything else does nothing, and so does an issue
 * whose work item's pull request is merged: that merge releases the change.
 */
export async function handleIssueClosed(ctx: ClosedContext, issueNumber: number): Promise<ClosedOutcome> {
  // A merge closes the issue: the pull request's own close releases the change, so the issue's does nothing (add-acceptance-release, decision 17).
  const found = await findWorkItemByIssue(ctx.db, ctx.target.repository, issueNumber);
  if (found !== undefined && (await ctx.forge.findMergedPullRequest(found.branch)) !== undefined) return { outcome: "nothing", workItem: found };
  const decided = await inTransaction(ctx.db, async (tx) => {
    const workItem = await lockWorkItem(tx, ctx.target.repository, issueNumber);
    if (workItem === undefined || workItem.executionArn === null) return { workItem, stopped: undefined, freed: undefined };
    // A merge closes the issue of a deployed work item: it keeps its state, and only `test` is freed.
    if (workItem.state === PR_OPEN) {
      const freed = (await holdsTest({ ...ctx, db: tx }, workItem)) ? await freeTestLocked({ db: tx, target: ctx.target, taskTokens: requireTaskTokens(ctx) }, workItem) : undefined;
      return { workItem, stopped: undefined, freed };
    }
    if (!isRunning(workItem)) return { workItem, stopped: undefined, freed: undefined };
    const stopped = await stopWorkItem({ ...ctx, db: tx }, workItem, { by: CLOSED_BY, cause: "The work item's issue was closed." });
    return { workItem, stopped, freed: undefined };
  });
  const { workItem, stopped, freed } = decided;
  if (freed !== undefined) {
    await ctx.forge.comment(issueNumber, testFreedOnCloseComment(workItem, freed.next?.issueNumber));
    return { outcome: "freed", workItem, ...(freed.handoverError === undefined ? {} : { handoverError: freed.handoverError }) };
  }
  if (stopped === undefined) return { outcome: "nothing", workItem };
  await ctx.forge.comment(issueNumber, issueClosedComment(stopped.workItem, stopped.from));
  return {
    outcome: "aborted",
    workItem,
    ...(stopped.stopTaskError === undefined ? {} : { stopTaskError: stopped.stopTaskError }),
    ...(stopped.freed?.handoverError === undefined ? {} : { handoverError: stopped.freed.handoverError }),
  };
}

const PR_OPEN = "pr-open";

/** Whether the work item holds the target's `test` environment. */
async function holdsTest(ctx: Pick<HandlerContext, "db">, workItem: WorkItemRow): Promise<boolean> {
  return (await heldEnvironment(ctx.db, workItem.id))?.name === TEST_ENVIRONMENT;
}

/**
 * The Step Functions client for a handover of `test`. Without one (a test, or a local ledger) it
 * is asked only if there is someone to hand `test` to, and then refuses: `test` stays free and the
 * queue as it is, so the next free or acquire hands it over.
 */
export function requireTaskTokens(ctx: Pick<CommandContext, "taskTokens">): TaskTokens {
  if (ctx.taskTokens !== undefined) return ctx.taskTokens;
  const missing = () => Promise.reject(new Error("no Step Functions client configured"));
  return { succeed: missing, fail: missing };
}

/** Who closed an approval when the issue was closed: no login is known, so a fixed name. */
const CLOSED_BY = "issue-closed";
/** The states with nothing to stop: the work item has stopped, or its pull request is open. */
const NOT_RUNNING: readonly string[] = ["aborted", "escalated", "pr-open", "released", "rejected"];

function isRunning(workItem: WorkItemRow): boolean {
  return !NOT_RUNNING.includes(workItem.state);
}

export interface Stopped {
  workItem: WorkItemRow;
  /** The state it stopped in. */
  from: string;
  stopTaskError?: unknown;
  /** What freeing `test` did: it held it, waited for it, or neither. */
  freed?: FreeOutcome;
}

/**
 * Stops a running work item (design, "Command handler: /abort and --closed"), under the caller's
 * lock: StopExecution if its execution runs, with a fixed error and cause; then StopTask on the
 * execution's latest submitted task that no later event closed, since Step Functions leaves a
 * waitForTaskToken task (Plan, Adopt) running; then its open attempts are closed `aborted`, its
 * approval `aborted`, and the work item becomes `aborted`, recording where it stopped; `test` is
 * freed, or the queue left. A rejection (add-acceptance-release, decision 16) ends the same way
 * with the approval closed `rejected` and the work item `rejected`. A failed StopTask is reported
 * and the stop goes on: the task's late writes are refused by compare-and-set.
 */
export async function stopWorkItem(
  ctx: ClosedContext,
  workItem: WorkItemRow,
  why: { by: string; cause: string },
  end: { state: "aborted" | "rejected"; outcome: "aborted" | "rejected" } = { state: "aborted", outcome: "aborted" },
): Promise<Stopped> {
  let stopTaskError: unknown;
  // A local run's work item has no execution to stop (a rejection can meet one).
  if (workItem.executionArn !== null) stopTaskError = await stopExecution(ctx, workItem.executionArn, why.cause);
  await abortOpenAttempts(ctx.db, workItem.id);
  await closeApproval(ctx.db, workItem.id, why.by, end.outcome);
  const stopped = await setWorkItemState(ctx.db, workItem.id, end.state, { from: workItem.state });
  // Under the caller's lock of the work item's row, as freeTest takes it.
  const freed = await freeTestLocked({ db: ctx.db, target: ctx.target, taskTokens: requireTaskTokens(ctx) }, workItem);
  return { workItem: stopped, from: workItem.state, freed, ...(stopTaskError === undefined ? {} : { stopTaskError }) };
}

/** StopExecution if the execution runs, then StopTask on its open task; a failed StopTask is returned, not thrown. */
export async function stopExecution(ctx: ClosedContext, arn: string, cause: string): Promise<unknown> {
  const { executions, ecsTasks } = requireAws(ctx);
  let stopTaskError: unknown;
  if ((await executions.describe(arn)).status === "RUNNING") {
    await executions.stop(arn, ABORT_ERROR, cause);
    const task = latestOpenTask(await executions.history(arn));
    const cluster = task === undefined ? undefined : clusterOf(task);
    if (task !== undefined && cluster !== undefined) {
      try {
        await ecsTasks.stop(cluster, task, cause);
      } catch (error) {
        stopTaskError = error;
      }
    }
  }
  return stopTaskError;
}

function requireAws(ctx: ClosedContext): { executions: Executions; ecsTasks: EcsTasks } {
  if (ctx.executions === undefined || ctx.ecsTasks === undefined) throw new Error("no Step Functions or ECS client configured");
  return { executions: ctx.executions, ecsTasks: ctx.ecsTasks };
}

/** The states in which a role runs, so a command that needs the owner's turn is busy. */
const RUNNING: readonly string[] = ["intake", "proposal", "proposal-approved", "design", "design-review", "plan", "reviewing", "deploying-test", "qa", "releasing"];
/** The final states (add-acceptance-release): nothing awaits, runs or resumes, and a new issue starts new work. */
const DONE: readonly string[] = ["released", "rejected"];
/** Waiting for the target's `test` environment: nothing awaits the owner, and the reply names the holder. */
const AWAITING_TEST = "awaiting-test";
/** The commands the busy reply covers; the others have their own answer in a running state. */
const BUSY_VERBS: readonly KnownVerb[] = ["approve", "revise", "question"];
const AWAITING: readonly string[] = ["awaiting-proposal-approval", "awaiting-design-approval", "awaiting-acceptance"];
/** How long an open question attempt keeps a work item busy; older ones were left by a crash. */
export const QUESTION_STALE_MS = 30 * 60 * 1000;

type Decision = Pick<CommandOutcome, "error" | "commentError" | "stopTaskError"> & { outcome: CommentOutcome; reply: string | undefined; question?: PendingQuestion };

/**
 * What a comment row holds until its decision is known, inside the transaction that records it,
 * so no one else ever sees it.
 */
const UNDECIDED: CommentOutcome = "refused";

export async function handleCommand(ctx: CommandContext, issueNumber: number, commentId: number): Promise<CommandOutcome> {
  const comment = await readComment(ctx, commentId);
  if (comment.author.toLowerCase() !== ctx.target.owner.toLowerCase()) {
    throw new InvalidCommand(`comment ${String(commentId)} is by ${comment.author}, not by the owner ${ctx.target.owner}`);
  }
  if (comment.issueNumber !== issueNumber) {
    throw new InvalidCommand(`comment ${String(commentId)} is on #${String(comment.issueNumber)}, not on issue #${String(issueNumber)}`);
  }
  const command = parseCommand(comment.body);
  if (command === undefined) throw new InvalidCommand(`comment ${String(commentId)} has no command on its first line`);

  try {
    const decided = await inTransaction(ctx.db, async (tx) => {
      const workItem = await lockWorkItem(tx, ctx.target.repository, issueNumber);
      const recorded = await recordComment(tx, {
        workItemId: workItem?.id ?? null,
        repository: ctx.target.repository,
        issueNumber,
        githubCommentId: comment.id,
        author: comment.author,
        verb: command.written,
        body: comment.body,
        outcome: UNDECIDED,
        stateMet: workItem?.state ?? null,
      });
      if (recorded === undefined) return { workItem, decision: undefined };
      const decision = await decide({ ...ctx, db: tx }, command, workItem, recorded);
      if (decision.outcome !== recorded.outcome) await setCommentOutcome(tx, recorded.id, decision.outcome);
      return { workItem, decision };
    });
    const { workItem, decision } = decided;
    if (decision === undefined) return { outcome: "duplicate", command, workItem };
    if (decision.reply !== undefined) await ctx.forge.comment(issueNumber, decision.reply);
    // A question's session runs after the commit, off the lock; its answer is the one reply.
    const error = decision.question === undefined ? decision.error : await answerQuestion(ctx, decision.question);
    const { outcome, commentError, stopTaskError } = decision;
    return {
      outcome,
      command,
      workItem,
      ...(error === undefined ? {} : { error }),
      ...(commentError === undefined ? {} : { commentError }),
      ...(stopTaskError === undefined ? {} : { stopTaskError }),
    };
  } catch (error) {
    throw new CommandFailed(command, error);
  }
}

async function readComment(ctx: CommandContext, commentId: number): Promise<IssueComment> {
  try {
    return await ctx.forge.getComment(commentId);
  } catch (error) {
    if (error instanceof ForgeError && error.kind === "not-found") throw new InvalidCommand(`comment ${String(commentId)} not found`);
    throw error;
  }
}

async function decide(ctx: CommandContext, command: Command, workItem: WorkItemRow | undefined, recorded: CommentRow): Promise<Decision> {
  const { verb } = command;
  if (verb === "unknown") return { outcome: "unknown", reply: unknownReply(command) };
  if (verb === "help") return { outcome: "applied", reply: helpReply() };
  if (verb === "status") return { outcome: "applied", reply: statusReply(await statusFigures(ctx, workItem)) };

  const state = workItem?.state;
  if (state !== undefined && RUNNING.includes(state) && BUSY_VERBS.includes(verb)) return { outcome: "busy", reply: busyReply(state, command) };
  if (state !== undefined && DONE.includes(state) && BUSY_VERBS.includes(verb) && workItem !== undefined) return { outcome: "refused", reply: doneReply(command, workItem) };
  if (state === AWAITING_TEST && BUSY_VERBS.includes(verb) && workItem !== undefined) {
    const { holder } = await environmentStatus(ctx.db, ctx.target.repository, TEST_ENVIRONMENT);
    return { outcome: "refused", reply: waitingForTestReply(command, workItem, holder?.issueNumber) };
  }
  if (state === "build" && (verb === "revise" || verb === "question") && workItem !== undefined) {
    return { outcome: "refused", reply: nothingAwaitsDuringBuildReply(command, workItem) };
  }
  switch (verb) {
    case "approve":
      return decideApprove(ctx, workItem);
    case "revise":
      return decideRevise(ctx, command, workItem);
    case "question":
      return decideQuestion(ctx, command, workItem, recorded);
    case "abort":
      return decideAbort(ctx, command, workItem, recorded);
    case "resume":
      return decideResume(ctx, command, workItem, recorded);
  }
}

/** `/abort` (design, "Command handler: /abort and --closed"): stops a running work item. */
async function decideAbort(ctx: CommandContext, command: Command, workItem: WorkItemRow | undefined, recorded: CommentRow): Promise<Decision> {
  // A `pr-open` work item that holds `test` can be aborted, which frees `test` (add-test-deploy).
  const stoppable = workItem !== undefined && (isRunning(workItem) || (workItem.state === PR_OPEN && (await holdsTest(ctx, workItem))));
  if (workItem === undefined || !stoppable) return { outcome: "refused", reply: nothingRunsReply(command, workItem) };
  if (workItem.executionArn === null) return { outcome: "refused", reply: localRunReply(command, workItem) };
  // A fixed cause naming the comment, never its text: the execution's history keeps it.
  const stopped = await stopWorkItem(ctx, workItem, { by: ctx.target.owner, cause: `Aborted by the owner's comment ${String(recorded.githubCommentId)}.` });
  return {
    outcome: "applied",
    reply: abortedReply(stopped.workItem, stopped.from, stopped.freed?.held === true),
    ...(stopped.stopTaskError === undefined ? {} : { stopTaskError: stopped.stopTaskError }),
  };
}

/**
 * `/resume` (design, "Command handler: /resume"): starts a new execution, `issue-<n>-resume-<comment
 * id>` with `{ issueNumber, resume: true }`, once the work item's execution has ended, its issue is
 * open or its pull request merged (add-acceptance-release), and its pull request is not open with
 * the work item `pr-open`. A `released` or `rejected` work item is done. A name taken already (a redelivery) counts as started. The new
 * execution's Adopt stores its ARN, so a start that never ran can be repeated; the comment's text is
 * the guidance the next role gets. The reply names where Adopt enters by Adopt's own decision.
 * Once the latest acceptance `/revise` is mapped, it also says that the text does not change the
 * specs (fix-revise-updates-spec, decision 14), except on the way to Release.
 */
async function decideResume(ctx: CommandContext, command: Command, workItem: WorkItemRow | undefined, recorded: CommentRow): Promise<Decision> {
  if (workItem === undefined) return { outcome: "refused", reply: resumeNoWorkItemReply(command) };
  if (DONE.includes(workItem.state)) return { outcome: "refused", reply: doneReply(command, workItem) };
  if (workItem.executionArn === null) return { outcome: "refused", reply: localRunReply(command, workItem) };
  if (workItem.state === "pr-open") {
    const pr = await ctx.forge.findPullRequest(workItem.branch);
    return { outcome: "refused", reply: resumePullRequestOpenReply(command, workItem, pr?.url) };
  }
  // A merged pull request is released, so its closed issue does not stop a resume (add-acceptance-release).
  if ((await ctx.forge.getIssue(workItem.issueNumber)).state === "closed" && (await ctx.forge.findMergedPullRequest(workItem.branch)) === undefined) {
    return { outcome: "refused", reply: resumeClosedIssueReply(command, workItem) };
  }
  if (ctx.executions === undefined) throw new Error("no Step Functions client configured");
  const { executions } = ctx;
  if ((await executions.describe(workItem.executionArn)).status === "RUNNING") return { outcome: "refused", reply: resumeRunningReply(command, workItem) };
  // Before the start: the new execution's Adopt changes what this reads.
  const { target, uncheckedDesign, source, revision, escalatedReview, escalatedQa } = await resumeTarget(ctx, workItem);
  if (command.text === "" && escalatedReview !== undefined) return { outcome: "refused", reply: resumeNeedsGuidanceReply(command) };
  if (command.text === "" && escalatedQa !== undefined) return { outcome: "refused", reply: resumeNeedsGuidanceReply(command, "qa") };
  if (source === "releasing" && ctx.changedAfterArchive !== undefined && (await ctx.forge.findMergedPullRequest(workItem.branch)) === undefined) {
    const changed = await ctx.changedAfterArchive(workItem);
    if (changed !== undefined) return { outcome: "refused", reply: resumeArchivedBranchReply(command, workItem, changed) };
  }
  const design = uncheckedDesign ? ((await pendingDesignFlaw(ctx.db, workItem.id)) === undefined ? "unchecked" : "flawed") : undefined;
  const guidance = command.text === "" ? "none" : target?.entry !== "release" && (await triageProgress(ctx.db, workItem.id))?.mapping !== undefined ? "after-mapping" : "given";
  try {
    await executions.start(resumeExecutionName(workItem.issueNumber, recorded.githubCommentId), JSON.stringify({ issueNumber: workItem.issueNumber, resume: true }));
  } catch (error) {
    if (!(error instanceof Error && error.name === "ExecutionAlreadyExists")) throw error;
  }
  if (revision !== undefined) return { outcome: "applied", reply: finishingRevisionReply(workItem, guidance, revision) };
  return { outcome: "applied", reply: resumingReply(workItem, guidance, design) };
}

async function decideApprove(ctx: CommandContext, workItem: WorkItemRow | undefined): Promise<Decision> {
  const refused = await notAwaiting(ctx, workItem);
  if (refused !== undefined) return refused;
  if (workItem === undefined) throw new Error("unreachable: no work item awaits");

  // The approval is closed with the owner's login as the target spells it.
  const result = await ctx.approve(workItem, ctx.target.owner, ctx.db);
  switch (result.kind) {
    case "resumed":
      // An acceptance is confirmed here: Release runs next (add-acceptance-release).
      if (result.approval === "acceptance") return { outcome: "applied", reply: releasingReply(workItem) };
      // A proposal's approval is confirmed by Approved, which the execution runs next; a design's
      // by the approver. Either way, that confirmation is the one reply.
      return { outcome: "applied", reply: undefined, ...(result.commentError === undefined ? {} : { commentError: result.commentError }) };
    case "nothing-awaits":
      return { outcome: "refused", reply: nothingAwaitsReply(workItem) };
    case "resume-failed":
      return { outcome: "refused", reply: resumeFailedReply(workItem, result.approval), error: result.error };
  }
}

/**
 * `/revise` (add-approval-feedback design, "Command handler: /revise"): refused without text,
 * after the stage's 5th applied revision, or when the cost so far plus the author's per-attempt
 * budget exceeds the target's for the auth mode (at acceptance that of the proposal
 * author's revision mode and the reviewer's together, since Triage runs both:
 * fix-revise-updates-spec, decisions 8 and 14); otherwise the reviser closes the approval as `revise`, moves the
 * work item back and resumes the execution.
 */
async function decideRevise(ctx: CommandContext, command: Command, workItem: WorkItemRow | undefined): Promise<Decision> {
  const refused = await notAwaiting(ctx, workItem);
  if (refused !== undefined) return refused;
  if (workItem === undefined) throw new Error("unreachable: no work item awaits");
  const stage = stageOf(workItem);

  if (command.text === "") return { outcome: "refused", reply: reviseNeedsTextReply(command) };
  const revisions = (await stageComments(ctx.db, workItem.id, stage)).filter((comment) => comment.verb === "revise");
  if (revisions.length >= MAX_REVISIONS) return { outcome: "refused", reply: revisionLimitReply(command, workItem, stage, MAX_REVISIONS) };
  const author = authorOf(ctx, stage);
  const overBudget = await budgetRefusal(ctx, command, workItem, author, stage === "acceptance" ? [specRevisionLimits().maxBudgetUsd, author.maxBudgetUsd] : [author.maxBudgetUsd]);
  if (overBudget !== undefined) return overBudget;

  const result = await ctx.revise(workItem, ctx.target.owner, ctx.db);
  switch (result.kind) {
    case "revised":
      return { outcome: "applied", reply: revisedReply(workItem, stage) };
    case "nothing-awaits":
      return { outcome: "refused", reply: nothingAwaitsReply(workItem) };
    case "resume-failed":
      return { outcome: "refused", reply: reviseFailedReply(workItem, stage), error: result.error };
  }
}

/**
 * `/question` (add-approval-feedback design, "Command handler: /question"): refused without text,
 * after the stage's 10th question, or over the budget; busy while another question's attempt is
 * open, unless that one is older than 30 minutes, which is then closed as abandoned. Otherwise its
 * attempt is opened here, under the lock, and the session runs after the commit.
 */
async function decideQuestion(ctx: CommandContext, command: Command, workItem: WorkItemRow | undefined, recorded: CommentRow): Promise<Decision> {
  const refused = await notAwaiting(ctx, workItem);
  if (refused !== undefined) return refused;
  if (workItem === undefined) throw new Error("unreachable: no work item awaits");
  const stage = stageOf(workItem);

  if (command.text === "") return { outcome: "refused", reply: questionNeedsTextReply(command) };
  const open = await openQuestionAttempt(ctx.db, workItem.id);
  if (open !== undefined) {
    if (Date.now() - open.startedAt.getTime() < QUESTION_STALE_MS) return { outcome: "busy", reply: questionBusyReply(command) };
    await closeAttempt(ctx.db, open.id, { outcome: "failed", failureReason: "abandoned" });
  }
  const asked = (await stageQuestions(ctx.db, workItem.id, stage)).filter(({ attempt }) => attempt?.outcome !== "failed");
  if (asked.length >= MAX_QUESTIONS) return { outcome: "refused", reply: questionLimitReply(command, workItem, stage, MAX_QUESTIONS) };
  const author = authorOf(ctx, stage);
  const overBudget = await budgetRefusal(ctx, command, workItem, author, [questionLimits().maxBudgetUsd]);
  if (overBudget !== undefined) return overBudget;

  const approval = await findOpenApproval(ctx.db, workItem.id);
  const attempt = await openAttempt(ctx.db, { workItemId: workItem.id, state: `${stage}-question`, role: author.name, commentIds: [recorded.id] });
  return { outcome: "applied", reply: undefined, question: { command, workItem, stage, author, attempt, approvalId: approval?.id } };
}

/** The reply for a `/approve`, `/revise` or `/question` when nothing awaits approval; undefined when something does. */
async function notAwaiting(ctx: CommandContext, workItem: WorkItemRow | undefined): Promise<Decision | undefined> {
  if (workItem === undefined) return { outcome: "refused", reply: nothingAwaitsReply(undefined) };
  if (workItem.state === "pr-open") {
    const pr = await ctx.forge.findPullRequest(workItem.branch);
    return { outcome: "refused", reply: pullRequestOpenReply(workItem, pr?.url) };
  }
  if (!AWAITING.includes(workItem.state)) return { outcome: "refused", reply: nothingAwaitsReply(workItem) };
  return undefined;
}

/**
 * The refusal when the work item's cost so far plus the budgets of the command's sessions exceeds the
 * target's budget for the auth mode `author`'s session would run in. The cost counts every attempt, whatever its
 * mode (add-cloud-subscription-auth design, D5).
 */
async function budgetRefusal(ctx: CommandContext, command: Command, workItem: WorkItemRow, author: Role, sessionsUsd: readonly number[]): Promise<Decision | undefined> {
  const authMode = effectiveAuthMode(author, ctx.env ?? process.env);
  const budgetUsd = ctx.target.budgetUsd[authMode];
  const cost = await workItemCost(ctx.db, workItem.id);
  if (cost + sessionsUsd.reduce((sum, usd) => sum + usd, 0) <= budgetUsd) return undefined;
  return { outcome: "refused", reply: overBudgetReply(command, cost, sessionsUsd, budgetUsd, authMode) };
}

function stageOf(workItem: WorkItemRow): Stage {
  if (workItem.state === "awaiting-acceptance") return "acceptance";
  return workItem.state === "awaiting-design-approval" ? "design" : "proposal";
}

/** Whose session revises or answers at a stage: at acceptance the reviewer (add-acceptance-release, decision 3), before whom Triage runs the proposal author. */
function authorOf(ctx: CommandContext, stage: Stage): Role {
  if (stage === "acceptance") {
    if (ctx.question.reviewer === undefined) throw new Error("no reviewer configured for the acceptance stage");
    return ctx.question.reviewer;
  }
  return stage === "design" ? ctx.question.architect : ctx.question.proposalAuthor;
}
