import type { z } from "zod";
import { GatesResult } from "./gates-result.ts";
import { ProposalResult } from "./proposal-result.ts";
import { QaReport } from "./qa.ts";
import { ClassificationResult, CodeReviewResult, CodeReviewRevisionResult, DesignResult, ImplementationResult, PlanResult, QuestionAnswer, ReviewResult, SpecRevisionResult, TestResult } from "./role-results.ts";

export { Capability, Complexity, ProposalResult } from "./proposal-result.ts";
export { GATE_CHECKS, GatesResult } from "./gates-result.ts";
export { DEPLOY_ENVIRONMENTS, DEPLOY_FAILURE_REASONS, DEPLOY_LOG_LIMIT, DeployInput, DeployNext, DeployOutcome } from "./deploy.ts";
export type { DeployEnvironment } from "./deploy.ts";
export {
  isQaScreenshotName,
  QA_FAILURE_REASONS,
  QA_SKIP_REASONS,
  QA_STATUSES,
  QA_VIEWPORTS,
  QaBatch,
  QaBatchScenario,
  QaBuildFindings,
  QaCheck,
  QaEarlierResult,
  QaFailedScenario,
  QaFinding,
  QaInput,
  QaNext,
  QaOutcome,
  QaPlanScenario,
  QaProgress,
  QaPublished,
  QaReport,
  QaRunCheck,
  QaRunReport,
  qaVerdict,
} from "./qa.ts";
export type { QaFailureReason, QaSkipReason, QaStatus, QaVerdict, QaViewport } from "./qa.ts";
export type { GateCheck } from "./gates-result.ts";
export {
  BUILD_FAILURE_REASONS,
  BuildOutcome,
  ClassificationResult,
  CodeReviewFinding,
  CodeReviewResult,
  CodeReviewRevisionResult,
  DesignResult,
  ImplementationResult,
  InterimForm,
  PlanResult,
  QuestionAnswer,
  ReviewResult,
  SpecRevisionResult,
  TestResult,
} from "./role-results.ts";

/** Result schemas by the id a role config names in `resultSchema`. */
export const resultSchemas: Readonly<Record<string, z.ZodType>> = {
  "proposal-result": ProposalResult,
  "gates-result": GatesResult,
  "design-result": DesignResult,
  "review-result": ReviewResult,
  "code-review-result": CodeReviewResult,
  "code-review-revision-result": CodeReviewRevisionResult,
  "plan-result": PlanResult,
  "test-result": TestResult,
  "implementation-result": ImplementationResult,
  "classification-result": ClassificationResult,
  "question-answer": QuestionAnswer,
  "spec-revision-result": SpecRevisionResult,
  "qa-report": QaReport,
};
