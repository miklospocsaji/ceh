/**
 * How a QA run goes on after a session (add-qa-skip-check design, decisions 2, 4 and 6 to 9).
 * `advance` is pure: it reads only its arguments, so a CheckQA that runs twice on one attempt gets
 * the same answer. CheckQA passes what the session left, with the screenshots' problems, and then
 * records the attempt, writes the next input or ends the run, as the answer says.
 */
import { isQaScreenshotName, qaVerdict, type QaBatch, type QaProgress, type QaReport, type QaRunCheck, type QaRunReport, type QaVerdict, type QaViewport } from "@ceh/factory-artifacts";
import type { FailureReason } from "@ceh/factory-ledger";
import { batchOf, packBatches } from "./qa-plan.ts";
import { MAX_QA_ATTEMPTS, MAX_QA_LOGINS, QA_BATCH_SCENARIOS, QA_EXTRA_SESSIONS } from "./qa-run.ts";

type QaEntry = QaReport["scenarios"][number];
type QaFailure = { reason: FailureReason; evidence: string };

/** A screenshot a report names that cannot be published. `problem` reads after the name, as in "was not uploaded". */
export interface QaScreenshotProblem {
  viewport: QaViewport;
  name: string;
  problem: string;
}

/** A session that ended: the report it left, or why it left none. `attempt` is the QA attempt's number. */
export type QaSession = { attempt: number; report: QaReport; screenshotProblems: readonly QaScreenshotProblem[] } | { attempt: number; failure: QaFailure };

/**
 * Why a run ends with no verdict: the wrong auth mode, the second failed sign-in in a row, the
 * third failed session in a row, or the session limit.
 */
export type QaEscalationReason = "auth-mode-mismatch" | "login-failed" | "failed-sessions" | "session-limit";

export interface QaAdvance {
  /** The run after the session. */
  progress: QaProgress;
  /** Why the session's attempt is recorded as failed; undefined when it succeeded. */
  failure?: QaFailure;
  /**
   * What comes next: another session, with the failure's evidence for it (after a failed sign-in
   * none: the session before it still has its own); the run's end with its verdict; or its end with
   * none.
   */
  next: { kind: "session"; batch: QaBatch; evidence?: QaFailure } | { kind: "verdict"; verdict: QaVerdict } | { kind: "escalate"; reason: QaEscalationReason };
}

/** The run after `session`, which was given `batch`, and what comes next. */
export function advance(progress: QaProgress, batch: QaBatch, session: QaSession): QaAdvance {
  const judged = "report" in session ? judge(progress, batch, session) : { checks: progress.checks, findings: progress.findings, failure: session.failure, allBlocked: false };
  const { failure } = judged;
  const after: QaProgress = {
    ...progress,
    checks: judged.checks,
    findings: judged.findings,
    sessions: [...progress.sessions, { attempt: session.attempt, failure: failure?.reason ?? null }],
  };
  const end = ending(after, failure, judged.allBlocked);
  if (end !== undefined) return { progress: after, ...(failure === undefined ? {} : { failure }), next: end };

  const given = batch.map((scenario) => scenario.scenario);
  if (failure === undefined) {
    const { batch: next, queue } = nextBatch(after);
    return { progress: { ...after, queue }, next: { kind: "session", batch: next } };
  }
  if (failure.reason === "login-failed") return { progress: after, failure, next: { kind: "session", batch: batchOf(after, given) } };
  const split = (failure.reason === "max-turns" || failure.reason === "budget") && given.length > 1;
  const half = split ? Math.ceil(given.length / 2) : given.length;
  return {
    progress: split ? { ...after, queue: [given.slice(half), ...after.queue] } : after,
    failure,
    next: { kind: "session", batch: batchOf(after, given.slice(0, half)), evidence: failure },
  };
}

/** The next batch with a check to give; when none is left, the checks still open, packed again. */
function nextBatch(progress: QaProgress): { batch: QaBatch; queue: string[][] } {
  for (const [index, titles] of progress.queue.entries()) {
    const batch = batchOf(progress, titles);
    if (batch.length > 0) return { batch, queue: progress.queue.slice(index + 1) };
  }
  const open = new Set(openChecks(progress).map((check) => check.scenario));
  const [first = [], ...rest] = packBatches(progress.plan.browser.filter((scenario) => open.has(scenario.scenario)), QA_BATCH_SCENARIOS).map((packed) => packed.map((scenario) => scenario.scenario));
  return { batch: batchOf(progress, first), queue: rest };
}

/** How the run ends after its last session, in decision 7's order of precedence; undefined when it goes on. */
function ending(progress: QaProgress, failure: QaFailure | undefined, allBlocked: boolean): Exclude<QaAdvance["next"], { kind: "session" }> | undefined {
  if (failure?.reason === "auth-mode-mismatch") return { kind: "escalate", reason: "auth-mode-mismatch" };
  if (failure?.reason === "login-failed" && failedSignInsInARow(progress) >= MAX_QA_LOGINS) return { kind: "escalate", reason: "login-failed" };
  // A failed task of a run with nothing to check has no result to end it with, so it is tried again.
  const verdict = qaVerdict(progress);
  if (failure === undefined && verdict !== undefined && (allBlocked || openChecks(progress).length === 0)) return { kind: "verdict", verdict };

  const reason = failedInARow(progress) >= MAX_QA_ATTEMPTS ? "failed-sessions" : countedSessions(progress).length >= sessionLimit(progress) ? "session-limit" : undefined;
  if (reason === undefined) return undefined;
  // A known defect goes to its fix round; checks that are only blocked do not end a run at a limit.
  const defect = progress.checks.some((check) => check.status === "fail") || progress.findings.some((finding) => finding.severity !== "minor");
  return defect ? { kind: "verdict", verdict: "issues" } : { kind: "escalate", reason };
}

/** The checks no session has settled. */
export function openChecks(progress: Pick<QaProgress, "checks">): QaRunCheck[] {
  return progress.checks.filter((check) => !check.settled);
}

/** The sessions that count toward the limits: a failed sign-in ran none. */
function countedSessions(progress: Pick<QaProgress, "sessions">): QaProgress["sessions"] {
  return progress.sessions.filter((session) => session.failure !== "login-failed");
}

/** The most sessions a run may have, failed sign-ins aside. */
export function sessionLimit(progress: Pick<QaProgress, "plan">): number {
  return progress.plan.batches + QA_EXTRA_SESSIONS;
}

/** The failed sessions since the last one that succeeded; a failed sign-in neither counts nor ends the row. */
export function failedInARow(progress: Pick<QaProgress, "sessions">): number {
  const sessions = countedSessions(progress);
  return sessions.length - 1 - sessions.findLastIndex((session) => session.failure === null);
}

/**
 * The failed sign-ins since the last session that got past its own (fix-qa-run-gaps, decision 5). A
 * task without an outcome may have died before its sign-in: it neither counts nor ends the row.
 */
export function failedSignInsInARow(progress: Pick<QaProgress, "sessions">): number {
  const signedIn = progress.sessions.findLastIndex((session) => session.failure !== "login-failed" && session.failure !== "no-outcome");
  return progress.sessions.slice(signedIn + 1).filter((session) => session.failure === "login-failed").length;
}

/** The run's report so far, the result of a QA attempt that succeeded. */
export function qaRunReport(progress: QaProgress, commit: string): QaRunReport {
  return { commit, checks: progress.checks, covered: progress.plan.covered, untested: progress.plan.untested, findings: progress.findings };
}

// ---------------------------------------------------------------------------------------------
// Judging a report

interface Judged {
  checks: QaRunCheck[];
  findings: QaProgress["findings"];
  failure?: QaFailure;
  /** The session was given checks and reported every one `blocked`. */
  allBlocked: boolean;
}

/**
 * Merges a report into the run, check by check (decision 9). It is refused whole only when it has a
 * result for a scenario the session was not given, or a finding on one the change does not have.
 */
function judge(progress: QaProgress, batch: QaBatch, session: Extract<QaSession, { report: unknown }>): Judged {
  const { report, attempt } = session;
  const unknown = unknownScenarios(progress, batch, report);
  if (unknown !== undefined) return { checks: progress.checks, findings: progress.findings, failure: { reason: "invalid-result", evidence: unknown }, allBlocked: false };

  const isGiven = (check: QaRunCheck) => batch.some((scenario) => scenario.scenario === check.scenario && scenario.viewports.includes(check.viewport));
  const merged = progress.checks.map((check): QaRunCheck => {
    const entries = report.scenarios.filter((entry) => entry.scenario === check.scenario && entry.viewport === check.viewport);
    if (isGiven(check)) return result(check, entries, attempt, session.screenshotProblems);
    // Of a check the session was not given only a failure counts: a defect is never lost.
    const fail = check.status === "fail" ? undefined : entries.find((entry) => entry.status === "fail");
    return fail === undefined ? check : result(check, [fail], attempt, session.screenshotProblems);
  });
  const checks = settleSkips(merged);
  const findings = [...progress.findings];
  for (const finding of report.findings) if (!findings.some((known) => sameFinding(known, finding))) findings.push(finding);

  const given = checks.filter(isGiven);
  const settled = checks.some((check, index) => check.settled && progress.checks[index]?.settled === false);
  const newFail = checks.some((check, index) => check.status === "fail" && progress.checks[index]?.status !== "fail");
  const defect = report.findings.some((finding) => finding.severity !== "minor");
  // An empty batch has nothing to settle: its session did all of its task.
  if (given.length === 0 || settled || newFail || defect) return { checks, findings, allBlocked: given.length > 0 && given.every((check) => check.status === "blocked") };
  const evidence = [
    `The session settled none of its ${String(given.length)} checks and reported no blocker or major finding. What it left open:`,
    ...given.map((check) => `- ${JSON.stringify(check.scenario)} on \`${check.viewport}\`: ${check.status ?? "unchecked"}. ${check.note}`.trimEnd()),
  ].join("\n");
  return { checks, findings, failure: { reason: "no-progress", evidence }, allBlocked: false };
}

/** The titles that refuse a report whole, as evidence for the next session; undefined when there are none. */
function unknownScenarios(progress: QaProgress, batch: QaBatch, report: QaReport): string | undefined {
  const given = new Set(batch.map((scenario) => scenario.scenario));
  const change = new Set([...progress.plan.browser.map((scenario) => scenario.scenario), ...progress.plan.covered]);
  const results = new Set(report.scenarios.map((entry) => entry.scenario).filter((title) => !given.has(title)));
  const findings = new Set(report.findings.flatMap(({ scenario }) => (scenario === null || change.has(scenario) ? [] : [scenario])));
  if (results.size === 0 && findings.size === 0) return undefined;
  return [
    ...[...results].map((title) => `The report has a result for ${JSON.stringify(title)}, which is not a scenario this session was given. Use the titles it was given exactly.`),
    ...[...findings].map((title) => `A finding names the scenario ${JSON.stringify(title)}, which the change does not have. Use the exact title of one of its scenarios, or null.`),
  ].join("\n");
}

/** A check after a session that was given it, or that failed it unasked. Skips are settled later, by `settleSkips`. */
function result(check: QaRunCheck, entries: readonly QaEntry[], attempt: number, screenshotProblems: readonly QaScreenshotProblem[]): QaRunCheck {
  const [entry, ...others] = entries;
  if (entry === undefined) {
    // What an earlier session said of it is worth more to the next one.
    if (check.status !== null) return check;
    return { ...check, status: "unchecked", note: "The session left it out of its report.", attempt };
  }
  if (others.length > 0) {
    const said = entries.map((each) => `${each.status}: ${each.note.trim() || "no note"}`).join(" / ");
    return { ...check, settled: false, status: "unchecked", skipReason: null, note: `The report names it more than once, so none counts. ${said}`, steps: [], screenshots: [], attempt };
  }

  const names = [...new Set(entry.screenshots)];
  const problems = names.flatMap((name) => {
    const problem = isQaScreenshotName(name) ? screenshotProblems.find((known) => known.viewport === entry.viewport && known.name === name)?.problem : "is not a plain .png file name";
    return problem === undefined ? [] : [{ name, problem }];
  });
  const noNote = entry.note.trim() === "";
  const reasons: string[] = [];
  let { skipReason } = entry;
  if (entry.status === "pass") {
    if (noNote) reasons.push("a pass with no note of what was seen");
    if (skipReason !== null) reasons.push(`a pass with the skip reason ${skipReason}`);
    for (const { name, problem } of problems) reasons.push(`the screenshot ${name} ${problem}`);
  } else if (entry.status === "skipped" && (noNote || skipReason === null)) {
    reasons.push(skipReason === null ? "a skip with no skip reason" : `a skip as ${skipReason} with no note that says why`);
    // `settleSkips` takes a skip with a reason as one that counts.
    skipReason = null;
  }
  return {
    ...check,
    settled: entry.status === "fail" || entry.status === "blocked" || (entry.status === "pass" && reasons.length === 0),
    status: entry.status,
    skipReason,
    note: reasons.length === 0 ? entry.note : `${entry.note.trim()} (Does not count: ${reasons.join("; ")}.)`.trim(),
    steps: entry.steps,
    screenshots: names.filter((name) => !problems.some((bad) => bad.name === name)),
    attempt,
    skips: check.skips + (entry.status === "skipped" && reasons.length === 0 ? 1 : 0),
  };
}

/**
 * Settles or opens every skip from the whole run (decision 8), so one that was settled opens again
 * when a later session checks the scenario on another viewport. Checked there, only `other-viewport`
 * settles it, at once. Otherwise the second skip does, or the first as `missing-tool`, since every
 * session of a run has the same tools (add-qa-swipes, decision 5).
 */
function settleSkips(checks: readonly QaRunCheck[]): QaRunCheck[] {
  return checks.map((check) => {
    if (check.status !== "skipped") return check;
    const elsewhere = checks.some((other) => other.scenario === check.scenario && other.viewport !== check.viewport && other.settled && (other.status === "pass" || other.status === "fail"));
    return { ...check, settled: check.skipReason !== null && (elsewhere ? check.skipReason === "other-viewport" : check.skipReason === "missing-tool" || check.skips >= 2) };
  });
}

function sameFinding(a: QaProgress["findings"][number], b: QaProgress["findings"][number]): boolean {
  return a.severity === b.severity && a.location === b.location && a.summary === b.summary && a.scenario === b.scenario;
}
