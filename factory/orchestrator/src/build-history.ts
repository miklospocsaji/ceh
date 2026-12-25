/**
 * What a task's build attempts add up to: a pure fold over the ledger's attempts, with no database
 * and no store, from which `decide` in `step.ts` picks the next build. A repeated Step gives the
 * same answer.
 *
 * A **return** (add-test-defect-route) is a task that goes back to its test author because its tests
 * were wrong. Once the corrected tests are committed, the last session's patch is checked on them.
 */
import { GatesResult } from "@ceh/factory-artifacts";
import type { AttemptRow } from "@ceh/factory-ledger";
import type { RetryEvidence } from "@ceh/factory-roles";
import { classificationOf, failedChecks } from "./design-flaw.ts";

/** Test author attempts per task before the work item escalates. */
export const MAX_TEST_AUTHOR_ATTEMPTS = 3;
/** Implementer sessions per task before the work item escalates. */
export const MAX_IMPLEMENTER_ATTEMPTS = 3;
/** `infra` failures per task: the first two wait and build again, the third escalates. */
export const MAX_INFRA_FAILURES = 3;

/**
 * How often a task goes back to its test author for a `test-defect` (add-test-defect-route), counted
 * since its plan, its reopening or the `/resume` of an escalation: the next one escalates.
 */
export const MAX_TEST_RETURNS = 2;

/** The names of the two build roles. */
export interface BuildRoleNames {
  testAuthor: string;
  implementer: string;
}

/**
 * How the next implementer build runs:
 * - `session`: an implementer session.
 * - `rerun`: the gates only, on the last session's patch, after the task's first `flaky`.
 * - `recheck`: the gates only, on the last session's patch, on tests its test author corrected.
 */
export type BuildMode = "session" | "rerun" | "recheck";

export interface History {
  /** The test author's tests are committed, and not sent back since. */
  tested: boolean;
  testFailures: number;
  /** The test author's last failed attempt: an escalation on its attempts quotes its notes. */
  testFailure: AttemptRow | undefined;
  sessions: number;
  infra: number;
  /** The evidence for the next attempt of the current role. */
  evidence: RetryEvidence | undefined;
  /** The last failure's label, `infra` asking for a wait. */
  last: { kind: string; evidence: string; attempt: AttemptRow } | undefined;
  mode: BuildMode;
  /** The session attempt whose patch a gates-only run applies. */
  session: AttemptRow | undefined;
  /** For `rerun`: the run it repeats, on the same base and to compare its failures with. */
  rerunOf: AttemptRow | undefined;
  flakyUsed: boolean;
  /** How often the task went back to its test author for a `test-defect` in this count. */
  returns: number;
  /**
   * What the task was last sent back with: the attempt labelled `test-defect`, and the session whose
   * patch and notes it had. Set until that patch has been checked on the corrected tests.
   */
  returned: { attempt: AttemptRow; session: AttemptRow } | undefined;
  /** The test author's last passed attempt, whose tests are committed. */
  testPassed: AttemptRow | undefined;
  /** The implementer's last session, whatever came of it and in any count: an escalation quotes its notes. */
  lastSession: AttemptRow | undefined;
}

/**
 * Folds a task's attempts, in order, into its history (add-test-defect-route design, decision 2).
 * `resetAt` is the latest `/resume` that met the work item escalated: the counts start again there,
 * while what is committed, the evidence and an unfinished return stay. `tested` says that the
 * task's tests are committed before the first attempt.
 */
export function replay(roles: BuildRoleNames, attempts: readonly AttemptRow[], resetAt: Date | undefined, tested = false): History {
  const h: History = {
    tested,
    testFailures: 0,
    testFailure: undefined,
    sessions: 0,
    infra: 0,
    evidence: undefined,
    last: undefined,
    mode: "session",
    session: undefined,
    rerunOf: undefined,
    flakyUsed: false,
    returns: 0,
    returned: undefined,
    testPassed: undefined,
    lastSession: undefined,
  };
  const reset = () => {
    Object.assign(h, { testFailures: 0, testFailure: undefined, sessions: 0, infra: 0, last: undefined, flakyUsed: false, returns: 0, rerunOf: undefined });
    // The last patch still waits to be checked on the corrected tests: that comes first.
    h.mode = h.returned !== undefined && h.tested ? "recheck" : "session";
    h.session = h.returned?.session;
  };
  let resetDone = resetAt === undefined;
  for (const attempt of attempts) {
    if (attempt.role !== roles.testAuthor && attempt.role !== roles.implementer) continue;
    if (attempt.outcome === "aborted") continue;
    if (!resetDone && resetAt !== undefined && attempt.startedAt > resetAt) {
      reset();
      resetDone = true;
    }
    const label = classificationOf(attempt);
    h.last = label === undefined ? undefined : { ...label, attempt };
    if (attempt.role === roles.implementer && h.mode === "session") h.lastSession = attempt;
    if (attempt.outcome === "succeeded") {
      // Only the test author gets here: a passed implementer ticked the task.
      Object.assign(h, { tested: true, testPassed: attempt, evidence: undefined, mode: h.returned === undefined ? "session" : "recheck" });
      continue;
    }
    if (label?.kind === "infra") {
      h.infra += 1;
      continue;
    }
    if (attempt.role === roles.testAuthor) {
      h.testFailures += 1;
      h.testFailure = attempt;
      h.evidence = evidenceOf(attempt, label);
      continue;
    }
    if (h.mode === "session") {
      h.sessions += 1;
      h.session = attempt;
    }
    if (label?.kind === "test-defect" && h.session !== undefined) {
      // Both roles' attempts count again; the `infra` count and the one re-run do not.
      Object.assign(h, { returns: h.returns + 1, returned: { attempt, session: h.session }, tested: false, testFailures: 0, testFailure: undefined, sessions: 0, evidence: undefined, mode: "session", rerunOf: undefined });
      continue;
    }
    if (label?.kind === "flaky" && !h.flakyUsed && h.session !== undefined) {
      Object.assign(h, { flakyUsed: true, mode: "rerun", rerunOf: attempt });
      continue;
    }
    if (label?.kind === "flaky") h.flakyUsed = true;
    Object.assign(h, { mode: "session", rerunOf: undefined, returned: undefined, evidence: evidenceOf(attempt, label) });
  }
  if (!resetDone) reset();
  return h;
}

/**
 * What failed in both of two gates results (decision 10): a test, a missing scenario or, for a
 * check that lists neither, the check itself. Output, order and timings are not compared.
 */
export function repeatedFailures(before: unknown, now: unknown): string[] {
  const earlier = new Set(failures(before));
  return failures(now).filter((failure) => earlier.has(failure));
}

function failures(gates: unknown): string[] {
  const parsed = GatesResult.safeParse(gates);
  if (!parsed.success) return [];
  const found = parsed.data.checks
    .filter((check) => !check.passed)
    .flatMap((check) => {
      const tests = (check.tests ?? []).map((test) => `check \`${check.name}\`: ${test.file}${test.name === "" ? " (the file did not load)" : ` > ${test.name}`}`);
      const missing = (check.missing ?? []).map((title) => `check \`${check.name}\`: no test for the scenario "${title}"`);
      const listed = [...tests, ...missing];
      return listed.length === 0 ? [`check \`${check.name}\``] : listed;
    });
  return [...new Set(found)];
}

/** A failed attempt's evidence for the role's next attempt: the failed checks, then the label's evidence. */
export function evidenceOf(attempt: AttemptRow, label: { kind: string; evidence: string } | undefined): RetryEvidence {
  const checks = failedChecks(attempt.gates);
  const parts = [
    ...(checks === "" ? [] : [checks]),
    ...(label === undefined || label.evidence === "" ? [] : [label.kind === "bug" ? label.evidence : `The failure classifier labelled the failure \`${label.kind}\`: ${label.evidence}`]),
  ];
  return { reason: attempt.failureReason ?? "error", evidence: parts.length === 0 ? `The attempt failed with \`${attempt.failureReason ?? "error"}\`.` : parts.join("\n\n") };
}
