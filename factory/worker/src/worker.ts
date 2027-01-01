/**
 * The worker: `factory-worker <state> --issue <n>` runs one state's handler for the issue's
 * work item and reports the outcome by exit code (`WORKER_EXIT`), which the state machine
 * routes on. Every dependency is passed in; `main.ts` wires in the real ones.
 *
 * - The ledger is waited for first (up to 180 s, while a paused Aurora resumes), then migrations
 *   run, as in the CLI (`migrate()` takes an advisory lock).
 * - `intake` needs no clone. `proposal` clones the repository afresh into the task's home
 *   and adds the work item's worktree there, unless the work item is past Proposal, in which
 *   case nothing is cloned and no role runs.
 * - The cloud states (add-cloud-proposal-run): `intake --execution` ends with exit 4 for an
 *   issue whose work item belongs to another execution. `await-approval` stores the task token
 *   and posts the summary; any error in it fails the paused task with SendTaskFailure, since
 *   Step Functions does not watch that task. `approved` records the approval and routes on the
 *   complexity, and `escalate` marks the work item after an infrastructure failure.
 * - `command --issue <n> --comment <id>` (add-owner-commands): one owner command, which the
 *   webhook starts with the comment's id only. The handler reads the comment, checks its author and
 *   issue (exit 2 if either is wrong), decides it by the work item's state and replies once; an
 *   `/approve` resumes the execution with the approval's token. It exits 0 whatever the command's
 *   outcome, and 1 when resuming failed (the reply says so) or anything else failed, after posting
 *   a fixed reply, so the owner is never left without an answer.
 * - The states after Proposal (add-build-loop): `design`, `plan` (a waitForTaskToken task that
 *   resumes the execution with the change id and the unfinished task ids), `step --task <id>`,
 *   which prepares the task's next build in the artifact store, and `open-pr`. Each clones afresh.
 *   `design` ends with exit 25 when the design's commit has to be checked in the build container
 *   first (add-interim-contracts), and then runs again.
 * - Review (add-reviewer): `review`, a waitForTaskToken task like Plan, runs the reviewer on the
 *   change as built and resumes the execution with `{ exitCode, tasks }`: 0 to open the pull
 *   request, 14 with the reopened tasks for a fix round, 13 back to Design, 3 escalated. Adopt
 *   reopens an escalated review's tasks from a fresh clone when it resumes one as a fix round.
 * - Resuming (add-work-item-resume): `command` applies `/abort` and `/resume` with the Step
 *   Functions and ECS clients, and `command --closed` stops a running work item whose issue was
 *   closed (exit 0 either way; a failed StopTask is logged). `intake --resume --execution <arn>` is
 *   Adopt, a waitForTaskToken task that resumes the execution with `{ exitCode, entry, changeId,
 *   tasks }`: exit 0 and the entry state, or exit 4 with nothing to resume. A work item stopped in
 *   the build enters `design` when no task was done and its design was never checked
 *   (add-interim-contracts).
 * - The test deploy (add-test-deploy): `acquire-test`, a waitForTaskToken task answered through
 *   the lock of the target's `test` environment; `prepare-test`, which force-pushes the reviewed
 *   change merged into the default branch to `test`; and `check-test`, which reads the synth and
 *   deploy outcomes and runs the smoke check: exit 0 deployed, 22 deploy again after a wait, 3
 *   escalated. `escalate` frees `test` too.
 * - Release (add-acceptance-release): `archive` archives the accepted change on its branch, and
 *   `merge` merges its pull request once the target's named checks pass: exit 0 merged, 24 merge
 *   again after a wait, 3 escalated; `prepare-prod` writes the production deploy's input from the
 *   default branch's head, and `check-prod` runs the smoke check against `prod`: exit 0 released,
 *   3 escalated. `command --pull-request <n>` handles a closed pull request.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ForgeError, type Forge } from "@ceh/factory-forge";
import { findWorkItemByIssue, migrate, waitForLedger, type WorkItemRow } from "@ceh/factory-ledger";
import {
  acquireTestState,
  adopt,
  checkTest,
  freeTest,
  approve,
  approved,
  awaitAcceptance,
  awaitApproval,
  triage,
  changeFileReader,
  cloudReviser,
  CommandFailed,
  commandFailedReply,
  changedAfterArchive,
  handleCommand,
  handleIssueClosed,
  handlePullRequestClosed,
  archive,
  merge,
  ownerPushedAfterAcceptance,
  prepareProd,
  checkProd,
  InvalidCommand,
  design,
  ensureWorktree,
  escalateWorkItem,
  intake,
  NotApplicable,
  openPr,
  plan,
  prepareTest,
  recordQaHandover,
  proposal,
  review,
  checkQa,
  qaReopener,
  reviewReopener,
  step,
  WORKER_EXIT,
  type CheckQaOutcome,
  type CheckTestOutcome,
  type EcsTasks,
  type Executions,
  type Fetch,
  type GitIdentity,
  type ReviewOutcome,
  type StepContext,
  type StepResult,
  type TaskTokens,
  type Transition,
} from "@ceh/factory-orchestrator";
import type { Role, RunRole } from "@ceh/factory-roles";
import type { Target } from "@ceh/factory-target";
import type pg from "pg";
import { ENV, parseWorkerArgs, USAGE, type WorkerArgs, type WorkerState } from "./config.ts";
import type { FileStore } from "./store.ts";

export { WORKER_EXIT } from "@ceh/factory-orchestrator";

/** What AwaitApproval reports with SendTaskFailure: fixed text, never an error's message. */
export const AWAIT_APPROVAL_FAILURE = { error: "factory.AwaitApprovalFailed", cause: "The await-approval worker task failed; see its log." } as const;
/** What Plan reports with SendTaskFailure: fixed text, never an error's message. */
export const PLAN_FAILURE = { error: "factory.PlanFailed", cause: "The plan worker task failed; see its log." } as const;
/** What Adopt reports with SendTaskFailure: fixed text, never an error's message. */
export const ADOPT_FAILURE = { error: "factory.AdoptFailed", cause: "The intake --resume worker task failed; see its log." } as const;
/** What Review reports with SendTaskFailure: fixed text, never an error's message. */
export const REVIEW_FAILURE = { error: "factory.ReviewFailed", cause: "The review worker task failed; see its log." } as const;
/** What CheckQA reports with SendTaskFailure: fixed text, never an error's message (add-qa-explorer). */
export const CHECK_QA_FAILURE = { error: "factory.CheckQaFailed", cause: "The check-qa worker task failed; see its log." } as const;
/** What AwaitAcceptance reports with SendTaskFailure: fixed text, never an error's message (add-acceptance-release). */
export const AWAIT_ACCEPTANCE_FAILURE = { error: "factory.AwaitAcceptanceFailed", cause: "The await-acceptance worker task failed; see its log." } as const;
/** What Triage reports with SendTaskFailure: fixed text, never an error's message (add-acceptance-release). */
export const TRIAGE_FAILURE = { error: "factory.TriageFailed", cause: "The triage worker task failed; see its log." } as const;
/** What AcquireTest reports with SendTaskFailure: fixed text, never an error's message. */
export const ACQUIRE_TEST_FAILURE = { error: "factory.AcquireTestFailed", cause: "The acquire-test worker task failed; see its log." } as const;

/** The states the state machine runs as waitForTaskToken tasks, and what they report on failure. */
const TOKEN_STATES: Partial<Record<WorkerState, { error: string; cause: string }>> = {
  "await-approval": AWAIT_APPROVAL_FAILURE,
  plan: PLAN_FAILURE,
  review: REVIEW_FAILURE,
  "acquire-test": ACQUIRE_TEST_FAILURE,
  "check-qa": CHECK_QA_FAILURE,
  "await-acceptance": AWAIT_ACCEPTANCE_FAILURE,
  triage: TRIAGE_FAILURE,
};

export type WorkerIdentity = GitIdentity;

/** The roles the states after Proposal run or name. */
export interface WorkerRoles {
  architect: Role;
  designReviewer: Role;
  planner: Role;
  testAuthor: Role;
  implementer: Role;
  classifier: Role;
  reviewer: Role;
  /** Named, not run: CheckQA's escalation names its limits (add-qa-explorer). */
  qaExplorer: Role;
}

export interface WorkerDeps {
  /** The repository this worker serves, from FACTORY_TARGET (ADR 0014). */
  target: Target;
  /** A pool, since migrations take a client of their own. */
  db: pg.Pool;
  forge: Forge;
  runRole: RunRole;
  /** The proposal-author role, from the image. */
  role: Role;
  /** The roles after Proposal, from the image. */
  roles: WorkerRoles;
  /** The artifact store the worker and the build task share; CheckQA moves screenshots through it as files. */
  store: FileStore;
  /** CheckQA: the distribution that serves the published screenshots, from FACTORY_QA_EVIDENCE_URL (add-qa-explorer). */
  qaEvidenceUrl?: string;
  /** What the build container clones, with no token. */
  cloneUrl: string;
  /** The task's temp home: the clone and the worktrees live here. */
  home: string;
  /** The author and committer of the factory's commits: the App's bot user. */
  committer?: WorkerIdentity;
  /** Step Functions, for the states that resume or fail a paused task. */
  taskTokens?: TaskTokens;
  /** The task token of AwaitApproval or Plan, from FACTORY_TASK_TOKEN. */
  taskToken?: string;
  /** The state machine's executions, for `/abort`, `/resume` and a closed issue. */
  executions?: Executions;
  /** ECS, for stopping the task a stopped execution leaves running. */
  ecsTasks?: EcsTasks;
  /** CheckTest's smoke check; default the global fetch, the clock and a timer. */
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Input the worker refuses with exit 2. */
class InvalidInput extends Error {}

export async function runWorker(argv: string[], deps: WorkerDeps): Promise<number> {
  const args = parseWorkerArgs(argv);
  if (!args.ok) {
    deps.err(`factory-worker: ${args.message}\n\n${USAGE}`);
    return WORKER_EXIT.invalid;
  }
  const failure = args.state === "intake" && args.resume === true ? ADOPT_FAILURE : TOKEN_STATES[args.state];
  const taskToken = failure === undefined ? undefined : deps.taskToken;
  if (failure !== undefined && (taskToken === undefined || taskToken === "")) {
    deps.err(`factory-worker: ${args.state} needs the task token in ${ENV.taskToken}\n`);
    return WORKER_EXIT.invalid;
  }

  // Set once the paused task has been resumed, so a later failure does not also fail it.
  const token: TaskToken | undefined = taskToken === undefined ? undefined : { value: taskToken, resumed: false };
  let code: number;
  try {
    // A paused Aurora resumes on the first connection; inside the try, so a ledger that never
    // answers still fails a paused task below.
    await waitForLedger(deps.db);
    await migrate(deps.db);
    code = await runState(args, deps, token);
  } catch (error) {
    if (error instanceof InvalidInput || error instanceof NotApplicable || error instanceof InvalidCommand) {
      deps.err(`factory-worker: ${error.message}\n`);
      code = WORKER_EXIT.invalid;
    } else {
      deps.err(`factory-worker: ${args.state} for issue #${String(args.issueNumber)} failed: ${error instanceof Error ? error.message : String(error)}\n`);
      code = WORKER_EXIT.error;
    }
  }
  // Nothing else ends a paused task: Step Functions does not watch it.
  if (token !== undefined && failure !== undefined && !token.resumed && code !== WORKER_EXIT.ok) await failTask(token.value, failure, deps);
  return code;
}

interface TaskToken {
  value: string;
  resumed: boolean;
}

async function failTask(taskToken: string, failure: { error: string; cause: string }, deps: WorkerDeps): Promise<void> {
  try {
    await requireTaskTokens(deps).fail(taskToken, failure.error, failure.cause);
  } catch (error) {
    deps.err(`factory-worker: SendTaskFailure failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

function requireTaskTokens(deps: WorkerDeps): TaskTokens {
  if (deps.taskTokens === undefined) throw new Error("no Step Functions client configured");
  return deps.taskTokens;
}

async function runState(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  const { state, issueNumber } = args;
  const { db, forge, target } = deps;
  const issue = `issue #${String(issueNumber)}`;
  switch (state) {
    case "intake":
      if (args.resume === true) return runAdopt(args, deps, token);
      return report(state, issueNumber, await runHandler(args, deps), deps);
    case "proposal":
      return report(state, issueNumber, await runHandler(args, deps), deps);
    case "await-approval": {
      const workItem = await requireWorkItem(deps, issueNumber);
      const kind = args.kind ?? "proposal";
      await awaitApproval({ db, forge, target, readProposal: (item) => readProposal(item, deps) }, workItem, token?.value ?? "", kind);
      deps.out(`factory-worker: await-approval for ${issue}: work item ${workItem.changeId} awaits the owner's ${kind} approval\n`);
      return WORKER_EXIT.ok;
    }
    case "command":
      return runCommand(args, deps);
    case "approved": {
      const transition = await approved({ db, forge, target, readChangeFile: (item, path) => readChangeFile(item, path, deps) }, await requireWorkItem(deps, issueNumber));
      const code = report(state, issueNumber, transition, deps);
      return transition.kind === "advance" && transition.route === "plan" ? WORKER_EXIT.skipDesign : code;
    }
    case "design": {
      const workItem = await requireWorkItem(deps, issueNumber);
      const repo = await freshClone(deps);
      const transition = await design({ db, forge, target, runRole: deps.runRole, ...deps.roles, store: deps.store, cloneUrl: deps.cloneUrl, repo, home: deps.home, ...committer(deps), ...tokensOf(deps) }, workItem);
      const code = report(state, issueNumber, transition, deps);
      if (transition.kind === "advance" && transition.route === "check-design") return WORKER_EXIT.checkDesign;
      return transition.kind === "advance" && transition.route === "owner-review" ? WORKER_EXIT.ownerDesignReview : code;
    }
    case "plan":
      return runPlan(args, deps, token);
    case "review":
      return runReview(args, deps, token);
    case "triage":
      return runTriage(args, deps, token);
    case "step": {
      if (args.taskId === undefined) throw new InvalidInput("step needs --task");
      const workItem = await requireWorkItem(deps, issueNumber);
      const repo = await freshClone(deps);
      const result = await step({ ...stepContext(deps), repo }, workItem, args.taskId);
      return reportStep(issueNumber, args.taskId, result, deps);
    }
    case "open-pr":
      return report(state, issueNumber, await openPr({ db, forge, target, store: deps.store }, await requireWorkItem(deps, issueNumber)), deps);
    case "acquire-test":
      return runAcquireTest(args, deps, token);
    case "prepare-test": {
      const workItem = await requireWorkItem(deps, issueNumber);
      const repo = await freshClone(deps);
      const transition = await prepareTest(
        { db, forge, target, store: deps.store, taskTokens: requireTaskTokens(deps), repo, home: deps.home, cloneUrl: deps.cloneUrl, ...committer(deps) },
        workItem,
      );
      return report(state, issueNumber, transition, deps);
    }
    case "archive": {
      // add-acceptance-release, decision 11: the accepted change archived on its branch.
      const workItem = await requireWorkItem(deps, issueNumber);
      const repo = await freshClone(deps);
      const transition = await archive({ db, forge, target, store: deps.store, taskTokens: requireTaskTokens(deps), repo, home: deps.home, ...committer(deps) }, workItem);
      return report(state, issueNumber, transition, deps);
    }
    case "merge": {
      // add-acceptance-release, decision 12: merged once the target's checks pass; exit 24 waits.
      const workItem = await requireWorkItem(deps, issueNumber);
      const outcome = await merge({ db, forge, target, store: deps.store, taskTokens: requireTaskTokens(deps), repo: await freshClone(deps), now: deps.now ?? Date.now }, workItem);
      if (outcome.kind === "merged") {
        deps.out(`factory-worker: merge for ${issue}: work item ${workItem.changeId} is merged (${outcome.commit.slice(0, 7)})\n`);
        return WORKER_EXIT.ok;
      }
      if (outcome.kind === "wait") {
        deps.out(`factory-worker: merge for ${issue}: waiting for ${outcome.waitingFor.join(", ")}\n`);
        return WORKER_EXIT.mergeAfterWait;
      }
      deps.out(`factory-worker: merge for ${issue}: escalated (${outcome.reason})\n`);
      return WORKER_EXIT.escalated;
    }
    case "prepare-prod": {
      // add-acceptance-release, decision 13: the default branch's head, which contains the merge.
      const workItem = await requireWorkItem(deps, issueNumber);
      const transition = await prepareProd(
        { db, forge, target, store: deps.store, taskTokens: requireTaskTokens(deps), repo: await freshClone(deps), cloneUrl: deps.cloneUrl },
        workItem,
      );
      return report(state, issueNumber, transition, deps);
    }
    case "check-prod": {
      const workItem = await requireWorkItem(deps, issueNumber);
      const outcome = await checkProd(
        {
          db,
          forge,
          target,
          store: deps.store,
          taskTokens: requireTaskTokens(deps),
          fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
          now: deps.now ?? Date.now,
          sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        },
        workItem,
      );
      if (outcome.kind === "released") {
        deps.out(`factory-worker: check-prod for ${issue}: work item ${workItem.changeId} is released (${outcome.commit.slice(0, 7)})\n`);
        return WORKER_EXIT.ok;
      }
      deps.out(`factory-worker: check-prod for ${issue}: escalated (${outcome.reason})\n`);
      return WORKER_EXIT.escalated;
    }
    case "check-qa":
      return runCheckQa(args, deps, token);
    case "await-acceptance": {
      if (token === undefined) throw new InvalidInput(`await-acceptance needs the task token in ${ENV.taskToken}`);
      const workItem = await requireWorkItem(deps, issueNumber);
      await awaitAcceptance({ db, forge, target }, workItem, token.value);
      deps.out(`factory-worker: await-acceptance for ${issue}: work item ${workItem.changeId} awaits the owner's acceptance\n`);
      return WORKER_EXIT.ok;
    }
    case "check-test": {
      const workItem = await requireWorkItem(deps, issueNumber);
      const outcome = await checkTest(
        {
          db,
          forge,
          target,
          store: deps.store,
          // QA's first input is read from the change's files at the reviewed head.
          repo: await freshClone(deps),
          taskTokens: requireTaskTokens(deps),
          runRole: deps.runRole,
          classifier: deps.roles.classifier,
          home: deps.home,
          fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
          now: deps.now ?? Date.now,
          sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        },
        workItem,
      );
      return checkTestExit(issueNumber, outcome, deps);
    }
    case "escalate": {
      if (args.reason === undefined) throw new InvalidInput("escalate needs --reason");
      const workItem = await escalateWorkItem({ db, forge, target }, issueNumber, args.reason);
      // A crashed task of a work item that holds or waits for test frees it (add-test-deploy).
      if (workItem !== undefined) {
        const freed = await freeTest({ db, target, taskTokens: requireTaskTokens(deps) }, workItem);
        if (freed.held) deps.out(`factory-worker: escalate for ${issue}: test is freed${freed.next === undefined ? "" : ` and handed to #${String(freed.next.issueNumber)}`}\n`);
        if (freed.handoverError !== undefined) deps.err(`factory-worker: escalate for ${issue}: handing test over failed, and the next free or acquire hands it over: ${messageOf(freed.handoverError)}\n`);
      }
      deps.out(`factory-worker: escalate for ${issue}: ${workItem === undefined ? "no work item" : `work item ${workItem.changeId} is ${workItem.state}`} (${args.reason})\n`);
      return WORKER_EXIT.ok;
    }
  }
}

/**
 * Adopt, as a waitForTaskToken task: the execution resumes with `{ exitCode, entry, changeId,
 * tasks }`, exit 0 with the entry state, or exit 4 (and nulls) with nothing to resume. Any error is
 * reported with SendTaskFailure by runWorker.
 */
async function runAdopt(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  if (token === undefined) throw new InvalidInput(`intake --resume needs the task token in ${ENV.taskToken}`);
  if (args.executionArn === undefined) throw new InvalidInput("intake --resume needs --execution");
  const issue = `issue #${String(args.issueNumber)}`;
  // A fix round after a review escalation reopens tasks in a fresh clone; nothing is cloned otherwise.
  const reopenReview: NonNullable<Parameters<typeof adopt>[0]["reopenReview"]> = async (ctx, item, reviewAttempt) =>
    reviewReopener({ repo: await freshClone(deps), home: deps.home, ...committer(deps) })(ctx, item, reviewAttempt);
  const reopenQa: NonNullable<Parameters<typeof adopt>[0]["reopenQa"]> = async (ctx, item, qaAttempt) =>
    qaReopener({ repo: await freshClone(deps), home: deps.home, ...committer(deps) })(ctx, item, qaAttempt);
  // add-acceptance-release: a work item stopped in Release is reviewed again if the owner pushed after acceptance.
  const pushedAfterAcceptance: NonNullable<Parameters<typeof adopt>[0]["pushedAfterAcceptance"]> = async (ctx, item) =>
    ownerPushedAfterAcceptance({ ...ctx, store: deps.store, repo: await freshClone(deps) }, item);
  const adoption = await adopt(
    { db: deps.db, forge: deps.forge, target: deps.target, reopenReview, reopenQa, pushedAfterAcceptance },
    { issueNumber: args.issueNumber, executionArn: args.executionArn },
  );
  const output =
    adoption.kind === "entered"
      ? { exitCode: WORKER_EXIT.ok, entry: adoption.entry, changeId: adoption.workItem.changeId, tasks: adoption.tasks }
      : { exitCode: WORKER_EXIT.ended, entry: null, changeId: null, tasks: [] };
  await requireTaskTokens(deps).succeed(token.value, JSON.stringify(output));
  token.resumed = true;
  if (adoption.kind === "entered") {
    deps.out(`factory-worker: intake --resume for ${issue}: work item ${adoption.workItem.changeId} enters ${adoption.entry} (${adoption.workItem.state})\n`);
    return WORKER_EXIT.ok;
  }
  deps.out(`factory-worker: intake --resume for ${issue}: nothing to resume: ${adoption.reason}\n`);
  return WORKER_EXIT.ended;
}

/** The issue was closed: a running work item is stopped, with one comment. Exits 0 either way. */
async function runClosed(args: WorkerArgs, deps: WorkerDeps): Promise<number> {
  const { db, forge, target, executions, ecsTasks } = deps;
  const subject = `command for issue #${String(args.issueNumber)}, closed`;
  const tokens = deps.taskTokens === undefined ? {} : { taskTokens: deps.taskTokens };
  const outcome = await handleIssueClosed({ db, forge, target, ...tokens, ...aws({ executions, ecsTasks }) }, args.issueNumber);
  if (outcome.stopTaskError !== undefined) deps.err(`factory-worker: ${subject}: StopTask failed, and the abort went on: ${messageOf(outcome.stopTaskError)}\n`);
  if (outcome.handoverError !== undefined) deps.err(`factory-worker: ${subject}: handing test over failed, and the next free or acquire hands it over: ${messageOf(outcome.handoverError)}\n`);
  const workItem = outcome.workItem === undefined ? "no work item" : `work item ${outcome.workItem.changeId}`;
  const done = outcome.outcome === "aborted" ? `${workItem} aborted` : outcome.outcome === "freed" ? `${workItem} freed test` : `nothing runs (${workItem})`;
  deps.out(`factory-worker: ${subject}: ${done}\n`);
  return WORKER_EXIT.ok;
}

/** A closed pull request (`command --pull-request <n>`; add-acceptance-release, decision 15). */
async function runPullRequestClosed(number: number, deps: WorkerDeps): Promise<number> {
  const { db, forge, target, executions, ecsTasks } = deps;
  const subject = `command for pull request #${String(number)}, closed`;
  const tokens = deps.taskTokens === undefined ? {} : { taskTokens: deps.taskTokens };
  const outcome = await handlePullRequestClosed({ db, forge, target, ...tokens, ...aws({ executions, ecsTasks }) }, number);
  if (outcome.outcome !== "ignored" && outcome.stopTaskError !== undefined) deps.err(`factory-worker: ${subject}: StopTask failed, and it went on: ${messageOf(outcome.stopTaskError)}\n`);
  if (outcome.outcome === "rejected" && outcome.handoverError !== undefined) deps.err(`factory-worker: ${subject}: handing test over failed, and the next free or acquire hands it over: ${messageOf(outcome.handoverError)}\n`);
  const done = outcome.outcome === "ignored" ? `ignored: ${outcome.reason}` : `work item ${outcome.workItem.changeId} ${outcome.outcome}`;
  deps.out(`factory-worker: ${subject}: ${done}\n`);
  return WORKER_EXIT.ok;
}

/** The AWS clients the handler takes, without the ones that are not configured. */
function aws(clients: { executions: Executions | undefined; ecsTasks: EcsTasks | undefined }): { executions?: Executions; ecsTasks?: EcsTasks } {
  return { ...(clients.executions === undefined ? {} : { executions: clients.executions }), ...(clients.ecsTasks === undefined ? {} : { ecsTasks: clients.ecsTasks }) };
}

/** One owner command; see the module comment for its exit codes. */
async function runCommand(args: WorkerArgs, deps: WorkerDeps): Promise<number> {
  const { issueNumber, commentId } = args;
  if (args.pullRequest !== undefined) return runPullRequestClosed(args.pullRequest, deps);
  if (args.closed === true) return runClosed(args, deps);
  if (commentId === undefined) throw new InvalidInput("command needs --comment");
  const { db, forge, target } = deps;
  const subject = `command for issue #${String(issueNumber)}, comment ${String(commentId)}`;
  let outcome;
  try {
    const ctx = { db, forge, target, ...aws({ executions: deps.executions, ecsTasks: deps.ecsTasks }) };
    outcome = await handleCommand(
      {
        ...ctx,
        approve: (workItem, by, tx) => approve({ db: tx, forge, target, taskTokens: requireTaskTokens(deps) }, workItem, by),
        revise: (workItem, by, tx) => cloudReviser({ ...ctx, taskTokens: requireTaskTokens(deps) })(workItem, by, tx),
        question: { runRole: deps.runRole, proposalAuthor: deps.role, architect: deps.roles.architect, reviewer: deps.roles.reviewer, store: deps.store, home: deps.home },
        ...(deps.taskTokens === undefined ? {} : { taskTokens: deps.taskTokens }),
        changedAfterArchive: async (workItem) => changedAfterArchive({ ...ctx, store: deps.store, repo: await freshClone(deps) }, workItem),
      },
      issueNumber,
      commentId,
    );
  } catch (error) {
    if (error instanceof InvalidCommand) throw error;
    // Fixed text only: no error's message reaches GitHub.
    const written = error instanceof CommandFailed ? error.command.written : undefined;
    await forge.comment(issueNumber, commandFailedReply(written)).catch((commentError: unknown) => {
      deps.err(`factory-worker: ${subject}: replying to the failure failed: ${messageOf(commentError)}\n`);
    });
    throw error;
  }
  const command = `/${outcome.command.written}`;
  const workItem = outcome.workItem === undefined ? "no work item" : `work item ${outcome.workItem.changeId} in ${outcome.workItem.state}`;
  if (outcome.commentError !== undefined) deps.err(`factory-worker: ${subject}: the confirmation comment failed: ${messageOf(outcome.commentError)}\n`);
  if (outcome.stopTaskError !== undefined) deps.err(`factory-worker: ${subject}: StopTask failed, and the abort went on: ${messageOf(outcome.stopTaskError)}\n`);
  if (outcome.error !== undefined) {
    deps.err(`factory-worker: ${subject}: ${command} did not go through for ${workItem}: ${messageOf(outcome.error)}\n`);
    return WORKER_EXIT.error;
  }
  deps.out(`factory-worker: ${subject}: ${command} ${outcome.outcome} (${workItem})\n`);
  return WORKER_EXIT.ok;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function committer(deps: WorkerDeps): { committer?: WorkerIdentity } {
  return deps.committer === undefined ? {} : { committer: deps.committer };
}

function stepContext(deps: WorkerDeps): Omit<StepContext, "repo"> {
  const { testAuthor, implementer, classifier } = deps.roles;
  return { db: deps.db, forge: deps.forge, target: deps.target, runRole: deps.runRole, testAuthor, implementer, classifier, store: deps.store, cloneUrl: deps.cloneUrl, home: deps.home, ...committer(deps), ...tokensOf(deps) };
}

/**
 * The Step Functions client, for the handlers that can escalate a work item holding `test`: a QA
 * fix round's Design, Plan, Build and Review (add-qa-explorer, decision 6). Every escalation frees it.
 */
function tokensOf(deps: WorkerDeps): { taskTokens?: TaskTokens } {
  return deps.taskTokens === undefined ? {} : { taskTokens: deps.taskTokens };
}

/**
 * Plan, as a waitForTaskToken task: on an accepted plan (or a repeated Plan), the execution
 * resumes with `{ exitCode: 0, changeId, tasks }`; on an escalation with exit code 3 and no
 * tasks. Any error is reported with SendTaskFailure by runWorker.
 */
async function runPlan(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  if (token === undefined) throw new InvalidInput(`plan needs the task token in ${ENV.taskToken}`);
  const workItem = await requireWorkItem(deps, args.issueNumber);
  const repo = await freshClone(deps);
  const { planner, testAuthor, implementer } = deps.roles;
  const transition = await plan(
    { db: deps.db, forge: deps.forge, target: deps.target, runRole: deps.runRole, planner, planPaths: { implementer: implementer.writable, testAuthor: testAuthor.writable }, repo, home: deps.home, ...committer(deps), ...tokensOf(deps) },
    workItem,
  );
  const code = report("plan", args.issueNumber, transition, deps);
  if (transition.kind !== "advance" && transition.kind !== "escalate") return code;
  const exitCode = transition.kind === "advance" ? WORKER_EXIT.ok : WORKER_EXIT.escalated;
  const tasks = transition.kind === "advance" ? (transition.tasks ?? []) : [];
  await requireTaskTokens(deps).succeed(token.value, JSON.stringify({ exitCode, changeId: workItem.changeId, tasks }));
  token.resumed = true;
  return code;
}

/**
 * Review, as a waitForTaskToken task: the execution resumes with `{ exitCode, tasks }`, the
 * reopened tasks for a fix round (14) and none otherwise. Any error is reported with
 * SendTaskFailure by runWorker.
 */
async function runReview(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  if (token === undefined) throw new InvalidInput(`review needs the task token in ${ENV.taskToken}`);
  const workItem = await requireWorkItem(deps, args.issueNumber);
  const repo = await freshClone(deps);
  const { reviewer, classifier } = deps.roles;
  const outcome = await review(
    { db: deps.db, forge: deps.forge, target: deps.target, runRole: deps.runRole, reviewer, classifier, store: deps.store, repo, home: deps.home, ...committer(deps), ...tokensOf(deps) },
    workItem,
  );
  const exitCode = reviewExit(outcome);
  await requireTaskTokens(deps).succeed(token.value, JSON.stringify({ exitCode, tasks: outcome.kind === "fix-round" ? outcome.tasks : [] }));
  token.resumed = true;
  const subject = `review for issue #${String(args.issueNumber)}`;
  if (outcome.kind === "escalate") deps.err(`factory-worker: ${subject}: work item ${outcome.workItem.changeId} escalated: ${outcome.reason}\n`);
  else deps.out(`factory-worker: ${subject}: ${outcome.kind}${outcome.kind === "fix-round" ? ` (tasks ${outcome.tasks.join(", ")})` : ""}; work item ${outcome.workItem.changeId} is ${outcome.workItem.state}\n`);
  return exitCode;
}

/** Triage, as a waitForTaskToken task like Review: revises the specs, maps the owner's comment and answers `{ exitCode, tasks }` (add-acceptance-release, decision 10). */
async function runTriage(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  if (token === undefined) throw new InvalidInput(`triage needs the task token in ${ENV.taskToken}`);
  const workItem = await requireWorkItem(deps, args.issueNumber);
  const repo = await freshClone(deps);
  const outcome = await triage(
    { db: deps.db, forge: deps.forge, target: deps.target, runRole: deps.runRole, proposalAuthor: deps.role, reviewer: deps.roles.reviewer, store: deps.store, repo, home: deps.home, ...committer(deps), ...tokensOf(deps) },
    workItem,
  );
  const exitCode = outcome.kind === "fix-round" ? WORKER_EXIT.fixRound : WORKER_EXIT.escalated;
  await requireTaskTokens(deps).succeed(token.value, JSON.stringify({ exitCode, tasks: outcome.kind === "fix-round" ? outcome.tasks : [] }));
  token.resumed = true;
  const subject = `triage for issue #${String(args.issueNumber)}`;
  if (outcome.kind === "escalate") deps.err(`factory-worker: ${subject}: work item ${outcome.workItem.changeId} escalated: ${outcome.reason}\n`);
  else deps.out(`factory-worker: ${subject}: fix-round (tasks ${outcome.tasks.join(", ")}); work item ${outcome.workItem.changeId} is ${outcome.workItem.state}\n`);
  return exitCode;
}

/**
 * AcquireTest, as a waitForTaskToken task: a free `test` answers the token at once, through the
 * lock; a work item that waits exits 0 with its token unanswered, so its execution stays paused
 * until a handover answers it. Any error is reported with SendTaskFailure by runWorker.
 */
async function runAcquireTest(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  if (token === undefined) throw new InvalidInput(`acquire-test needs the task token in ${ENV.taskToken}`);
  const workItem = await requireWorkItem(deps, args.issueNumber);
  const outcome = await acquireTestState({ db: deps.db, forge: deps.forge, target: deps.target, taskTokens: requireTaskTokens(deps) }, workItem, token.value);
  const subject = `acquire-test for issue #${String(args.issueNumber)}`;
  if (outcome.handoverError !== undefined) deps.err(`factory-worker: ${subject}: handing test over failed, and the next free or acquire hands it over: ${messageOf(outcome.handoverError)}\n`);
  if (outcome.kind === "held") {
    token.resumed = true;
    deps.out(`factory-worker: ${subject}: work item ${workItem.changeId} holds test\n`);
  } else {
    deps.out(`factory-worker: ${subject}: work item ${workItem.changeId} waits for test${outcome.holder === undefined ? "" : `, held by #${String(outcome.holder.issueNumber)}`}\n`);
  }
  return WORKER_EXIT.ok;
}

function reviewExit(outcome: ReviewOutcome): number {
  switch (outcome.kind) {
    case "approve":
      return WORKER_EXIT.ok;
    case "fix-round":
      return WORKER_EXIT.fixRound;
    case "design-flaw":
      return WORKER_EXIT.designFlaw;
    case "escalate":
      return WORKER_EXIT.escalated;
  }
}

/**
 * CheckQA (add-qa-explorer), as a waitForTaskToken task like Review: the execution resumes with
 * `{ exitCode, tasks }`, the tasks only on a fix round (14). Any error is reported with
 * SendTaskFailure by runWorker.
 */
async function runCheckQa(args: WorkerArgs, deps: WorkerDeps, token: TaskToken | undefined): Promise<number> {
  if (token === undefined) throw new InvalidInput(`check-qa needs the task token in ${ENV.taskToken}`);
  if (deps.qaEvidenceUrl === undefined || deps.qaEvidenceUrl === "") throw new Error(`check-qa needs the evidence distribution's URL in ${ENV.qaEvidenceUrl}`);
  const workItem = await requireWorkItem(deps, args.issueNumber);
  const { classifier, qaExplorer } = deps.roles;
  const outcome = await checkQa(
    {
      db: deps.db,
      forge: deps.forge,
      target: deps.target,
      store: deps.store,
      taskTokens: requireTaskTokens(deps),
      runRole: deps.runRole,
      classifier,
      qaExplorer,
      home: deps.home,
      repo: await freshClone(deps),
      evidenceUrl: deps.qaEvidenceUrl,
      ...committer(deps),
    },
    workItem,
  );
  const exitCode = checkQaExit(outcome);
  await requireTaskTokens(deps).succeed(token.value, JSON.stringify({ exitCode, tasks: outcome.kind === "fix-round" ? outcome.tasks : [] }));
  token.resumed = true;
  // From here on, a QA attempt with no outcome is one whose task left none (add-qa-skip-check).
  if (outcome.kind === "retry") await recordQaHandover(deps.db, outcome.workItem);
  const subject = `check-qa for issue #${String(args.issueNumber)}`;
  if (outcome.kind === "escalate") deps.err(`factory-worker: ${subject}: work item ${outcome.workItem.changeId} escalated: ${outcome.reason}\n`);
  else deps.out(`factory-worker: ${subject}: ${outcome.kind}${outcome.kind === "fix-round" ? ` (tasks ${outcome.tasks.join(", ")})` : ""}; work item ${outcome.workItem.changeId} is ${outcome.workItem.state}\n`);
  return exitCode;
}

function checkQaExit(outcome: CheckQaOutcome): number {
  switch (outcome.kind) {
    case "clean":
      return WORKER_EXIT.ok;
    case "retry":
      return WORKER_EXIT.qaRetry;
    case "fix-round":
      return WORKER_EXIT.fixRound;
    case "deploy-again":
      return WORKER_EXIT.deployAfterWait;
    case "escalate":
      return WORKER_EXIT.escalated;
  }
}

function checkTestExit(issueNumber: number, outcome: CheckTestOutcome, deps: WorkerDeps): number {
  const subject = `check-test for issue #${String(issueNumber)}`;
  switch (outcome.kind) {
    case "deployed":
      deps.out(`factory-worker: ${subject}: work item ${outcome.workItem.changeId} is deployed to test at ${outcome.commit}\n`);
      return WORKER_EXIT.ok;
    case "deploy-again":
      deps.out(`factory-worker: ${subject}: an infrastructure failure; work item ${outcome.workItem.changeId} deploys again after a wait\n`);
      return WORKER_EXIT.deployAfterWait;
    case "escalate":
      deps.err(`factory-worker: ${subject}: work item ${outcome.workItem.changeId} escalated: ${outcome.reason}\n`);
      return WORKER_EXIT.escalated;
  }
}

function reportStep(issueNumber: number, taskId: string, result: StepResult, deps: WorkerDeps): number {
  const subject = `step for issue #${String(issueNumber)}, task ${taskId}`;
  switch (result.kind) {
    case "done":
      deps.out(`factory-worker: ${subject}: done\n`);
      return WORKER_EXIT.ok;
    case "build":
      deps.out(`factory-worker: ${subject}: the next build is ready${result.afterWait ? ", after a wait" : ""}\n`);
      return result.afterWait ? WORKER_EXIT.buildAfterWait : WORKER_EXIT.build;
    case "design-flaw":
      deps.out(`factory-worker: ${subject}: a design flaw; work item ${result.workItem.changeId} goes back to Design\n`);
      return WORKER_EXIT.designFlaw;
    case "escalate":
      deps.err(`factory-worker: ${subject}: work item ${result.workItem.changeId} escalated: ${result.reason}\n`);
      return WORKER_EXIT.escalated;
  }
}

async function requireWorkItem(deps: WorkerDeps, issueNumber: number): Promise<WorkItemRow> {
  const workItem = await findWorkItemByIssue(deps.db, deps.target.repository, issueNumber);
  if (workItem === undefined) throw new InvalidInput(`issue #${String(issueNumber)} has no work item; run intake first`);
  return workItem;
}

/** A file of the pushed change folder, from a fresh clone and the work item's worktree; undefined if it is absent. */
async function readChangeFile(workItem: WorkItemRow, path: string, deps: WorkerDeps): Promise<string | undefined> {
  const repo = await freshClone(deps);
  return changeFileReader({ repo, home: deps.home })(workItem, path);
}

/** The pushed `proposal.md`, from a fresh clone and the work item's worktree; undefined if it cannot be read. */
async function readProposal(workItem: WorkItemRow, deps: WorkerDeps): Promise<string | undefined> {
  try {
    const repo = await freshClone(deps);
    const worktree = await ensureWorktree({ repo, changeId: workItem.changeId, branch: workItem.branch, home: deps.home });
    return await readFile(join(worktree, "openspec/changes", workItem.changeId, "proposal.md"), "utf8");
  } catch (error) {
    deps.err(`factory-worker: reading proposal.md of ${workItem.changeId} failed, so the summary leaves it out: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  }
}

async function runHandler(args: WorkerArgs, deps: WorkerDeps): Promise<Transition> {
  const { state, issueNumber } = args;
  const { db, forge, target } = deps;
  switch (state) {
    case "intake":
      try {
        return await intake({ db, forge, target }, { issueNumber, ...(args.executionArn === undefined ? {} : { executionArn: args.executionArn }) });
      } catch (error) {
        if (error instanceof ForgeError && error.kind === "not-found") throw new InvalidInput(`issue #${String(issueNumber)} not found`);
        throw error;
      }
    default: {
      const workItem = await findWorkItemByIssue(db, target.repository, issueNumber);
      if (workItem === undefined) throw new InvalidInput(`issue #${String(issueNumber)} has no work item; run intake first`);
      // Past Proposal (or escalated): the handler returns at once, so clone nothing.
      if (workItem.state !== "proposal") return proposal({ db, forge, target, runRole: deps.runRole, role: deps.role, repo: deps.home }, workItem);

      const repo = await freshClone(deps);
      return proposal(
        {
          db,
          forge,
          target,
          runRole: deps.runRole,
          role: deps.role,
          repo,
          home: deps.home,
          ...(deps.committer === undefined ? {} : { committer: deps.committer }),
        },
        workItem,
      );
    }
  }
}

/** `<home>/repo`, cloned from the forge; any clone or worktrees from before are removed first. */
async function freshClone(deps: WorkerDeps): Promise<string> {
  const repo = join(deps.home, "repo");
  await rm(repo, { recursive: true, force: true });
  await rm(join(deps.home, "worktrees"), { recursive: true, force: true });
  await mkdir(deps.home, { recursive: true });
  await deps.forge.clone(repo);
  return repo;
}

function report(state: WorkerState, issueNumber: number, transition: Transition, deps: WorkerDeps): number {
  const issue = `issue #${String(issueNumber)}`;
  switch (transition.kind) {
    case "advance":
      deps.out(`factory-worker: ${state} for ${issue}: work item ${transition.workItem.changeId} is ${transition.workItem.state}\n`);
      return WORKER_EXIT.ok;
    case "reject":
      deps.err(`factory-worker: ${state} for ${issue}: rejected: ${transition.reason}\n`);
      return WORKER_EXIT.ended;
    case "escalate":
      deps.err(`factory-worker: ${state} for ${issue}: work item ${transition.workItem.changeId} escalated: ${transition.reason}\n`);
      return WORKER_EXIT.escalated;
    case "duplicate":
      deps.out(`factory-worker: ${state} for ${issue}: work item ${transition.workItem.changeId} belongs to another execution; this one ends\n`);
      return WORKER_EXIT.ended;
  }
}
