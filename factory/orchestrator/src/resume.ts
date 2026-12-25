/**
 * What a `/resume` means to the states after it (add-work-item-resume design, "Retry counts" and
 * "Owner guidance"), read from the ledger only:
 * - An attempt closed `aborted` never counts toward a retry limit.
 * - A `/resume` of an escalated work item gives its escalated state a fresh set of retries:
 *   attempts before it no longer count. A `/resume` of an aborted work item does not: its failed
 *   attempts still count, so an abort cannot be used to retry for free.
 * - The `/resume` text reaches the first role that runs after it, once. In Build that is the first
 *   session of either role: a gates-only run and the failure classifier leave it for the next one
 *   (add-test-defect-route, decision 9).
 * - A task sent back to its test author goes on where it stopped: with the test author until its
 *   corrected tests are committed, then with the check of the last patch (`build-history.ts`).
 */
import { listAttempts, listComments, type AttemptRow, type CommentRow, type Db, type TaskRow } from "@ceh/factory-ledger";
import { DESIGN_CHECK_ROLE } from "./build-io.ts";
import { commandText } from "./feedback.ts";

/** The question sessions, which run beside the execution: they never take the guidance. */
const QUESTION_STATES: readonly string[] = ["proposal-question", "design-question", "acceptance-question"];

/** The work item's latest applied `/resume`. */
export async function latestResume(db: Db, workItemId: string): Promise<CommentRow | undefined> {
  return (await listComments(db, workItemId)).filter((comment) => comment.verb === "resume" && comment.outcome === "applied").at(-1);
}

/** When the retry counts start again: the latest applied `/resume` that met the work item escalated. */
export async function retriesSince(db: Db, workItemId: string): Promise<Date | undefined> {
  const resumes = (await listComments(db, workItemId)).filter((comment) => comment.verb === "resume" && comment.outcome === "applied" && comment.stateMet === "escalated");
  return resumes.at(-1)?.receivedAt;
}

/**
 * When the review and QA round counts start again: the later of `retriesSince` and the latest
 * applied `/revise` at acceptance (add-acceptance-release, decision 9). The owner started the
 * round, and the 5 revisions and the budget bound it.
 */
export async function roundsSince(db: Db, workItemId: string): Promise<Date | undefined> {
  const comments = await listComments(db, workItemId);
  const resumed = comments.filter((comment) => comment.verb === "resume" && comment.outcome === "applied" && comment.stateMet === "escalated").at(-1)?.receivedAt;
  const revised = comments.filter((comment) => comment.verb === "revise" && comment.outcome === "applied" && comment.stateMet === "awaiting-acceptance").at(-1)?.receivedAt;
  if (resumed === undefined) return revised;
  if (revised === undefined) return resumed;
  return revised > resumed ? revised : resumed;
}

/** Whether an attempt counts toward a retry limit counted from `since`: not aborted, and started after it. */
export function counts(attempt: AttemptRow, since: Date | undefined): boolean {
  return attempt.outcome !== "aborted" && (since === undefined || attempt.startedAt > since);
}

/** The `/resume` text for the role about to run, and the comment its attempt names. */
export interface ResumeGuidance {
  text: string;
  commentId: string;
}

/**
 * The latest `/resume`'s text, while no role has run since it; undefined for a `/resume` without
 * text, or once a role (not a question session or a design check, which has no session) has started an attempt after it. An attempt in
 * Build used it only if it names the comment, as each session given it does.
 */
export async function resumeGuidance(db: Db, workItemId: string): Promise<ResumeGuidance | undefined> {
  const resume = await latestResume(db, workItemId);
  if (resume === undefined) return undefined;
  const text = commandText(resume);
  if (text === "") return undefined;
  const used = (await listAttempts(db, workItemId))
    .filter((attempt) => !QUESTION_STATES.includes(attempt.state) && attempt.role !== DESIGN_CHECK_ROLE && attempt.startedAt > resume.receivedAt)
    .some((attempt) => attempt.state !== "build" || attempt.commentIds.includes(resume.id));
  return used ? undefined : { text, commentId: resume.id };
}

/** The state of Triage's reviewer attempts (add-acceptance-release, "Ledger"). */
export const TRIAGE_STATE = "reviewing";

/**
 * The owner's `/revise` text for a task an acceptance revision reopened (add-acceptance-release,
 * decision 10): for its first build after Triage reopened it, once; undefined otherwise.
 */
export async function revisionGuidance(db: Db, workItemId: string, task: TaskRow): Promise<ResumeGuidance | undefined> {
  if (task.reopenedBy === null) return undefined;
  const attempts = await listAttempts(db, workItemId);
  const reopening = attempts.find((attempt) => attempt.id === task.reopenedBy);
  if (reopening === undefined || reopening.state !== TRIAGE_STATE || reopening.role !== "reviewer") return undefined;
  const since = BigInt(reopening.id);
  if (attempts.some((attempt) => attempt.state === "build" && attempt.taskId === task.taskId && BigInt(attempt.id) > since)) return undefined;
  const revision = (await listComments(db, workItemId)).find((comment) => reopening.commentIds.includes(comment.id) && comment.verb === "revise");
  if (revision === undefined) return undefined;
  const text = commandText(revision);
  return text === "" ? undefined : { text, commentId: revision.id };
}
