/**
 * What every state handler shares. Handlers are plain async functions `(ctx, item) =>
 * Promise<Transition>` with no AWS-specific control flow (ADR 0002): the M1 CLI loop
 * sequences them locally, and in M2 they become Step Functions task handlers.
 */
import type { Forge } from "@ceh/factory-forge";
import type { Db, WorkItemRow } from "@ceh/factory-ledger";
import type { Target } from "@ceh/factory-target";
import type { TaskTokens } from "./approval.ts";

/**
 * The states a work item moves through. After `proposal-approved`, a `small` change goes to
 * `plan`, and the others through `design` (with `design-review` for `medium`, or
 * `awaiting-design-approval` for `large`) first. After `build` comes `reviewing` (add-reviewer):
 * a fix round goes back to `build`, a design flaw to `design`, an approving review to `pr-open`.
 * In the cloud the work item then waits for the target's `test` environment (`awaiting-test`), is
 * deployed to it (`deploying-test`), checked by QA (`qa`, add-qa-explorer), and is `pr-open` again
 * while it holds `test` (add-test-deploy). After a clean QA run it awaits the owner's acceptance
 * (`awaiting-acceptance`), is `releasing` once accepted or merged, and ends `released`, or
 * `rejected` when its pull request is closed unmerged (add-acceptance-release).
 */
export type WorkItemState =
  | "intake"
  | "proposal"
  | "awaiting-proposal-approval"
  | "proposal-approved"
  | "design"
  | "design-review"
  | "awaiting-design-approval"
  | "plan"
  | "build"
  | "reviewing"
  | "pr-open"
  | "awaiting-test"
  | "deploying-test"
  | "qa"
  | "awaiting-acceptance"
  | "releasing"
  | "released"
  | "rejected"
  | "escalated";

/**
 * Where an advancing handler sends the work item next, when it has a choice:
 * - `design`: to Design (Approved, for a `medium` or `large` change)
 * - `plan`: to Plan (Approved for a `small` change, or Design once the reviewer approved)
 * - `owner-review`: Design for a `large` change, to the owner's design approval
 * - `check-design`: Design, to the build container, which checks the design's commit; then Design again
 */
export type Route = "design" | "plan" | "owner-review" | "check-design";

export interface HandlerContext {
  db: Db;
  /** The Forge on the target's repository. */
  forge: Forge;
  /** The repository this run works on: work items are found by its repository (ADR 0014). */
  target: Target;
  /**
   * Step Functions' task tokens, in the cloud: every escalation frees `test` and hands it to the
   * next work item through them (add-qa-explorer, decision 6). A local run has none.
   */
  taskTokens?: TaskTokens;
}

/**
 * A handler's result.
 * - `advance`: the work item is now in `workItem.state`, ready for the next handler. A handler
 *   that ran a role passes the role's validated result along as `result`. `route` says where it
 *   goes next when there is a choice; Plan gives the unfinished task ids, in order, as `tasks`.
 * - `reject`: the input was not acceptable, nothing was created, and the run ends unsuccessfully.
 * - `escalate`: the work item is now `escalated` and waits for the owner; the run ends unsuccessfully.
 * - `duplicate`: the issue's work item belongs to another execution (in the cloud only). Nothing
 *   changed, and this execution ends.
 */
export type Transition =
  | { kind: "advance"; workItem: WorkItemRow; result?: unknown; route?: Route; tasks?: string[] }
  | { kind: "reject"; reason: string }
  | { kind: "escalate"; workItem: WorkItemRow; reason: string }
  | { kind: "duplicate"; workItem: WorkItemRow };
