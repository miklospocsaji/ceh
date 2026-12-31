/**
 * CheckQA (add-qa-explorer design, "CheckQA"; add-qa-skip-check, decisions 2 to 8): after the QA
 * task, it records the QA attempt, merges its report into the QA run, and routes. `check-qa
 * --issue <n>` is a worker task with a task token, like Review, since a fix round returns task ids.
 *
 * 1. Accepts only `qa`, and only the holder of `test`. The attempt's outcome, report and
 *    screenshots are read, and `advance` (`qa-progress.ts`) says from them and the attempt's input
 *    what the run is now, whether the attempt failed, and what comes next. It is a pure function,
 *    so a CheckQA that repeats on an attempt it has recorded gets the same answer.
 * 2. The open attempt's `messages.jsonl` is replayed into the ledger, and the attempt closed: with
 *    the run's report so far as its result, or with its failure reason. A failed one has no result;
 *    what it left open, its notes and the split of its batch live on in the next attempt's input.
 * 3. Another session: the next input is written with its batch, the run and a failure's evidence,
 *    its attempt opened, and it answers 23.
 * 4. The run ends with no verdict (the wrong auth mode, the second failed sign-in in a row, the
 *    third failed session in a row, the session limit): it escalates, and names the checks still open.
 * 5. The run ends with a verdict. The run's last attempt that succeeded carries it, which is an
 *    earlier one when a failed session ended the run: its id is in the comment's marker and the
 *    reopening commit's trailer, and it gets the label. The screenshots the settled checks name,
 *    but for skipped ones, are copied to `qa-evidence/<128 random bits>/<viewport>-<k>.png`, and
 *    the run is posted on the pull request once.
 * 6. `clean`: the work item is `awaiting-acceptance` and keeps `test`, answer 0; AwaitAcceptance,
 *    next, asks the owner (add-acceptance-release).
 * 7. `issues`: the failure classifier labels the run once (`flaky` counts as `infra`;
 *    `test-defect` and a failed classifier as `bug`). Then:
 *    - `bug`: a QA round. Above MAX_QA_ROUNDS it escalates; otherwise the tasks are reopened in one
 *      commit (trailer `Factory-QA`), the issue gets one comment, the work item is `build` and
 *      keeps `test`, and it answers 14 with the tasks.
 *    - `infra`: the first in the QA round deploys again (the work item is `deploying-test`, answer
 *      22); a second escalates.
 *    - `design-flaw` and `spec-ambiguity` escalate.
 *    Every escalation frees `test` (`escalateWith`).
 *
 * A QA round is what came after the last run labelled `bug`. After a `/resume` of an escalated work
 * item, only what came after it counts.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ClassificationResult, isQaScreenshotName, QaOutcome, QaPublished, QaReport, QaRunReport, type QaInput, type QaProgress, type QaVerdict } from "@ceh/factory-artifacts";
import {
  closeAttempt,
  heldEnvironment,
  LedgerRecorder,
  listAttempts,
  listAttemptTurns,
  listMessages,
  listTasks,
  openAttempt,
  setAttemptClassification,
  setQaRounds,
  setWorkItemState,
  type AttemptRow,
  type Db,
  type FailureReason,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import { AttemptFailed, limitMessage, renderClassifierPrompt, replayMessages, type Role, type RunRole } from "@ceh/factory-roles";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import { classificationOf, gateLabelOnly } from "./design-flaw.ts";
import { escalateWith } from "./escalation.ts";
import { ensureWorktree, resetToRemoteHead, type GitIdentity } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { DEPLOYING_TEST } from "./prepare-test.ts";
import { qaCheckKey, qaEvidenceKey, qaMessagesKey, qaOutcomeKey, qaPublishedKey, qaReportKey, qaScreenshotKey } from "./qa-io.ts";
import { failuresBlock, findingsBlock, imageKey, openChecksBlock, qaMarker, reportBody, shownScreenshots, untrustedBlock, type QaSessionFigures } from "./qa-comment.ts";
import { advance, failedSignInsInARow, qaRunReport, type QaAdvance, type QaEscalationReason, type QaScreenshotProblem, type QaSession } from "./qa-progress.ts";
import { failedScenarios, lastQaRun, MAX_QA_ATTEMPTS, MAX_QA_ROUNDS, openQaAttempt, QA, QA_ROLE, qaAttemptNumber, qaAttempts, qaTasksToReopen, readQaInput, wasHandedOver, type QaStore } from "./qa-run.ts";
import { AWAITING_ACCEPTANCE } from "./acceptance.ts";
import { counts, retriesSince, roundsSince } from "./resume.ts";
import { commitReopened, type ReopenerOptions, type ReopenReview } from "./review.ts";
import { TEST_ENVIRONMENT } from "./test-environment.ts";

/** The most a published screenshot may weigh. */
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The trailer that ties the reopening commit to the QA attempt, so a repeated CheckQA finds it. */
export const QA_TRAILER = "Factory-QA";
const BUILD = "build";

export interface CheckQaContext extends HandlerContext {
  store: QaStore;
  /** For freeing `test` when the work item escalates. */
  taskTokens: TaskTokens;
  /** Runs the failure classifier, in the worker. */
  runRole: RunRole;
  classifier: Role;
  /** The QA explorer's role, whose limits an escalation names. */
  qaExplorer: Pick<Role, "name" | "maxTurns" | "maxBudgetUsd" | "configFile">;
  /** The task's home: the classifier's empty folder and the screenshots being checked go under it. */
  home: string;
  /** A fresh clone of the target's repository, for reopening tasks. */
  repo: string;
  /** The distribution that serves `qa-evidence/*`, its origin path being `/qa-evidence`: `https://<id>.cloudfront.net`. */
  evidenceUrl: string;
  /** The reopening commit's author and committer: the App's bot. */
  committer?: GitIdentity;
  /** The evidence folder's name: 32 hex digits; defaults to 16 random bytes. */
  randomFolder?: () => string;
}

/**
 * - `clean`: the work item is `awaiting-acceptance` and keeps `test` (exit 0).
 * - `retry`: the run goes on, and the next QA attempt is open (exit 23).
 * - `fix-round`: the tasks are reopened, and the work item is `build` (exit 14).
 * - `deploy-again`: the work item is `deploying-test` (exit 22).
 * - `escalate`: the work item is escalated, and `test` is free (exit 3).
 */
export type CheckQaOutcome =
  | { kind: "clean"; workItem: WorkItemRow }
  | { kind: "retry"; workItem: WorkItemRow }
  | { kind: "fix-round"; workItem: WorkItemRow; tasks: string[] }
  | { kind: "deploy-again"; workItem: WorkItemRow }
  | { kind: "escalate"; workItem: WorkItemRow; reason: string };

export async function checkQa(ctx: CheckQaContext, item: WorkItemRow): Promise<CheckQaOutcome> {
  if (item.state !== QA) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not in QA`);
  const held = await heldEnvironment(ctx.db, item.id);
  if (held?.name !== TEST_ENVIRONMENT || held.heldSince === null) throw new NotApplicable(`work item ${item.changeId} does not hold the test environment`);
  const attempts = await qaAttempts(ctx.db, item.id);
  const attempt = attempts.find((row) => row.endedAt === null) ?? attempts.at(-1);
  if (attempt === undefined) throw new NotApplicable(`work item ${item.changeId} has no QA attempt; CheckTest opens one`);
  if (attempt.outcome === "aborted") throw new NotApplicable(`QA attempt ${attempt.id} of ${item.changeId} was aborted`);
  const input = await readQaInput(ctx.store, attempt, item.changeId);
  if (input === undefined) throw new NotApplicable(`the input of QA attempt ${String(qaAttemptNumber(attempt))} of ${item.changeId} has an older format; a new deploy starts a new QA run`);
  // A CheckQA that died after it opened this attempt runs again before the session has: the answer is still that it runs.
  if (attempt.endedAt === null && input.progress.sessions.length > 0 && !(await ctx.store.exists(qaOutcomeKey(item.changeId, input.attempt))) && !(await wasHandedOver(ctx.db, item, attempt))) {
    return { kind: "retry", workItem: item };
  }

  const session = await readSession(ctx, item, input.attempt);
  const step = advance(input.progress, input.batch, session);
  if (attempt.endedAt === null) await record(ctx, item, attempt, input, step);
  const { next, progress } = step;
  if (next.kind === "session") {
    // A failed sign-in brings no evidence of its own: the session before it still has its.
    const evidence = next.evidence ?? (step.failure?.reason === "login-failed" ? input.evidence : undefined);
    const following: QaInput = { ...input, batch: next.batch, progress };
    delete following.evidence;
    await openQaAttempt(ctx, item, evidence === undefined ? following : { ...following, evidence });
    return { kind: "retry", workItem: item };
  }
  if (next.kind === "escalate") return escalateRun(ctx, item, progress, next.reason, step.failure);
  return route(ctx, item, { input, progress, verdict: next.verdict, rows: await runRows(ctx, item, progress) });
}

// ---------------------------------------------------------------------------------------------
// Reading and recording a session

/** What the QA task left for attempt `n`: its report, with the screenshots that cannot be published, or why there is none. */
async function readSession(ctx: CheckQaContext, item: WorkItemRow, n: number): Promise<QaSession> {
  const { store } = ctx;
  const failed = (reason: FailureReason, evidence: string): QaSession => ({ attempt: n, failure: { reason, evidence } });
  const outcomeKey = qaOutcomeKey(item.changeId, n);
  const outcome = (await store.exists(outcomeKey)) ? QaOutcome.safeParse(parseJson(await store.get(outcomeKey))) : undefined;
  if (outcome === undefined) return failed("no-outcome", "The QA task ended without writing outcome.json, after the state machine's retries.");
  if (!outcome.success) return failed("no-outcome", `The QA task's outcome.json is invalid: ${outcome.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
  if (!outcome.data.passed) return failed(outcome.data.reason ?? "error", outcome.data.detail ?? `The QA attempt failed with \`${outcome.data.reason ?? "error"}\`.`);

  const reportKey = qaReportKey(item.changeId, n);
  if (!(await store.exists(reportKey))) return failed("invalid-result", "The QA task wrote a passed outcome but no report.json.");
  const report = QaReport.safeParse(parseJson(await store.get(reportKey)));
  if (!report.success) return failed("invalid-result", report.error.issues.map((issue) => `report.json: ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n"));
  return { attempt: n, report: report.data, screenshotProblems: await screenshotProblems(ctx, item, n, report.data) };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The screenshots a report names that were not uploaded under their viewport, or are no PNG of at most 5 MB. */
async function screenshotProblems(ctx: Pick<CheckQaContext, "store" | "home">, item: WorkItemRow, n: number, report: QaReport): Promise<QaScreenshotProblem[]> {
  const problems: QaScreenshotProblem[] = [];
  const seen = new Set<string>();
  const dir = join(ctx.home, "qa-check", String(n));
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  try {
    for (const { viewport, screenshots } of report.scenarios) {
      for (const name of screenshots) {
        // No key is built from a name with a folder in it; `advance` refuses such a name itself.
        if (!isQaScreenshotName(name) || seen.has(`${viewport}/${name}`)) continue;
        seen.add(`${viewport}/${name}`);
        const key = qaScreenshotKey(item.changeId, n, viewport, name);
        if (!(await ctx.store.exists(key))) {
          problems.push({ viewport, name, problem: "was not uploaded: take it with browser_take_screenshot, with no file name, and name the file its answer gives" });
          continue;
        }
        const path = join(dir, `${viewport}-${name}`);
        await ctx.store.getFile(key, path);
        const problem = await imageProblem(path);
        if (problem !== undefined) problems.push({ viewport, name, problem });
        await rm(path, { force: true });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return problems;
}

/** Why a file is not a publishable screenshot: not a PNG by its first bytes, or over the size limit. */
async function imageProblem(path: string): Promise<string | undefined> {
  const { size } = await stat(path);
  if (size > MAX_SCREENSHOT_BYTES) return `is ${String(size)} bytes, over the ${String(MAX_SCREENSHOT_BYTES)} allowed`;
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(PNG_SIGNATURE.length);
    await handle.read(head, 0, head.length, 0);
    return head.equals(PNG_SIGNATURE) ? undefined : "is not a PNG image";
  } finally {
    await handle.close();
  }
}

/** Records the open attempt: its messages, then its end. */
async function record(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow, input: QaInput, step: QaAdvance): Promise<void> {
  const { db, store } = ctx;
  // The messages first, so the cost is recorded whatever comes next; a repeat finds them there.
  const messages = qaMessagesKey(item.changeId, input.attempt);
  if ((await listMessages(db, attempt.id)).length === 0 && (await store.exists(messages))) {
    await replayMessages(await store.get(messages), item.id, QA_ROLE, new LedgerRecorder(db));
  }
  if (step.failure !== undefined) {
    await store.put(qaCheckKey(item.changeId, input.attempt), `${JSON.stringify(step.failure, null, 2)}\n`);
    // A verdict needs an attempt that carries it. A session that finds a defect succeeds, so there
    // always is one; were there none, this attempt would carry it, so that no defect is ever lost.
    const carries = step.next.kind === "verdict" && !(await runRows(ctx, item, step.progress)).some((row) => row.outcome === "succeeded");
    if (!carries) {
      await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: step.failure.reason });
      return;
    }
  }
  await closeAttempt(db, attempt.id, { outcome: "succeeded", result: qaRunReport(step.progress, input.commit) });
}

/** The attempts of the run, one per session, oldest first. */
async function runRows(ctx: CheckQaContext, item: WorkItemRow, progress: QaProgress): Promise<AttemptRow[]> {
  const numbers = new Set(progress.sessions.map((session) => session.attempt));
  return (await qaAttempts(ctx.db, item.id)).filter((row) => numbers.has(qaAttemptNumber(row)));
}

// ---------------------------------------------------------------------------------------------
// A run that ends with no verdict

function escalateRun(ctx: CheckQaContext, item: WorkItemRow, progress: QaProgress, reason: QaEscalationReason, failure: QaAdvance["failure"]): Promise<CheckQaOutcome> {
  const lead = `The factory escalated \`${item.changeId}\` to the owner`;
  const last = failure === undefined ? [] : [`The last session failed with \`${failure.reason}\`. Its evidence:`, untrustedBlock(failure.evidence)];
  const limit = limitMessage(ctx.qaExplorer, failure?.reason);
  const rest = [...(limit === undefined ? [] : [limit]), ...openChecksBlock(progress), "Reply `/resume` to deploy the change again and run QA from the start."];
  switch (reason) {
    case "auth-mode-mismatch":
      return escalate(ctx, item, [`${lead}. A QA session ran in the wrong auth mode (\`auth-mode-mismatch\`), which is never tried again.`, ...rest], "QA escalated: auth-mode-mismatch");
    case "login-failed": {
      const inARow = failedSignInsInARow(progress);
      return escalate(ctx, item, [
        `${lead}: QA's scripted sign-in failed ${String(inARow)} times in a row${inARow === progress.sessions.length ? ", so no QA session ran" : ""}.`,
        untrustedBlock(failure?.evidence ?? ""),
        `Check the QA login in \`/ceh/targets/${ctx.target.name}/qa-login\` and the sign-in steps (\`qa.login\` in \`targets/${ctx.target.name}/target.yaml\`) against the sign-in page. The page's screenshot is kept in the artifact store under \`qa/${item.changeId}/\`. Then reply \`/resume\`: the change is deployed again, and QA runs.`,
      ], `QA sign-in failed ${String(inARow)} times in a row`);
    }
    case "failed-sessions":
      return escalate(ctx, item, [`${lead}. QA failed ${String(MAX_QA_ATTEMPTS)} sessions in a row, and found no defect before.`, ...last, ...rest], `QA escalated after ${String(MAX_QA_ATTEMPTS)} failed sessions: ${failure?.reason ?? "error"}`);
    case "session-limit": {
      // Every failed sign-in of the run, in a row or not: none was a session.
      const sessions = String(progress.sessions.filter((session) => session.failure !== "login-failed").length);
      return escalate(ctx, item, [`${lead}. QA has had the ${sessions} sessions a change of this size gets, and found no defect, but could not settle every check.`, ...last, ...rest], `QA escalated after ${sessions} sessions with checks still open`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// A run that ends with a verdict

/** A QA run that ended with a verdict. */
interface EndedRun {
  /** The last attempt's input. */
  input: QaInput;
  progress: QaProgress;
  verdict: QaVerdict;
  /** The run's attempts, oldest first. */
  rows: readonly AttemptRow[];
}

async function route(ctx: CheckQaContext, item: WorkItemRow, run: EndedRun): Promise<CheckQaOutcome> {
  const attempt = run.rows.filter((row) => row.outcome === "succeeded").at(-1);
  if (attempt === undefined) throw new Error(`the QA run of ${item.changeId} ended with ${run.verdict} and no attempt that succeeded`);
  const n = qaAttemptNumber(attempt);
  // The run after its last session: what the attempt's result holds, and any later note.
  const report = run.progress;
  await postReport(ctx, item, attempt, run);

  // A clean run awaits the owner's acceptance, keeping `test`; AwaitAcceptance announces it (add-acceptance-release).
  if (run.verdict === "clean") return { kind: "clean", workItem: await setWorkItemState(ctx.db, item.id, AWAITING_ACCEPTANCE, { from: QA }) };

  const label = classificationOf(attempt) ?? (await classify(ctx, item, attempt, n, report));
  if (label.kind === "spec-ambiguity" || label.kind === "design-flaw") {
    const why = label.kind === "spec-ambiguity" ? "the failure classifier found the spec ambiguous. The owner's answer to this question is needed:" : "the failure classifier found a flaw in the design, which QA does not send back to Design:";
    return escalateReport(ctx, item, n, report, why, label.evidence, label.kind);
  }
  if (label.kind === "infra") {
    const earlier = (await roundAttempts(ctx, item)).filter((row) => row.id !== attempt.id && classificationOf(row)?.kind === "infra");
    if (earlier.length === 0) {
      await ctx.forge.comment(
        item.issueNumber,
        [`QA attempt ${String(n)} of \`${item.changeId}\` found issues, which the failure classifier labelled \`infra\`:`, untrustedBlock(label.evidence), "The change is deployed to `test` again after a wait, and QA runs again. No task is reopened."].join("\n\n"),
      );
      return { kind: "deploy-again", workItem: await setWorkItemState(ctx.db, item.id, DEPLOYING_TEST, { from: QA }) };
    }
    return escalateReport(ctx, item, n, report, "the failure classifier labelled them `infra` again after the change was deployed again, so it is not deployed a third time:", label.evidence, "infra");
  }

  // `bug`, and anything else. An acceptance `/revise` starts the round count again (add-acceptance-release).
  const resetAt = await roundsSince(ctx.db, item.id);
  const rounds = (await qaAttempts(ctx.db, item.id)).filter((row) => row.outcome === "succeeded" && classificationOf(row)?.kind === "bug" && counts(row, resetAt)).length;
  const workItem = await setQaRounds(ctx.db, item.id, rounds);
  if (rounds > MAX_QA_ROUNDS) {
    return escalateReport(ctx, workItem, n, report, `the QA round limit (${String(MAX_QA_ROUNDS)}) is reached: this is QA round ${String(rounds)}. The classifier's evidence:`, label.evidence, `QA round limit (${String(MAX_QA_ROUNDS)})`);
  }
  const tasks = await reopenForQa(ctx, workItem, attempt, rounds);
  const failures = failedScenarios(report);
  await ctx.forge.comment(
    item.issueNumber,
    [
      `QA round ${String(rounds)} of \`${item.changeId}\` found issues. The failed and blocked scenarios:`,
      failures.length === 0 ? "None; the findings below are blockers or major." : failures.map((entry) => `- ${entry.scenario} on \`${entry.viewport}\`: ${entry.status}`).join("\n"),
      ...findingsBlock(report.findings),
      `The failure classifier labelled the report \`${label.kind}\`:`,
      untrustedBlock(label.evidence),
      `Reopened tasks: ${tasks.join(", ")}. The implementer fixes them, the change is reviewed and deployed to \`test\` again, and QA runs again. This work item keeps \`test\` meanwhile.`,
    ].join("\n\n"),
  );
  return { kind: "fix-round", workItem: await setWorkItemState(ctx.db, item.id, BUILD, { from: QA }), tasks };
}

/** The QA explorer attempts of the current QA round: after the last report labelled `bug`, after an escalated `/resume`. */
async function roundAttempts(ctx: CheckQaContext, item: WorkItemRow): Promise<AttemptRow[]> {
  const resetAt = await retriesSince(ctx.db, item.id);
  const attempts = (await qaAttempts(ctx.db, item.id)).filter((row) => counts(row, resetAt));
  const lastBug = attempts.filter((row) => classificationOf(row)?.kind === "bug").at(-1);
  return lastBug === undefined ? attempts : attempts.filter((row) => BigInt(row.id) > BigInt(lastBug.id));
}

/** Runs the failure classifier once on the run and stores its label on the QA attempt that carries it; `flaky` is `infra`, `test-defect` and a failed classifier `bug`. */
async function classify(ctx: CheckQaContext, item: WorkItemRow, qaAttempt: AttemptRow, n: number, report: QaProgress): Promise<{ kind: string; evidence: string }> {
  const worktree = join(ctx.home, "classify-qa");
  await mkdir(worktree, { recursive: true });
  const attempt = await openAttempt(ctx.db, { workItemId: item.id, state: QA, role: ctx.classifier.name });
  const prompt = renderClassifierPrompt({ changeId: item.changeId, qa: { attempt: n, scenarios: failedScenarios(report), findings: report.findings } });
  let label: { kind: string; evidence: string };
  try {
    const result = ClassificationResult.parse(
      await ctx.runRole(ctx.classifier, { id: item.id, changeId: item.changeId, worktree, issue: { title: "", body: "" }, changeFiles: [], specs: [], prompt, attemptId: attempt.id }),
    );
    await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result });
    label = result.kind === "flaky" ? { kind: "infra", evidence: `Labelled \`flaky\`, which QA counts as \`infra\`: ${result.evidence}` } : gateLabelOnly(result);
  } catch (error) {
    const reason: FailureReason = error instanceof AttemptFailed ? error.reason : "error";
    await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: reason });
    if (!(error instanceof AttemptFailed)) throw error;
    label = { kind: "bug", evidence: `The failure classifier failed with \`${reason}\`, so the report counts as a bug.` };
  }
  await setAttemptClassification(ctx.db, qaAttempt.id, label);
  return label;
}

/** Reopens the report's tasks for a QA fix round, in the work item's worktree at the branch head. */
async function reopenForQa(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow, round: number): Promise<string[]> {
  return reopenQaTasks(ctx, item, attempt, { repo: ctx.repo, home: ctx.home, ...(ctx.committer === undefined ? {} : { committer: ctx.committer }) }, (ids) =>
    `chore(${item.changeId}): reopen tasks ${ids.join(", ")} for QA round ${String(round)}\n\nQA round ${String(round)} of issue #${String(item.issueNumber)} found issues.`,
  );
}

/** Unticks the QA report's tasks in one commit with the `Factory-QA` trailer and makes them pending, naming the QA attempt. */
async function reopenQaTasks(
  ctx: Pick<HandlerContext, "db" | "forge">,
  item: WorkItemRow,
  attempt: AttemptRow,
  options: ReopenerOptions,
  message: (ids: readonly string[]) => string,
): Promise<string[]> {
  const ids = qaTasksToReopen(QaRunReport.parse(attempt.result), await listTasks(ctx.db, item.id));
  const worktree = await ensureWorktree({ repo: options.repo, changeId: item.changeId, branch: item.branch, ...(options.home === undefined ? {} : { home: options.home }) });
  await resetToRemoteHead(worktree, item.branch, item.changeId);
  await commitReopened({ ...ctx, ...(options.committer === undefined ? {} : { committer: options.committer }) }, item, worktree, ids, { trailer: QA_TRAILER, attemptId: attempt.id, message: message(ids) });
  return ids;
}

/**
 * The QA attempt that carries the run a work item escalated on, when that run ended with a verdict:
 * in `qa`, with the run of the current deploy labelled `design-flaw` or `spec-ambiguity`, or
 * labelled `bug` over the round limit. A `/resume` of it starts a fix round on that report and needs
 * the owner's text, as after a review (add-qa-explorer, "Commands and resuming"). Undefined
 * otherwise: a run that ended with no verdict, whatever an earlier one was labelled, a report of an
 * older format and `infra` resume at Review, and the change is deployed again.
 */
export async function qaEscalation(db: Db, item: WorkItemRow): Promise<AttemptRow | undefined> {
  if (item.state !== "escalated" || item.stoppedIn !== QA) return undefined;
  const run = lastQaRun(await listAttempts(db, item.id));
  if (run?.current !== true) return undefined;
  const label = classificationOf(run.attempt)?.kind;
  return label === "design-flaw" || label === "spec-ambiguity" || (label === "bug" && item.qaRounds > MAX_QA_ROUNDS) ? run.attempt : undefined;
}

/** Reopens an escalated QA report's tasks, for Adopt: in the work item's worktree at the branch head. */
export function qaReopener(options: ReopenerOptions): ReopenReview {
  return (ctx, item, qaAttempt) =>
    reopenQaTasks(ctx, item, qaAttempt, options, (ids) =>
      `chore(${item.changeId}): reopen tasks ${ids.join(", ")} for a fix round on QA attempt ${String(qaAttemptNumber(qaAttempt))}\n\nThe owner resumed issue #${String(item.issueNumber)}, escalated on that QA report.`,
    );
}

async function escalate(ctx: CheckQaContext, item: WorkItemRow, parts: readonly string[], reason: string): Promise<CheckQaOutcome> {
  const transition = await escalateWith(ctx, item, [...parts, "`test` is free for the next work item."].join("\n\n"), reason);
  if (transition.kind !== "escalate") throw new Error("escalateWith did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}

/** An escalation on a run's report: the failed scenarios, the findings and the evidence. `/resume` with text starts a fix round on it. */
function escalateReport(ctx: CheckQaContext, item: WorkItemRow, n: number, report: QaProgress, why: string, evidence: string, reason: string): Promise<CheckQaOutcome> {
  return escalate(
    ctx,
    item,
    [
      `The factory escalated \`${item.changeId}\` to the owner. QA attempt ${String(n)} found issues, and ${why}`,
      untrustedBlock(evidence),
      "The failed and blocked scenarios:",
      failuresBlock(report),
      ...findingsBlock(report.findings),
      "No task was reopened. Reply `/resume` followed by what the build roles should change, to start a fix round on this report.",
    ],
    `QA escalated: ${reason}`,
  );
}

// ---------------------------------------------------------------------------------------------
// Publishing

/**
 * Copies the screenshots the run's settled checks name, but for skipped ones, and no other
 * (`shownScreenshots`), each from the attempt that took it, to `qa-evidence/<folder>/<viewport>-<k>.png` under a random folder; a repeated CheckQA
 * reuses the folder `published.json` records and copies the files again, since the worker can only
 * write there. Returns each one's URL, by `imageKey`.
 */
async function publish(ctx: CheckQaContext, item: WorkItemRow, n: number, progress: QaProgress): Promise<Map<string, string>> {
  const key = qaPublishedKey(item.changeId, n);
  const recorded = (await ctx.store.exists(key)) ? QaPublished.safeParse(parseJson(await ctx.store.get(key))) : undefined;
  let published: QaPublished;
  if (recorded?.success === true) {
    published = recorded.data;
  } else {
    const folder = (ctx.randomFolder ?? (() => randomBytes(16).toString("hex")))();
    const files = new Map<string, QaPublished["files"][number]>();
    const counters = new Map<string, number>();
    for (const check of progress.checks) {
      const { attempt, viewport } = check;
      for (const name of shownScreenshots(check)) {
        const image = imageKey(attempt, viewport, name);
        if (attempt === null || files.has(image)) continue;
        const k = (counters.get(viewport) ?? 0) + 1;
        counters.set(viewport, k);
        files.set(image, { attempt, viewport, name, file: `${viewport}-${String(k)}.png` });
      }
    }
    published = { folder, files: [...files.values()] };
    // Recorded first, so a repeat copies into the same folder.
    await ctx.store.put(key, `${JSON.stringify(published, null, 2)}\n`);
  }
  const dir = join(ctx.home, "qa-publish", String(n));
  await mkdir(dir, { recursive: true });
  const urls = new Map<string, string>();
  try {
    for (const { attempt, viewport, name, file } of published.files) {
      // Copied every time: the worker may only write under qa-evidence/, so it cannot ask whether a
      // file is there (S3 refuses the HEAD), and a repeat writes the same bytes to the same key.
      const path = join(dir, file);
      await ctx.store.getFile(qaScreenshotKey(item.changeId, attempt, viewport, name), path);
      // Checked when its session ended; the later sessions' tasks could write there since.
      if ((await imageProblem(path)) !== undefined) continue;
      await ctx.store.putFile(qaEvidenceKey(published.folder, file), path);
      urls.set(imageKey(attempt, viewport, name), `${ctx.evidenceUrl.replace(/\/+$/, "")}/${published.folder}/${file}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return urls;
}

/** Publishes the run's screenshots and posts it on the pull request, unless a comment with its marker is there already. */
async function postReport(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow, { input, progress, verdict, rows }: EndedRun): Promise<void> {
  const images = await publish(ctx, item, qaAttemptNumber(attempt), progress);
  const pr = await ctx.forge.findPullRequest(item.branch);
  if (pr === undefined) return;
  const marker = qaMarker(attempt.id);
  if ((await ctx.forge.listComments(pr.number)).some((comment) => comment.body.includes(marker))) return;
  const turns = await listAttemptTurns(ctx.db, item.id);
  const sessions = progress.sessions.map((session): QaSessionFigures => {
    const row = rows.find((candidate) => qaAttemptNumber(candidate) === session.attempt);
    return { ...session, turns: row === undefined ? undefined : turns.get(row.id), costUsd: row?.costUsdEstimate ?? null };
  });
  const { web } = ctx.target.environments.test;
  await ctx.forge.comment(pr.number, reportBody({ changeId: item.changeId, verdict, web, commit: input.commit, viewports: ctx.target.qa.viewports, progress, sessions, images, marker }));
}
