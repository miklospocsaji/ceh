import {
  abortOpenAttempts,
  adoptWorkItem,
  closeApproval,
  createWorkItem,
  findWorkItemByChangeId,
  findWorkItemByIssue,
  inTransaction,
  IssueHasWorkItem,
  listTasks,
  setReviewRounds,
  setWorkItemState,
  type AttemptRow,
  type Db,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import { deriveChangeId } from "./change-id.ts";
import { designCheckDue } from "./design-check.ts";
import type { Entry } from "./entries.ts";
import type { HandlerContext, Transition, WorkItemState } from "./handler.ts";
import { qaEscalation } from "./check-qa.ts";
import { unfinishedRevision, type UnfinishedRevision } from "./resume.ts";
import { reviewEscalation, type ReopenReview } from "./review.ts";

/** The input of the Intake state: only the issue, since no work item exists yet. */
export interface IntakeItem {
  issueNumber: number;
  /** The Step Functions execution running this Intake; absent in a local run. */
  executionArn?: string;
}

/** Posted on an issue that states no requirement. */
export const MISSING_REQUIREMENT_COMMENT =
  "The factory cannot start on this issue: its description is empty. Please state the requirement (what should change and why) in the issue body, then run the factory again.";

const INTAKE: WorkItemState = "intake";
const NEXT: WorkItemState = "proposal";

/**
 * Intake: checks that the issue states a requirement, derives the change id, creates the
 * work item in the ledger and the branch on the remote, and moves the work item to Proposal.
 *
 * Idempotent: the ledger row is written first, in state `intake`, and the branch second.
 * A re-run after a crash between the two finds the row and only creates the branch, so it
 * never leaves an orphan branch or derives a second change id.
 *
 * In the cloud, the work item belongs to the execution that created it. Intake for another
 * execution (the issue relabelled, or a delivery repeated) returns `duplicate` and changes
 * nothing; so does one whose insert loses to a concurrent Intake on the repository's unique
 * issue number. The work item belongs to the target's repository: another repository may hold
 * the same issue number and the same change id. A relabelled issue's Intake comments once that
 * `/resume` continues the work item (add-work-item-resume).
 */
export async function intake(ctx: HandlerContext, item: IntakeItem): Promise<Transition> {
  const { db, forge } = ctx;
  const { repository } = ctx.target;

  const existing = await findWorkItemByIssue(db, repository, item.issueNumber);
  if (existing !== undefined) return isOtherExecution(existing, item) ? duplicate(ctx, existing) : finish(ctx, existing);

  const issue = await forge.getIssue(item.issueNumber);
  if (issue.body.trim() === "") {
    await forge.comment(issue.number, MISSING_REQUIREMENT_COMMENT);
    return { kind: "reject", reason: `issue #${String(issue.number)} states no requirement: its body is empty` };
  }

  const changeId = await deriveChangeId(
    issue.title,
    async (id) => (await findWorkItemByChangeId(db, repository, id)) !== undefined || (await forge.branchExists(id)),
  );
  let created: WorkItemRow;
  try {
    created = await createWorkItem(db, {
      repository,
      issueNumber: issue.number,
      changeId,
      branch: changeId,
      state: INTAKE,
      ...(item.executionArn === undefined ? {} : { executionArn: item.executionArn }),
    });
  } catch (error) {
    if (!(error instanceof IssueHasWorkItem)) throw error;
    const winner = await findWorkItemByIssue(db, repository, item.issueNumber);
    if (winner === undefined) throw error;
    return isOtherExecution(winner, item) ? duplicate(ctx, winner) : finish(ctx, winner);
  }
  return finish(ctx, created);
}

/** What Adopt needs besides the ledger and the forge. */
export interface AdoptContext extends HandlerContext {
  /** Reopens an escalated review's tasks (add-reviewer); needed only to resume a work item escalated after a review. */
  reopenReview?: ReopenReview;
  /** Reopens an escalated QA report's tasks (add-qa-explorer); needed only to resume a work item escalated on one. */
  reopenQa?: ReopenReview;
  /**
   * Whether the owner pushed to the change branch after acceptance (add-acceptance-release); asked
   * only for a work item stopped in `releasing` whose pull request is not merged. Without it, such
   * a work item enters Release, whose Archive escalates on a moved branch.
   */
  pushedAfterAcceptance?: (ctx: HandlerContext, item: WorkItemRow) => Promise<boolean>;
}

/** The input of Adopt (`intake --resume`): the issue, and the execution a `/resume` started. */
export interface AdoptItem {
  issueNumber: number;
  executionArn: string;
}

/**
 * - `entered`: the work item belongs to the new execution and is in the entry's state; `tasks` are
 *   its unfinished task ids for `build`, and empty otherwise.
 * - `ended`: there is nothing to resume (no work item, its pull request is open, or no entry);
 *   the execution ends (exit 4).
 */
export type Adoption = { kind: "entered"; workItem: WorkItemRow; entry: Entry; tasks: string[] } | { kind: "ended"; reason: string };

/** Where a resume enters for the state a work item is in, or stopped in, and the state that entry runs in; `build` enters Design instead for an unchecked design (`unbuiltAndUnchecked`). */
const ENTRY: Partial<Record<string, { entry: Entry; state: WorkItemState }>> = {
  // Intake writes the row before the branch: Adopt creates the branch, if it is missing, and goes to Proposal.
  intake: { entry: "proposal", state: "proposal" },
  proposal: { entry: "proposal", state: "proposal" },
  "awaiting-proposal-approval": { entry: "await-approval", state: "awaiting-proposal-approval" },
  "proposal-approved": { entry: "approved", state: "proposal-approved" },
  design: { entry: "design", state: "design" },
  "design-review": { entry: "design", state: "design-review" },
  "awaiting-design-approval": { entry: "await-design", state: "awaiting-design-approval" },
  plan: { entry: "plan", state: "plan" },
  build: { entry: "build", state: "build" },
  reviewing: { entry: "review", state: "reviewing" },
  // At or after the test deploy (add-test-deploy): Review again, which reuses an approval of an
  // unchanged head after an abort, then the open pull request, then the queue for `test`.
  "awaiting-test": { entry: "review", state: "reviewing" },
  "deploying-test": { entry: "review", state: "reviewing" },
  // In QA (add-qa-explorer): Review again, then the test deploy and QA.
  qa: { entry: "review", state: "reviewing" },
  // At acceptance (add-acceptance-release): `test` was freed when it stopped, so Review, the test
  // deploy and QA run again before acceptance is asked again. In Release: AcquireRelease, then
  // each Release state skips what is done.
  "awaiting-acceptance": { entry: "acceptance", state: "reviewing" },
  releasing: { entry: "release", state: "releasing" },
};

const RELEASE = { entry: "release", state: "releasing" } as const;
const REVIEW = { entry: "review", state: "reviewing" } as const;
const REVISE = { entry: "revise", state: "reviewing" } as const;
/** The final states: nothing resumes them. */
const DONE: readonly string[] = ["released", "rejected"];

/** Entries only for a work item that stopped there: a live `pr-open` one has nothing to resume. */
const STOPPED_ENTRY: Partial<Record<string, { entry: Entry; state: WorkItemState }>> = {
  ...ENTRY,
  "pr-open": { entry: "review", state: "reviewing" },
};

const STOPPED: readonly string[] = ["aborted", "escalated"];

/**
 * Adopt (`intake --resume`; add-work-item-resume design, "Adopt"): the execution a `/resume`
 * started takes the issue's work item over. The entry is the work item's state, or for an aborted
 * or escalated one the state it stopped in. A dead execution may have left an attempt or an
 * approval open (one stopped outside the factory): they are closed `aborted`, so they count for
 * nothing and a new approval can open. Then the new execution's ARN is stored and the work item
 * moves to its entry's state (compare-and-set), clearing `stopped_in`; an escalated one's
 * design-flaw count starts again. A repeated Adopt of the same execution answers the same.
 *
 * A work item that is, or stopped, in `build` enters Design when no task was ever done and its
 * design still needs its check (add-interim-contracts, decision 10): one from before that check. Its
 * state becomes `design`, so Design opens the check, with no new approval if it passes; Plan then
 * replaces the tasks.
 *
 * A work item whose latest `/revise` at acceptance Triage did not finish enters Triage, in
 * `reviewing`, wherever it stopped (fix-revise-updates-spec, decision 7; `unfinishedRevision`). This
 * comes before every other entry but Release, a fix round on an escalated review or QA report
 * included: Adopt reopens no task, since Triage's mapping does.
 *
 * A work item escalated after a `changes-requested` review (add-reviewer: a spec ambiguity or the
 * round limit) resumes as a fix round: that review's tasks are reopened first, its review rounds
 * start again from 0, and it enters BuildTasks with them, so the `/resume` text reaches the first
 * build role. A work item escalated on a QA run's report (add-qa-explorer: `design-flaw`,
 * `spec-ambiguity`, or a third `bug`) resumes the same way, on that report's tasks. In QA otherwise,
 * it enters Review, as from the test deploy.
 *
 * A work item whose pull request is merged enters Release, whatever its state (add-acceptance-
 * release, decision 5). One stopped in `releasing` with an unmerged pull request whose head is
 * neither the accepted commit nor its archive commit enters Review, so the owner's push is reviewed
 * before it is released. A `released` or `rejected` work item has no entry.
 */
export async function adopt(ctx: AdoptContext, item: AdoptItem): Promise<Adoption> {
  const workItem = await findWorkItemByIssue(ctx.db, ctx.target.repository, item.issueNumber);
  if (workItem === undefined) return { kind: "ended", reason: `issue #${String(item.issueNumber)} has no work item to resume` };
  if (DONE.includes(workItem.state)) return { kind: "ended", reason: `work item ${workItem.changeId} is ${workItem.state}, and a new issue starts new work` };
  const { target, source, escalatedReview, escalatedQa } = await resumeTarget(ctx, workItem);
  if (target === undefined) {
    const stopped = workItem.stoppedIn === null ? "" : `, stopped in ${workItem.stoppedIn}`;
    return { kind: "ended", reason: `work item ${workItem.changeId} is ${workItem.state}${stopped}, where no resume enters` };
  }

  let adopted = workItem;
  if (workItem.executionArn !== item.executionArn || workItem.state !== target.state) {
    if (source === "intake") await ctx.forge.createBranch(workItem.branch);
    // Reopening is repeat-safe, so it comes first: a crash after it leaves the work item escalated, and Adopt runs again.
    if (escalatedReview !== undefined) {
      if (ctx.reopenReview === undefined) throw new Error(`work item ${workItem.changeId} resumes as a fix round, and Adopt has no way to reopen tasks`);
      await ctx.reopenReview(ctx, workItem, escalatedReview);
    }
    if (escalatedQa !== undefined) {
      if (ctx.reopenQa === undefined) throw new Error(`work item ${workItem.changeId} resumes as a QA fix round, and Adopt has no way to reopen tasks`);
      await ctx.reopenQa(ctx, workItem, escalatedQa);
    }
    adopted = await inTransaction(ctx.db, async (tx) => {
      await abortOpenAttempts(tx, workItem.id);
      await closeApproval(tx, workItem.id, ctx.target.owner, "aborted");
      if (escalatedReview !== undefined) await setReviewRounds(tx, workItem.id, 0);
      // A resumed escalation starts its design-flaw and QA round counts again.
      const fresh = workItem.state === "escalated";
      return adoptWorkItem(tx, workItem.id, { from: workItem.state, to: target.state, executionArn: item.executionArn, freshDesignFlaws: fresh, freshRounds: fresh });
    });
  }
  const tasks = target.entry === "build" ? (await listTasks(ctx.db, adopted.id)).filter((task) => task.status === "pending").map((task) => task.taskId) : [];
  return { kind: "entered", workItem: adopted, entry: target.entry, tasks };
}

/** Where a `/resume` of a work item enters, and why. */
export interface ResumeTarget {
  /** Undefined where no resume enters. */
  target: { entry: Entry; state: WorkItemState } | undefined;
  /** The state the work item is in, or stopped in. */
  source: string | null;
  /** What Triage has left to do for the owner's `/revise` at acceptance, when it enters there. */
  revision: UnfinishedRevision | undefined;
  /** The review or QA report whose tasks are reopened for a fix round. */
  escalatedReview: AttemptRow | undefined;
  escalatedQa: AttemptRow | undefined;
  /** It enters Design in place of the build, for a design that was never checked. */
  uncheckedDesign: boolean;
}

/** Decides where a resume enters: for Adopt, and for the `/resume` reply, which says so. It changes nothing. */
export async function resumeTarget(ctx: AdoptContext, workItem: WorkItemRow): Promise<ResumeTarget> {
  const stopped = STOPPED.includes(workItem.state);
  const source = stopped ? workItem.stoppedIn : workItem.state;
  const found: ResumeTarget = { target: undefined, source, revision: undefined, escalatedReview: undefined, escalatedQa: undefined, uncheckedDesign: false };
  if ((await ctx.forge.findMergedPullRequest(workItem.branch)) !== undefined) return { ...found, target: RELEASE };
  const revision = await unfinishedRevision(ctx.db, workItem);
  if (revision !== undefined) return { ...found, target: REVISE, revision };
  const escalatedReview = await reviewEscalation(ctx.db, workItem);
  const escalatedQa = escalatedReview === undefined ? await qaEscalation(ctx.db, workItem) : undefined;
  if (escalatedReview !== undefined || escalatedQa !== undefined) return { ...found, target: ENTRY["build"], escalatedReview, escalatedQa };
  if (source === "releasing" && ctx.pushedAfterAcceptance !== undefined && (await ctx.pushedAfterAcceptance(ctx, workItem))) return { ...found, target: REVIEW };
  if (source === "build" && (await unbuiltAndUnchecked(ctx.db, workItem.id))) return { ...found, target: ENTRY["design"], uncheckedDesign: true };
  return { ...found, target: source === null ? undefined : (stopped ? STOPPED_ENTRY : ENTRY)[source] };
}

/** Whether nothing was built on the design yet, and it must be checked first. A reopened task was done once. */
async function unbuiltAndUnchecked(db: Db, workItemId: string): Promise<boolean> {
  const tasks = await listTasks(db, workItemId);
  return tasks.every((task) => task.status !== "done" && task.reopenedBy === null) && (await designCheckDue(db, workItemId));
}

/** A relabelled issue's Intake: one comment that `/resume` continues the work item, and nothing else. */
async function duplicate(ctx: HandlerContext, workItem: WorkItemRow): Promise<Transition> {
  await ctx.forge.comment(
    workItem.issueNumber,
    `This issue already has the work item \`${workItem.changeId}\` (\`${workItem.state}\`), so labelling it again starts nothing new. Reply \`/resume\` to continue it.`,
  );
  return { kind: "duplicate", workItem };
}

/** A cloud Intake whose execution did not create the work item. A local run owns any work item. */
function isOtherExecution(workItem: WorkItemRow, item: IntakeItem): boolean {
  return item.executionArn !== undefined && workItem.executionArn !== item.executionArn;
}

/** Creates the branch (a no-op if it exists) and advances a work item still in Intake. */
async function finish(ctx: HandlerContext, workItem: WorkItemRow): Promise<Transition> {
  if (workItem.state !== INTAKE) return { kind: "advance", workItem };
  await ctx.forge.createBranch(workItem.branch);
  return { kind: "advance", workItem: await setWorkItemState(ctx.db, workItem.id, NEXT, { from: INTAKE }) };
}
