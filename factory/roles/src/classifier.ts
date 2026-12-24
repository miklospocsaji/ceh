/**
 * The failure classifier's prompt (add-build-roles design.md, "The failure classifier"): the
 * failed gates' result, the task and the changed paths. The gate result and the paths come from
 * agent-written code, so both are fenced as untrusted data; the task comes from the validated plan.
 *
 * Since add-test-defect-route the gate's prompt also holds the implementer's notes, fenced, and,
 * for gates that ran with no session, what ran again: the same patch after `flaky`, with the
 * failures that repeated, or the patch on corrected tests, with the test author's notes.
 *
 * Its review variant (add-reviewer) labels a `changes-requested` review instead: the findings,
 * fenced, and the review overlay, which states the precedence of the labels.
 *
 * Its deploy variant (add-test-deploy) labels a failed test deploy: the step that failed and the
 * deploy's commit outside the fence, the end of the step's log inside it, and the deploy overlay.
 *
 * Its QA variant (add-qa-explorer) labels a QA report with the verdict `issues`: the failed and
 * blocked scenarios' titles, viewports and statuses outside the fence (they come from the approved
 * delta specs), the QA explorer's notes and findings inside it, and the QA overlay.
 */
import type { CodeReviewFinding, GatesResult, QaFailedScenario, QaFinding } from "@ceh/factory-artifacts";
import { overlay, renderFindings, untrusted } from "./prompt.ts";

export interface ClassifierInput {
  changeId: string;
  task: { id: string; title: string; scenarios: readonly string[] };
  /** The failed `gates.json`. */
  gates: GatesResult;
  /** The paths the attempt changed, from its diff check. */
  changedPaths: readonly string[];
  /** The notes of the implementer whose patch the gates ran on; none, or blank, for no section. */
  notes?: string;
  /** Set when the gates ran with no session. */
  ranAgain?: RanAgain;
}

/**
 * What the failed gates ran on, when no session ran before them:
 * - `same-patch`: the patch of an earlier session, after `flaky`; `repeated` lists the failures of
 *   the run before it that failed again, empty for none.
 * - `corrected-tests`: the last patch, after the test author ran on tests labelled `test-defect`.
 */
export type RanAgain = { kind: "same-patch"; repeated: readonly string[] } | { kind: "corrected-tests"; testAuthorNotes: string };

/** A `changes-requested` review to label. */
export interface ReviewClassifierInput {
  changeId: string;
  review: { round: number; findings: readonly CodeReviewFinding[] };
}

/** The step of a test deploy that failed. */
export type DeployStep = "synth" | "deploy" | "smoke";

/** A failed test deploy to label. */
export interface DeployClassifierInput {
  changeId: string;
  deploy: { step: DeployStep; n: number; commit: string; log: string };
}

/** A QA report with the verdict `issues`, to label. */
export type { QaFailedScenario };

export interface QaClassifierInput {
  changeId: string;
  qa: { attempt: number; scenarios: readonly QaFailedScenario[]; findings: readonly QaFinding[] };
}

export function renderClassifierPrompt(input: ClassifierInput | ReviewClassifierInput | DeployClassifierInput | QaClassifierInput): string {
  if ("review" in input) return renderReviewClassifierPrompt(input);
  if ("qa" in input) return renderQaClassifierPrompt(input);
  if ("deploy" in input) return renderDeployClassifierPrompt(input);
  const { changeId, task, gates, changedPaths, notes, ranAgain } = input;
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
    ...(ranAgain === undefined ? [] : ranAgainSections(ranAgain)),
    ...(notes === undefined || notes.trim() === ""
      ? []
      : [
          "## The implementer's notes",
          "What the implementer wrote about its attempt. It is the implementer's claim, not a finding: check it against the gate result.",
          untrusted("implementer's notes", notes, "implementer-notes", "a claim about the failure"),
        ]),
    "Classify the failure and return your result.",
  ];
  return `${sections.join("\n\n")}\n`;
}

function ranAgainSections(ranAgain: RanAgain): string[] {
  if (ranAgain.kind === "corrected-tests") {
    return [
      "## Checked again on corrected tests",
      "No session ran before these gates. An earlier run of this patch was labelled `test-defect`, and the patch was checked again after the test author ran.",
      ranAgain.testAuthorNotes.trim() === ""
        ? "The test author left no notes."
        : untrusted("test author's notes", ranAgain.testAuthorNotes, "test-author-notes", "a claim about the tests"),
    ];
  }
  return [
    "## The same patch ran again",
    "No session ran before these gates. The run before them was labelled `flaky`, so the same patch ran again on the same tests.",
    ...(ranAgain.repeated.length === 0
      ? ["Nothing that failed in the run before failed again."]
      : [
          "What is listed below failed in both runs. A repeated failure is not `flaky`, and a test that times out every time is slow, not loaded.",
          untrusted("list of failures that repeated", ranAgain.repeated.join("\n"), "repeated-failures", "evidence about the failure"),
        ]),
  ];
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

function renderDeployClassifierPrompt(input: DeployClassifierInput): string {
  const { changeId, deploy } = input;
  const sections = [
    `# Test deploy failed: ${changeId}, deploy ${String(deploy.n)}`,
    `Deploy ${String(deploy.n)} of the change \`${changeId}\` to the target's \`test\` environment, at commit ${deploy.commit.slice(0, 7)}, failed at the \`${deploy.step}\` step.`,
    overlay("classify-deploy"),
    `## The end of the ${deploy.step} step's log`,
    deploy.log.trim() === "" ? `The \`${deploy.step}\` step left no log.` : untrusted(`end of the ${deploy.step} step's log`, deploy.log, "deploy-log", "evidence about the failure"),
    "Label the failure with one kind and return your result.",
  ];
  return `${sections.join("\n\n")}\n`;
}

function renderQaClassifierPrompt(input: QaClassifierInput): string {
  const { changeId, qa } = input;
  const failed = qa.scenarios.map((entry) => `- ${entry.scenario}: \`${entry.status}\` on \`${entry.viewport}\``);
  const notes = qa.scenarios.map((entry) => `- ${entry.scenario} (${entry.viewport}, ${entry.status}): ${entry.note.trim() === "" ? "no note" : entry.note}`);
  const findings = qa.findings.map((finding) => `- ${finding.severity}, scenario ${finding.scenario ?? "none"}, ${finding.location}: ${finding.summary}`);
  const sections = [
    `# QA reported issues: ${changeId}, QA attempt ${String(qa.attempt)}`,
    `QA attempt ${String(qa.attempt)} of the change \`${changeId}\`, deployed to the target's \`test\` environment, reported issues.`,
    overlay("classify-qa"),
    "## Scenarios that failed or were blocked",
    failed.length === 0 ? "No scenario failed or was blocked; the findings decided the verdict." : failed.join("\n"),
    "## The QA explorer's notes",
    notes.length === 0 ? "There are no notes." : untrusted("list of the QA explorer's notes", notes.join("\n"), "qa-notes", "evidence about the failure"),
    "## Findings",
    findings.length === 0 ? "There are no findings." : untrusted("list of QA findings", findings.join("\n"), "qa-findings", "evidence about the failure"),
    "Label the report with one kind and return your result.",
  ];
  return `${sections.join("\n\n")}\n`;
}
