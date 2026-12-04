/**
 * The failure classifier's prompt (add-build-roles design.md, "The failure classifier"): the
 * failed gates' result, the task and the changed paths. The gate result and the paths come from
 * agent-written code, so both are fenced as untrusted data; the task comes from the validated plan.
 *
 * Its review variant (add-reviewer) labels a `changes-requested` review instead: the findings,
 * fenced, and the review overlay, which states the precedence of the labels.
 */
import type { CodeReviewFinding, GatesResult } from "@ceh/factory-artifacts";
import { overlay, renderFindings, untrusted } from "./prompt.ts";

export interface ClassifierInput {
  changeId: string;
  task: { id: string; title: string; scenarios: readonly string[] };
  /** The failed `gates.json`. */
  gates: GatesResult;
  /** The paths the attempt changed, from its diff check. */
  changedPaths: readonly string[];
}

/** A `changes-requested` review to label. */
export interface ReviewClassifierInput {
  changeId: string;
  review: { round: number; findings: readonly CodeReviewFinding[] };
}

export function renderClassifierPrompt(input: ClassifierInput | ReviewClassifierInput): string {
  if ("review" in input) return renderReviewClassifierPrompt(input);
  const { changeId, task, gates, changedPaths } = input;
  const failed = gates.checks.filter((check) => !check.passed).map((check) => check.name);
  const sections = [
    `# Failed gates: ${changeId}, task ${task.id}`,
    `The ${gates.mode} gates failed for task ${task.id} of the change \`${changeId}\`. Failed checks: ${failed.length > 0 ? failed.join(", ") : "none reported"}.`,
    "## Task",
    [`Task ${task.id}: ${task.title}`, "", "Scenarios this task makes pass:", ...task.scenarios.map((title) => `- ${title}`)].join("\n"),
    "## Changed paths",
    changedPaths.length === 0 ? "The attempt changed no paths." : untrusted("list of changed paths", changedPaths.join("\n"), "changed-paths", "evidence about the failure"),
    "## Gate result",
    untrusted("gate result", JSON.stringify(gates, null, 2), "gates-result", "evidence about the failure"),
    "Classify the failure and return your result.",
  ];
  return `${sections.join("\n\n")}\n`;
}

function renderReviewClassifierPrompt(input: ReviewClassifierInput): string {
  const { changeId, review } = input;
  const sections = [
    `# Review requested changes: ${changeId}, round ${String(review.round)}`,
    `The reviewer requested changes to the change \`${changeId}\` as built, in review round ${String(review.round)}.`,
    overlay("classify-review"),
    "## Findings",
    untrusted("list of review findings", renderFindings(review.findings), "review-findings", "evidence about the change"),
    "Label the review with one kind and return your result.",
  ];
  return `${sections.join("\n\n")}\n`;
}
