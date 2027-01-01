/**
 * The states a resumed execution enters (add-work-item-resume design, "Adopt"): Adopt answers one
 * of these words, and the state machine's entry Choice routes on it. A module of its own, so the
 * state machine definition stays free of the ledger. A work item stopped in the build enters `design`
 * when no task was done and its design was never checked (add-interim-contracts). One whose latest
 * `/revise` at acceptance Triage did not finish enters `revise`, wherever it stopped
 * (fix-revise-updates-spec).
 */
export type Entry = "proposal" | "await-approval" | "approved" | "design" | "await-design" | "plan" | "build" | "review" | "acceptance" | "revise" | "release";
/**
 * `acceptance` (a work item stopped at acceptance) routes to Review, as `review` does, `revise` to
 * Triage, and `release` to AcquireRelease (add-acceptance-release).
 */
export const ENTRIES: readonly Entry[] = ["proposal", "await-approval", "approved", "design", "await-design", "plan", "build", "review", "acceptance", "revise", "release"];
