/**
 * The design-flaw path (add-build-loop spec, "Design flaws send the change back to Design"): a
 * build attempt the failure classifier labelled `design-flaw` sends the work item back to Design.
 * Design and Plan find that attempt in the ledger, so a retried task re-derives it: Design puts its
 * evidence in the architect's first prompt, and both count their attempts from it. A review the
 * classifier labelled `design-flaw` (add-reviewer) does the same, with the review's findings as
 * the evidence.
 */
import { CodeReviewResult, type ClassificationResult } from "@ceh/factory-artifacts";
import { listAttempts, type AttemptRow, type Db } from "@ceh/factory-ledger";
import { renderFindings, type RetryEvidence } from "@ceh/factory-roles";
import { fence } from "./evidence.ts";

export interface DesignFlaw {
  /** The failed build attempt, or the review attempt, the classifier labelled. */
  attempt: AttemptRow;
  /** For the architect's first attempt after the flaw. */
  evidence: RetryEvidence;
}

/** A classification as the ledger stores it; anything else reads as none. */
export function classificationOf(attempt: AttemptRow): { kind: string; evidence: string } | undefined {
  const value = attempt.classification as { kind?: unknown; evidence?: unknown } | null;
  if (typeof value !== "object" || value === null || typeof value.kind !== "string") return undefined;
  return { kind: value.kind, evidence: typeof value.evidence === "string" ? value.evidence : "" };
}

/**
 * A label for something other than a failed green gate (add-test-defect-route, decision 11): one
 * schema serves the classifier's four prompts, so `test-defect` can come back for a review, a QA
 * report or a deploy, which it does not fit. There it counts as `bug`, and the evidence says so.
 */
export function gateLabelOnly(label: ClassificationResult): ClassificationResult {
  if (label.kind !== "test-defect") return label;
  return { kind: "bug", evidence: `Labelled \`test-defect\`, which fits only a failed green gate, so it counts as \`bug\`: ${label.evidence}` };
}

/** The failed checks of a stored gates result, each with its output, fenced; "" when none failed. */
export function failedChecks(gates: unknown): string {
  const checks = (gates as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return "";
  return (checks as { name?: unknown; passed?: unknown; exitCode?: unknown; output?: unknown }[])
    .filter((check) => check.passed === false)
    .map((check) => {
      const exit = typeof check.exitCode === "number" ? ` (exit ${String(check.exitCode)})` : "";
      const output = typeof check.output === "string" && check.output !== "" ? `\n\n${fence(check.output)}` : "";
      return `Check \`${String(check.name)}\` failed${exit}.${output}`;
    })
    .join("\n\n");
}

/**
 * The work item's design flaw that has not been planned for yet: the latest build or review
 * attempt labelled `design-flaw`, if no plan succeeded after it.
 */
export async function pendingDesignFlaw(db: Db, workItemId: string): Promise<DesignFlaw | undefined> {
  const attempts = await listAttempts(db, workItemId);
  const flawed = attempts.filter((attempt) => classificationOf(attempt)?.kind === "design-flaw").at(-1);
  if (flawed === undefined) return undefined;
  if (attempts.some((attempt) => attempt.state === "plan" && attempt.outcome === "succeeded" && BigInt(attempt.id) > BigInt(flawed.id))) return undefined;
  if (flawed.state === "review") {
    const findings = CodeReviewResult.safeParse(flawed.result);
    const evidence = [
      "The review of the change as built found a flaw in the design, and the failure classifier agreed:",
      classificationOf(flawed)?.evidence ?? "",
      ...(findings.success ? ["The review's findings (severity, kind, task, location: summary):", fence(renderFindings(findings.data.findings))] : []),
      "Revise the design so the reopened tasks can be built.",
    ].join("\n\n");
    return { attempt: flawed, evidence: { reason: "design-flaw", evidence } };
  }
  const checks = failedChecks(flawed.gates);
  const evidence = [
    `Task ${flawed.taskId ?? "?"} failed its green gates, and the failure classifier found a flaw in the design:`,
    classificationOf(flawed)?.evidence ?? "",
    ...(checks === "" ? [] : ["The failed checks:", checks]),
    "Revise the design so the task can be built.",
  ].join("\n\n");
  return { attempt: flawed, evidence: { reason: "design-flaw", evidence } };
}

/** The id of the latest design-flaw attempt, or 0: Design and Plan count their attempts after it. */
export async function lastDesignFlawId(db: Db, workItemId: string): Promise<bigint> {
  const flawed = (await listAttempts(db, workItemId)).filter((attempt) => classificationOf(attempt)?.kind === "design-flaw").at(-1);
  return flawed === undefined ? 0n : BigInt(flawed.id);
}
