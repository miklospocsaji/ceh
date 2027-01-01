/**
 * The results of M3's session roles, and the build container's outcome (add-build-roles
 * design.md). Every role result is strict, so a key the role invents fails the attempt.
 */
import { z } from "zod";

const text = z.string().min(1);

/** The id of an interim form, as `design.md` numbers them: `I1`. */
const InterimFormId = z.string().regex(/^I\d+$/, "an interim form id such as I1");

/**
 * A contract the design commits looser than the specs ask for, because its users are updated only
 * later; one task of the plan finishes it by writing the final form (add-interim-contracts, decision 2).
 */
export const InterimForm = z.strictObject({
  id: InterimFormId,
  /** The contract file that holds it, worktree-relative. */
  file: text,
  interim: text,
  final: text,
  /** The code and test data that must be updated before the final form fits. */
  waitsFor: text,
});
export type InterimForm = z.infer<typeof InterimForm>;

/** The architect's result. */
export const DesignResult = z.strictObject({
  summary: text,
  /** The contract files under `app/contracts/src/` it changed. */
  contracts: z.array(text),
  /** The decisions that need an ADR. */
  adrNeeded: z.array(text),
  openQuestions: z.array(text),
  /** On a revision after the owner's `/revise`: what the revision changed (add-approval-feedback). */
  whatChanged: z.string().optional(),
  /** The interim forms its contracts hold. Results stored before add-interim-contracts have none. */
  interimForms: z
    .array(InterimForm)
    .refine((forms) => new Set(forms.map((form) => form.id)).size === forms.length, "each interim form needs an id of its own")
    .default([]),
});
export type DesignResult = z.infer<typeof DesignResult>;

/**
 * The proposal author's result when it revises the specs for an owner's `/revise` at acceptance
 * (fix-revise-updates-spec, decision 4). Triage checks `changed` against the worktree's diff.
 */
export const SpecRevisionResult = z
  .strictObject({
    /** Whether it changed any file. */
    changed: z.boolean(),
    /** For the owner: what the files now say, and the values it had to choose. Empty when nothing changed. */
    whatChanged: z.string(),
    /** The parts of the owner's comment that the specs do not hold. */
    notInSpecs: z.array(text),
    /** The documents it may not write that still say otherwise, each with what it says. */
    staleDocuments: z.array(z.strictObject({ path: text, says: text })),
  })
  .refine((result) => !result.changed || result.whatChanged.trim() !== "", { message: "must say what changed when `changed` is true", path: ["whatChanged"] });
export type SpecRevisionResult = z.infer<typeof SpecRevisionResult>;

/** A question session's answer to an owner's `/question` (add-approval-feedback): nothing else. */
export const QuestionAnswer = z.strictObject({ answer: text });
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;

/** A task id as `tasks.md` numbers it: `1.1`, `2.13`. */
const TaskId = z.string().regex(/^\d+(\.\d+)+$/, "a numbered task id such as 1.1");

const Finding = z.strictObject({
  severity: z.enum(["blocker", "major", "minor"]),
  location: text,
  summary: text,
});

/** The design reviewer's result (`review.json`): `changes-requested` needs a blocker or major finding. */
export const ReviewResult = z
  .strictObject({
    verdict: z.enum(["approve", "changes-requested"]),
    findings: z.array(Finding),
  })
  .refine((review) => review.verdict === "approve" || review.findings.some((finding) => finding.severity !== "minor"), {
    message: "changes-requested needs at least one blocker or major finding",
    path: ["findings"],
  });
export type ReviewResult = z.infer<typeof ReviewResult>;

/**
 * A finding of the reviewer's code review (add-reviewer): a design review's finding, plus the task
 * of the plan it belongs to (or null for none) and whether it is about a test or the code. Review
 * checks that the task is in the plan.
 */
export const CodeReviewFinding = Finding.extend({
  task: TaskId.nullable(),
  /** add-acceptance-release, decision 20: Step starts a fix round with the test author when a task's finding is `test`. */
  kind: z
    .enum(["code", "test"])
    .describe(
      "`test` when the finding asks for a test to be added or changed, even when code must change too, such as a missing regression test; `code` otherwise. A fix round for a task with a `test` finding starts with the test author.",
    ),
});
export type CodeReviewFinding = z.infer<typeof CodeReviewFinding>;

/** The reviewer's result (`review.json`): `changes-requested` needs a blocker or major finding, `approve` allows minor ones only. */
export const CodeReviewResult = z
  .strictObject({
    verdict: z.enum(["approve", "changes-requested"]),
    findings: z.array(CodeReviewFinding),
  })
  .superRefine((review, ctx) => {
    const serious = review.findings.some((finding) => finding.severity !== "minor");
    if (review.verdict === "changes-requested" && !serious) ctx.addIssue({ code: "custom", path: ["findings"], message: "changes-requested needs at least one blocker or major finding" });
    if (review.verdict === "approve" && serious) ctx.addIssue({ code: "custom", path: ["findings"], message: "approve allows minor findings only" });
  });
export type CodeReviewResult = z.infer<typeof CodeReviewResult>;

/**
 * The reviewer's mapping of an owner's `/revise` at acceptance (add-acceptance-release, decisions 3
 * and 10): a code review whose verdict must be `changes-requested`, since the owner's comment is
 * what must change. An `approve` fails the attempt as an invalid result.
 */
export const CodeReviewRevisionResult = CodeReviewResult.refine((review) => review.verdict === "changes-requested", {
  message: "an owner revision is what must change: the verdict must be changes-requested, with findings that name the tasks to reopen",
  path: ["verdict"],
});
export type CodeReviewRevisionResult = z.infer<typeof CodeReviewRevisionResult>;


const PlanTask = z.strictObject({
  id: TaskId,
  title: text,
  /** Ids of earlier tasks of the plan. */
  dependsOn: z.array(TaskId),
  /** The source files the implementer writes, worktree-relative. */
  files: z.array(text),
  /** The exact scenario titles this task makes pass. */
  scenarios: z.array(text),
  /** The test files the test author writes, worktree-relative. */
  tests: z.array(text),
  /** The ids of the design's interim forms this task makes final. Plans stored before add-interim-contracts have none. */
  finishes: z.array(InterimFormId).default([]),
});

/** The planner's result (`tasks.json`); `validatePlan` checks it against the change. */
export const PlanResult = z.strictObject({ tasks: z.array(PlanTask).min(1) });
export type PlanResult = z.infer<typeof PlanResult>;

/** The test author's result. */
export const TestResult = z.strictObject({
  tests: z.array(z.strictObject({ file: text, scenario: text })),
  /** The new source files it stubbed. */
  stubs: z.array(text),
  /**
   * The task's tests that rightly pass before the task is built, each with why. The red gate checks
   * them. Results stored before fix-red-gate-built-scenarios have none.
   */
  alreadyPassing: z.array(z.strictObject({ file: text, scenario: text, reason: text })).default([]),
  notes: z.string(),
});
export type TestResult = z.infer<typeof TestResult>;

/** The implementer's result. */
export const ImplementationResult = z.strictObject({
  summary: text,
  notes: z.string(),
});
export type ImplementationResult = z.infer<typeof ImplementationResult>;

/**
 * The failure classifier's result. `test-defect` fits only a failed green gate of an implementer
 * (add-test-defect-route): Review, CheckQA and CheckTest record it as `bug`.
 */
export const ClassificationResult = z.strictObject({
  kind: z.enum(["flaky", "bug", "test-defect", "design-flaw", "spec-ambiguity", "infra"]),
  evidence: text,
});
export type ClassificationResult = z.infer<typeof ClassificationResult>;

/**
 * Why a build attempt failed: a runner failure reason, the diff check, a gate, or the patch of a
 * gates-only run that does not apply (`patch-conflict`, add-test-defect-route). `base` is a design's
 * commit that fails the base gates (add-interim-contracts).
 */
export const BUILD_FAILURE_REASONS = [
  "max-turns",
  "budget",
  "error",
  "no-result",
  "invalid-result",
  "invalid-change",
  "auth-mode-mismatch",
  "config",
  "diff-check",
  "red",
  "green",
  "base",
  "patch-conflict",
] as const;

/**
 * `outcome.json`: what one build container run did. `gates`, `patch` and `messages` are
 * artifact store keys. A passed outcome has a passed diff check, gates and no reason; a failed
 * one has a reason.
 */
export const BuildOutcome = z
  .strictObject({
    role: text,
    outcome: z.enum(["passed", "failed"]),
    reason: z.enum(BUILD_FAILURE_REASONS).optional(),
    roleResult: z.unknown().optional(),
    diffCheck: z
      .strictObject({ passed: z.boolean(), outside: z.array(text) })
      .refine((check) => check.passed === (check.outside.length === 0), "passed exactly when no path is outside"),
    gates: text.optional(),
    patch: text,
    messages: text,
    /** The commit the session started from, given in the input, never read from the clone. */
    baseCommit: z.string().regex(/^[0-9a-f]{40}$/, "a full commit SHA"),
    /** How long the target's install command took in the clone, before the session. */
    installMs: z.int().nonnegative().optional(),
  })
  .superRefine((outcome, ctx) => {
    if (outcome.outcome === "failed") {
      if (outcome.reason === undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a failed outcome needs a reason" });
      return;
    }
    if (outcome.reason !== undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a passed outcome has no reason" });
    if (!outcome.diffCheck.passed) ctx.addIssue({ code: "custom", path: ["diffCheck"], message: "a passed outcome needs a passed diff check" });
    if (outcome.gates === undefined) ctx.addIssue({ code: "custom", path: ["gates"], message: "a passed outcome needs its gates result" });
  });
export type BuildOutcome = z.infer<typeof BuildOutcome>;
