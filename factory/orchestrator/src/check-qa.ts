/**
 * CheckQA (add-qa-explorer design, "CheckQA"): after the QA task, it records the QA attempt, checks
 * its report, publishes what the report names, and routes. `check-qa --issue <n>` is a worker task
 * with a task token, like Review, since a fix round returns task ids.
 *
 * 1. Accepts only `qa`, and only the holder of `test`. The open QA attempt's `messages.jsonl` is
 *    replayed into the ledger, then its outcome read.
 * 2. A failed sign-in (`login-failed`) ran no model. The first of a QA run writes the next input and
 *    answers 23; the second escalates, naming the step.
 * 3. A failed attempt (no outcome, a failed session, a report that fails the checks) is closed with
 *    its reason, and its evidence kept in `check.json`. A session stopped on its turn cap or budget,
 *    or with the wrong auth mode, escalates at once. Below MAX_QA_ATTEMPTS failed attempts in the QA
 *    run, the next input is written with the evidence, and it answers 23; otherwise it escalates.
 * 4. An accepted report closes the attempt with the report as its result. Its screenshots are copied
 *    to `qa-evidence/<128 random bits>/<viewport>-<k>.png` and the report is posted on the pull
 *    request, once, found again by a marker with the attempt id.
 * 5. `clean`: the work item is `awaiting-acceptance` and keeps `test`, answer 0; AwaitAcceptance,
 *    next, asks the owner (add-acceptance-release).
 * 6. `issues`: the failure classifier labels the report once, and the label is stored on the QA
 *    attempt (`flaky` counts as `infra`; a failed classifier as `bug`). Then:
 *    - `bug`: a QA round. Above MAX_QA_ROUNDS it escalates; otherwise the tasks are reopened in one
 *      commit (trailer `Factory-QA`), the issue gets one comment, the work item is `build` and
 *      keeps `test`, and it answers 14 with the tasks.
 *    - `infra`: the first in the QA round deploys again (the work item is `deploying-test`, answer
 *      22); a second escalates.
 *    - `design-flaw` and `spec-ambiguity` escalate.
 *    Every escalation frees `test` (`escalateWith`).
 *
 * A QA run is the attempts since the deploy that last passed; a QA round, since the last report
 * labelled `bug`. After a `/resume` of an escalated work item, only what came after it counts.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ClassificationResult, QaCheck, QaOutcome, QaPublished, QaReport, type QaFinding, type QaInput, type QaSkipReason } from "@ceh/factory-artifacts";
import {
  closeAttempt,
  heldEnvironment,
  LedgerRecorder,
  listAttempts,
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
import { AttemptFailed, limitMessage, renderClassifierPrompt, replayMessages, type RetryEvidence, type Role, type RunRole } from "@ceh/factory-roles";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import { classificationOf } from "./design-flaw.ts";
import { escalateWith } from "./escalation.ts";
import { fence } from "./evidence.ts";
import { ensureWorktree, resetToRemoteHead, type GitIdentity } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { DEPLOY_ROLE, DEPLOYING_TEST } from "./prepare-test.ts";
import { qaCheckKey, qaEvidenceKey, qaMessagesKey, qaOutcomeKey, qaPublishedKey, qaReportKey, qaScreenshotKey } from "./qa-io.ts";
import {
  checkedScenarios,
  expectedPairs,
  failedScenarios,
  MAX_QA_ATTEMPTS,
  MAX_QA_LOGINS,
  MAX_QA_ROUNDS,
  openQaAttempt,
  pairKey,
  QA,
  QA_ROLE,
  qaAttemptNumber,
  qaAttempts,
  qaTasksToReopen,
  readQaInput,
  type QaStore,
} from "./qa-run.ts";
import { AWAITING_ACCEPTANCE } from "./acceptance.ts";
import { counts, retriesSince, roundsSince } from "./resume.ts";
import { commitReopened, type ReopenerOptions, type ReopenReview } from "./review.ts";
import { TEST_ENVIRONMENT } from "./test-environment.ts";

/** The most a published screenshot may weigh. */
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The trailer that ties the reopening commit to the QA attempt, so a repeated CheckQA finds it. */
export const QA_TRAILER = "Factory-QA";
/** Failures that are never retried: a limit, which only a changed YAML line moves, and a wrong auth mode. */
const NO_RETRY: readonly string[] = ["max-turns", "budget", "auth-mode-mismatch"];
const BUILD = "build";

const STATUS_CELL: Readonly<Record<string, string>> = { pass: "✅ pass", fail: "❌ **fail**", blocked: "⛔ **blocked**", skipped: "⏭️ skipped", unchecked: "❔ unchecked" };
const SKIP_CELL: Readonly<Record<QaSkipReason, string>> = {
  "not-observable": "no browser can observe it",
  "missing-file": "a file is missing",
  "cannot-arrange": "the situation cannot be arranged",
  "other-viewport": "about the other viewport",
};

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
 * - `retry`: the next QA attempt's input is written (exit 23).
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
  let attempt = attempts.find((row) => row.endedAt === null) ?? attempts.at(-1);
  if (attempt === undefined) throw new NotApplicable(`work item ${item.changeId} has no QA attempt; CheckTest opens one`);
  if (attempt.endedAt === null) attempt = await record(ctx, item, attempt);
  if (attempt.outcome === "succeeded") return route(ctx, item, attempt);
  if (attempt.outcome === "aborted") throw new NotApplicable(`QA attempt ${attempt.id} of ${item.changeId} was aborted`);
  return retryOrEscalate(ctx, item, attempt);
}

// ---------------------------------------------------------------------------------------------
// Recording

/** Records the open attempt from what the QA task left, and closes it. */
async function record(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow): Promise<AttemptRow> {
  const { db, store } = ctx;
  const n = qaAttemptNumber(attempt);
  // The messages first, so the cost is recorded whatever comes next; a repeat finds them there.
  const messages = qaMessagesKey(item.changeId, n);
  if ((await listMessages(db, attempt.id)).length === 0 && (await store.exists(messages))) {
    await replayMessages(await store.get(messages), item.id, QA_ROLE, new LedgerRecorder(db));
  }

  const failed = async (reason: FailureReason, evidence: string): Promise<AttemptRow> => {
    await store.put(qaCheckKey(item.changeId, n), `${JSON.stringify({ reason, evidence }, null, 2)}\n`);
    return closeAttempt(db, attempt.id, { outcome: "failed", failureReason: reason });
  };
  const outcomeKey = qaOutcomeKey(item.changeId, n);
  const outcome = (await store.exists(outcomeKey)) ? QaOutcome.safeParse(parseJson(await store.get(outcomeKey))) : undefined;
  if (outcome === undefined) return failed("no-outcome", "The QA task ended without writing outcome.json, after the state machine's retries.");
  if (!outcome.success) return failed("no-outcome", `The QA task's outcome.json is invalid: ${outcome.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
  if (!outcome.data.passed) return failed(outcome.data.reason ?? "error", outcome.data.detail ?? `The QA attempt failed with \`${outcome.data.reason ?? "error"}\`.`);

  const reportKey = qaReportKey(item.changeId, n);
  if (!(await store.exists(reportKey))) return failed("invalid-result", "The QA task wrote a passed outcome but no report.json.");
  const parsed = QaReport.safeParse(parseJson(await store.get(reportKey)));
  if (!parsed.success) return failed("invalid-result", parsed.error.issues.map((issue) => `report.json: ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n"));
  const problem = await reportProblem(ctx, item, n, await readQaInput(store, attempt, item.changeId), parsed.data);
  if (problem !== undefined) return failed("invalid-result", problem);
  return closeAttempt(db, attempt.id, { outcome: "succeeded", result: parsed.data });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Why a report that parsed is not acceptable (decision 10), or undefined: every scenario of the
 * input on every viewport of the target exactly once and nothing else, findings only on those
 * scenarios, and every screenshot it names uploaded under its viewport, a PNG, at most 5 MB.
 *
 * It must also be complete (add-release-checks, decisions 7 and 8). With the verdict `clean` it has
 * no `unchecked` scenario; one with issues counts all the same, since its fix round ends in a fresh
 * QA run. And a scenario checked on one viewport is skipped on another only as `other-viewport`:
 * a browser can observe it, its files are there and its situation can be arranged.
 */
export async function reportProblem(ctx: Pick<CheckQaContext, "store" | "target" | "home">, item: WorkItemRow, n: number, input: QaInput, report: QaReport): Promise<string | undefined> {
  const viewports = ctx.target.qa.viewports;
  const problems: string[] = [];
  const seen = new Map<string, number>();
  for (const entry of report.scenarios) seen.set(pairKey(entry.scenario, entry.viewport), (seen.get(pairKey(entry.scenario, entry.viewport)) ?? 0) + 1);
  for (const viewport of viewports) {
    const missing = input.scenarios.filter((scenario) => !seen.has(pairKey(scenario, viewport)));
    if (missing.length > 0) problems.push(`Missing on \`${viewport}\`: ${missing.map((title) => JSON.stringify(title)).join(", ")}.`);
  }
  const expected = new Set(expectedPairs(input.scenarios, viewports));
  const repeated = report.scenarios.filter((entry, index) => (seen.get(pairKey(entry.scenario, entry.viewport)) ?? 0) > 1 && report.scenarios.findIndex((other) => other.scenario === entry.scenario && other.viewport === entry.viewport) === index);
  for (const entry of repeated) problems.push(`${JSON.stringify(entry.scenario)} on \`${entry.viewport}\` is reported more than once.`);
  const unknown = report.scenarios.filter((entry) => !expected.has(pairKey(entry.scenario, entry.viewport)));
  for (const entry of unknown) problems.push(`${JSON.stringify(entry.scenario)} on \`${entry.viewport}\` is not a scenario of the change on a viewport of the target. Use the titles in scenarios.json exactly, on ${viewports.join(" and ")}.`);
  for (const finding of report.findings) {
    if (finding.scenario !== null && !input.scenarios.includes(finding.scenario)) problems.push(`A finding names the scenario ${JSON.stringify(finding.scenario)}, which is not in scenarios.json; use a title from it, or null.`);
  }
  for (const viewport of report.verdict === "clean" ? viewports : []) {
    const unchecked = report.scenarios.filter((entry) => entry.viewport === viewport && entry.status === "unchecked");
    if (unchecked.length > 0) problems.push(`Unchecked on \`${viewport}\`: ${unchecked.map((entry) => JSON.stringify(entry.scenario)).join(", ")}. A clean report has checked every scenario a browser can check.`);
  }
  const checked = checkedScenarios(report);
  for (const entry of report.scenarios) {
    if (entry.skipReason === null || entry.skipReason === "other-viewport" || !checked.has(entry.scenario)) continue;
    problems.push(`${JSON.stringify(entry.scenario)} is skipped on \`${entry.viewport}\` as \`${entry.skipReason}\`, but was checked on another viewport, so it can be checked there too.`);
  }
  if (problems.length > 0) return problems.join("\n");

  const dir = join(ctx.home, "qa-check", String(n));
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  try {
    for (const entry of report.scenarios) {
      for (const name of new Set(entry.screenshots)) {
        const key = qaScreenshotKey(item.changeId, n, entry.viewport, name);
        if (!(await ctx.store.exists(key))) {
          problems.push(`The screenshot ${name} named for ${JSON.stringify(entry.scenario)} on \`${entry.viewport}\` was not uploaded: take it with browser_take_screenshot on the ${entry.viewport} browser, with no file name, and name the file its answer gives.`);
          continue;
        }
        const path = join(dir, `${entry.viewport}-${name}`);
        await ctx.store.getFile(key, path);
        const problem = await imageProblem(path);
        if (problem !== undefined) problems.push(`The screenshot ${name} on \`${entry.viewport}\` ${problem}.`);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return problems.length === 0 ? undefined : problems.join("\n");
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

// ---------------------------------------------------------------------------------------------
// Failed attempts

/** The attempts of the current QA run that count: after the deploy that last passed, and after an escalated `/resume`. */
async function runAttempts(ctx: CheckQaContext, item: WorkItemRow): Promise<AttemptRow[]> {
  const all = await listAttempts(ctx.db, item.id);
  const deployed = all.filter((attempt) => attempt.state === DEPLOYING_TEST && attempt.role === DEPLOY_ROLE && attempt.outcome === "succeeded").at(-1);
  const since = deployed === undefined ? 0n : BigInt(deployed.id);
  const resetAt = await retriesSince(ctx.db, item.id);
  return all.filter((attempt) => attempt.state === QA && attempt.role === QA_ROLE && BigInt(attempt.id) > since && counts(attempt, resetAt));
}

async function readCheck(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow): Promise<RetryEvidence> {
  const key = qaCheckKey(item.changeId, qaAttemptNumber(attempt));
  const parsed = (await ctx.store.exists(key)) ? QaCheck.safeParse(parseJson(await ctx.store.get(key))) : undefined;
  const reason = attempt.failureReason ?? "error";
  return parsed?.success === true ? parsed.data : { reason, evidence: `The QA attempt failed with \`${reason}\`.` };
}

async function retryOrEscalate(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow): Promise<CheckQaOutcome> {
  const run = await runAttempts(ctx, item);
  const last = await readCheck(ctx, item, attempt);
  const failed = run.filter((row) => row.outcome === "failed");

  if (attempt.failureReason === "login-failed") {
    const logins = failed.filter((row) => row.failureReason === "login-failed").length;
    if (logins >= MAX_QA_LOGINS) {
      const login = `\`/ceh/targets/${ctx.target.name}/qa-login\``;
      return escalate(ctx, item, [
        `The factory escalated \`${item.changeId}\` to the owner: QA's scripted sign-in failed ${String(logins)} times, so no QA session ran.`,
        fence(last.evidence),
        `Check the QA login in ${login} and the sign-in steps (\`qa.login\` in \`targets/${ctx.target.name}/target.yaml\`) against the sign-in page. The page's screenshot is kept in the artifact store under \`qa/${item.changeId}/\`. Then reply \`/resume\`: the change is deployed again, and QA runs.`,
      ], `QA sign-in failed ${String(logins)} times`);
    }
    return retry(ctx, item, attempt, undefined);
  }

  const limit = limitMessage(ctx.qaExplorer, last.reason);
  if (NO_RETRY.includes(last.reason)) {
    const summary = limit !== undefined ? `The QA explorer stopped on a limit. ${limit}` : `The QA attempt failed with \`${last.reason}\`, which is never retried.`;
    return escalate(ctx, item, [`The factory escalated \`${item.changeId}\` to the owner. ${summary}`, "Reply `/resume` to deploy the change again and run QA."], `QA escalated: ${last.reason}`);
  }
  const used = failed.filter((row) => row.failureReason !== "login-failed").length;
  if (used >= MAX_QA_ATTEMPTS) {
    return escalate(ctx, item, [
      `The factory escalated \`${item.changeId}\` to the owner. QA failed ${String(used)} attempts in a row; the last one failed with \`${last.reason}\`. Its evidence:`,
      fence(last.evidence),
      "Reply `/resume` to deploy the change again and run QA.",
    ], `QA escalated after ${String(used)} attempt(s): ${last.reason}`);
  }
  return retry(ctx, item, attempt, last);
}

/** Writes the next attempt's input, from this run's first, with the evidence, and opens it. */
async function retry(ctx: CheckQaContext, item: WorkItemRow, previous: AttemptRow, evidence: RetryEvidence | undefined): Promise<CheckQaOutcome> {
  const input = await readQaInput(ctx.store, previous, item.changeId);
  await openQaAttempt(ctx, item, { target: input.target, changeId: input.changeId, commit: input.commit, web: input.web, issue: input.issue, proposal: input.proposal, specs: input.specs, scenarios: input.scenarios }, evidence);
  return { kind: "retry", workItem: item };
}

// ---------------------------------------------------------------------------------------------
// Accepted reports

async function route(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow): Promise<CheckQaOutcome> {
  const report = QaReport.parse(attempt.result);
  const n = qaAttemptNumber(attempt);
  const input = await readQaInput(ctx.store, attempt, item.changeId);
  const images = await publish(ctx, item, n, report);
  await postReport(ctx, item, attempt, n, input, report, images);

  // A clean run awaits the owner's acceptance, keeping `test`; AwaitAcceptance announces it (add-acceptance-release).
  if (report.verdict === "clean") return { kind: "clean", workItem: await setWorkItemState(ctx.db, item.id, AWAITING_ACCEPTANCE, { from: QA }) };

  const label = classificationOf(attempt) ?? (await classify(ctx, item, attempt, n, report));
  const failures = failedScenarios(report);
  if (label.kind === "spec-ambiguity" || label.kind === "design-flaw") {
    const why = label.kind === "spec-ambiguity" ? "the failure classifier found the spec ambiguous. The owner's answer to this question is needed:" : "the failure classifier found a flaw in the design, which QA does not send back to Design:";
    return escalateReport(ctx, item, n, report, why, label.evidence, label.kind);
  }
  if (label.kind === "infra") {
    const earlier = (await roundAttempts(ctx, item)).filter((row) => row.id !== attempt.id && classificationOf(row)?.kind === "infra");
    if (earlier.length === 0) {
      await ctx.forge.comment(
        item.issueNumber,
        [`QA attempt ${String(n)} of \`${item.changeId}\` found issues, which the failure classifier labelled \`infra\`:`, fence(label.evidence), "The change is deployed to `test` again after a wait, and QA runs again. No task is reopened."].join("\n\n"),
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
  const tasks = await reopenForQa(ctx, workItem, attempt, report, rounds);
  await ctx.forge.comment(
    item.issueNumber,
    [
      `QA round ${String(rounds)} of \`${item.changeId}\` found issues. The failed and blocked scenarios:`,
      failures.length === 0 ? "None; the findings below are blockers or major." : failures.map((entry) => `- ${entry.scenario} on \`${entry.viewport}\`: ${entry.status}`).join("\n"),
      ...findingsBlock(report.findings),
      `The failure classifier labelled the report \`${label.kind}\`:`,
      fence(label.evidence),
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

/** Runs the failure classifier once on the report and stores its label on the QA attempt; `flaky` is `infra`, a failed classifier `bug`. */
async function classify(ctx: CheckQaContext, item: WorkItemRow, qaAttempt: AttemptRow, n: number, report: QaReport): Promise<{ kind: string; evidence: string }> {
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
    label = result.kind === "flaky" ? { kind: "infra", evidence: `Labelled \`flaky\`, which QA counts as \`infra\`: ${result.evidence}` } : result;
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
async function reopenForQa(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow, report: QaReport, round: number): Promise<string[]> {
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
  const ids = qaTasksToReopen(QaReport.parse(attempt.result), await listTasks(ctx.db, item.id));
  const worktree = await ensureWorktree({ repo: options.repo, changeId: item.changeId, branch: item.branch, ...(options.home === undefined ? {} : { home: options.home }) });
  await resetToRemoteHead(worktree, item.branch, item.changeId);
  await commitReopened({ ...ctx, ...(options.committer === undefined ? {} : { committer: options.committer }) }, item, worktree, ids, { trailer: QA_TRAILER, attemptId: attempt.id, message: message(ids) });
  return ids;
}

/**
 * The QA attempt a work item escalated on, when it escalated on an accepted report: in `qa`, with
 * its last QA report labelled `design-flaw` or `spec-ambiguity`, or labelled `bug` over the round
 * limit. A `/resume` of it starts a fix round on that report and needs the owner's text, as after a
 * review (add-qa-explorer, "Commands and resuming"). Undefined otherwise: an escalation on a failed
 * sign-in, a limit, failed attempts or `infra` resumes at Review, and the change is deployed again.
 */
export async function qaEscalation(db: Db, item: WorkItemRow): Promise<AttemptRow | undefined> {
  if (item.state !== "escalated" || item.stoppedIn !== QA) return undefined;
  const last = (await qaAttempts(db, item.id)).at(-1);
  if (last?.outcome !== "succeeded" || !QaReport.safeParse(last.result).success) return undefined;
  const label = classificationOf(last)?.kind;
  return label === "design-flaw" || label === "spec-ambiguity" || (label === "bug" && item.qaRounds > MAX_QA_ROUNDS) ? last : undefined;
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

/** An escalation on an accepted report: the failed scenarios, the findings and the evidence. `/resume` with text starts a fix round on it. */
function escalateReport(ctx: CheckQaContext, item: WorkItemRow, n: number, report: QaReport, why: string, evidence: string, reason: string): Promise<CheckQaOutcome> {
  const failures = failedScenarios(report);
  return escalate(
    ctx,
    item,
    [
      `The factory escalated \`${item.changeId}\` to the owner. QA attempt ${String(n)} found issues, and ${why}`,
      fence(evidence),
      "The failed and blocked scenarios:",
      failures.length === 0 ? "None." : fence(failures.map((entry) => `- ${entry.scenario} on ${entry.viewport}: ${entry.status}${entry.note === "" ? "" : `: ${entry.note}`}`).join("\n")),
      ...findingsBlock(report.findings),
      "No task was reopened. Reply `/resume` followed by what the build roles should change, to start a fix round on this report.",
    ],
    `QA escalated: ${reason}`,
  );
}

function findingsBlock(findings: readonly QaFinding[]): string[] {
  if (findings.length === 0) return [];
  return ["The findings (severity, location: summary):", fence(findings.map((finding) => `- ${finding.severity} ${finding.location}: ${finding.summary}${finding.scenario === null ? "" : ` (${finding.scenario})`}`).join("\n"))];
}

// ---------------------------------------------------------------------------------------------
// Publishing

/**
 * Copies the screenshots the report names, and no other, to `qa-evidence/<folder>/<viewport>-<k>.png`
 * under a random folder; a repeated CheckQA reuses the folder `published.json` records and copies
 * the files again, since the worker can only write there. Returns
 * each one's URL, by viewport and browser name.
 */
async function publish(ctx: CheckQaContext, item: WorkItemRow, n: number, report: QaReport): Promise<Map<string, string>> {
  const key = qaPublishedKey(item.changeId, n);
  const recorded = (await ctx.store.exists(key)) ? QaPublished.safeParse(parseJson(await ctx.store.get(key))) : undefined;
  let published: QaPublished;
  if (recorded?.success === true) {
    published = recorded.data;
  } else {
    const folder = (ctx.randomFolder ?? (() => randomBytes(16).toString("hex")))();
    const files: QaPublished["files"] = [];
    const counters = new Map<string, number>();
    for (const entry of report.scenarios) {
      for (const name of entry.screenshots) {
        if (files.some((file) => file.viewport === entry.viewport && file.name === name)) continue;
        const k = (counters.get(entry.viewport) ?? 0) + 1;
        counters.set(entry.viewport, k);
        files.push({ viewport: entry.viewport, name, file: `${entry.viewport}-${String(k)}.png` });
      }
    }
    published = { folder, files };
    // Recorded first, so a repeat copies into the same folder.
    await ctx.store.put(key, `${JSON.stringify(published, null, 2)}\n`);
  }
  const dir = join(ctx.home, "qa-publish", String(n));
  await mkdir(dir, { recursive: true });
  const urls = new Map<string, string>();
  try {
    for (const file of published.files) {
      // Copied every time: the worker may only write under qa-evidence/, so it cannot ask whether a
      // file is there (S3 refuses the HEAD), and a repeat writes the same bytes to the same key.
      const path = join(dir, file.file);
      await ctx.store.getFile(qaScreenshotKey(item.changeId, n, file.viewport, file.name), path);
      await ctx.store.putFile(qaEvidenceKey(published.folder, file.file), path);
      urls.set(`${file.viewport}/${file.name}`, `${ctx.evidenceUrl.replace(/\/+$/, "")}/${published.folder}/${file.file}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return urls;
}

/** The marker that ties a posted report to its QA attempt, so a repeated CheckQA posts it once. */
export function qaMarker(attemptId: string): string {
  return `<!-- factory-qa: ${attemptId} -->`;
}

/** Posts the report on the pull request, unless a comment with its marker is there already. */
async function postReport(ctx: CheckQaContext, item: WorkItemRow, attempt: AttemptRow, n: number, input: QaInput, report: QaReport, images: Map<string, string>): Promise<void> {
  const pr = await ctx.forge.findPullRequest(item.branch);
  if (pr === undefined) return;
  const marker = qaMarker(attempt.id);
  if ((await ctx.forge.listComments(pr.number)).some((comment) => comment.body.includes(marker))) return;
  await ctx.forge.comment(pr.number, reportBody(ctx, item, n, input, report, images, marker));
}

/** A cell's text: the title as a table cell, with no pipe or line break. */
function cell(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("|", "\\|");
}

/** The report as a pull request comment: a table of scenarios by viewport, the notes and findings fenced, then the screenshots. */
export function reportBody(ctx: Pick<CheckQaContext, "target">, item: WorkItemRow, n: number, input: QaInput, report: QaReport, images: Map<string, string>, marker: string): string {
  const viewports = ctx.target.qa.viewports;
  const status = (scenario: string, viewport: string) => {
    const entry = report.scenarios.find((other) => other.scenario === scenario && other.viewport === viewport);
    const text = STATUS_CELL[entry?.status ?? ""] ?? "";
    return entry === undefined || entry.skipReason === null ? text : `${text}: ${SKIP_CELL[entry.skipReason]}`;
  };
  const table = [`| Scenario | ${viewports.join(" | ")} |`, `| --- | ${viewports.map(() => "---").join(" | ")} |`, ...input.scenarios.map((scenario) => `| ${cell(scenario)} | ${viewports.map((viewport) => status(scenario, viewport)).join(" | ")} |`)];
  const notes = report.scenarios.filter((entry) => entry.note.trim() !== "").map((entry) => `- ${entry.scenario} on ${entry.viewport} (${entry.status}): ${entry.note}`);
  const shots = report.scenarios.flatMap((entry) =>
    entry.screenshots.flatMap((name) => {
      const url = images.get(`${entry.viewport}/${name}`);
      return url === undefined ? [] : [`**${entry.viewport}**, ${cell(entry.scenario)} (${entry.status}):\n\n![${entry.viewport} screenshot](${url})`];
    }),
  );
  return [
    `## QA of \`${item.changeId}\`: ${report.verdict}`,
    `QA attempt ${String(n)}, on \`test\` at ${ctx.target.environments.test.web}, commit ${input.commit}.`,
    table.join("\n"),
    ...(notes.length === 0 ? [] : ["The QA explorer's notes, as it wrote them:", fence(notes.join("\n"))]),
    ...(report.findings.length === 0 ? ["No findings."] : findingsBlock(report.findings)),
    ...(shots.length === 0 ? [] : ["### Screenshots", ...[...new Set(shots)]]),
    marker,
  ].join("\n\n");
}
