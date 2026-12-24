/**
 * How a `factory-worker` task reports its outcome, and the escalation reasons the state machine
 * passes to `escalate`. Shared by the worker and the state machine, which routes on them.
 */
export const WORKER_EXIT = {
  /** The state advanced, or there was nothing to do. */
  ok: 0,
  /** Any other error; the state machine retries it. */
  error: 1,
  /** Invalid input; no role ran. The state machine escalates at once. */
  invalid: 2,
  /** The work item escalated. */
  escalated: 3,
  /** The run ends with no work item to continue: a rejected issue, or one with another execution's work item. */
  ended: 4,
  /** Approved: a `small` change skips Design and goes to Plan. */
  skipDesign: 10,
  /** Design: a `large` change's design waits for the owner. */
  ownerDesignReview: 11,
  /** Step or Review: a design flaw; the work item goes back to Design. */
  designFlaw: 13,
  /** Review: changes requested; the reopened tasks are built again, then Review runs again (add-reviewer). */
  fixRound: 14,
  /** Step: the next build's input is written. */
  build: 20,
  /** Step: an infrastructure failure; build again after a wait. */
  buildAfterWait: 21,
  /** CheckTest, or CheckQA on a QA report labelled `infra`: deploy again from PrepareTest after a wait (add-test-deploy, add-qa-explorer). */
  deployAfterWait: 22,
  /** CheckQA: the QA run goes on; the next attempt is open, and QA runs again (add-qa-explorer, add-qa-skip-check). */
  qaRetry: 23,
  /** Merge: a check the target names is pending or missing; WaitMerge, then Merge again (add-acceptance-release). */
  mergeAfterWait: 24,
  /** Design: the design changed contracts, and its check's input is written; run it, then Design again (add-interim-contracts). */
  checkDesign: 25,
} as const;

/** Fixed codes, never environment values or an ECS message (design, "Worker states"). */
export const ESCALATION_REASON = {
  /** A worker task crashed or never ran, and its retries are used up. */
  failed: "worker-failed",
  /** A worker task refused its input (exit 2). */
  refused: "worker-refused",
} as const;

export type EscalationReason = (typeof ESCALATION_REASON)[keyof typeof ESCALATION_REASON];
export const ESCALATION_REASONS: readonly EscalationReason[] = Object.values(ESCALATION_REASON);
