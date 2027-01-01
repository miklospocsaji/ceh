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
 * - A `/resume` while an acceptance `/revise` is not finished belongs to that `/revise`: Triage's
 *   sessions get its text, also when another `/resume` came before they ran, and Review sees it
 *   beside the comment (fix-revise-updates-spec).
 *   `triageProgress` tells from the ledger how far the latest `/revise` came, and
 *   `unfinishedRevision` whether a `/resume` finishes it first.
 * - A task sent back to its test author goes on where it stopped: with the test author until its
 *   corrected tests are committed, then with the check of the last patch (`build-history.ts`).
 */
import { latestApproval, listAttempts, listComments, type AttemptRow, type CommentRow, type Db, type TaskRow, type WorkItemRow } from "@ceh/factory-ledger";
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
 * When the review and QA round counts start again: the latest of `retriesSince`, the last applied
 * `/revise` at acceptance (add-acceptance-release, decision 9) and the last successful revision of
 * the specs (fix-revise-updates-spec, decision 6), which a resumed Triage may make long after its
 * `/revise`. The owner started the round, and the 5 revisions and the budget bound it.
 */
export async function roundsSince(db: Db, workItemId: string): Promise<Date | undefined> {
  const revised = acceptanceRevises(await listComments(db, workItemId)).at(-1)?.receivedAt;
  const specs = (await listAttempts(db, workItemId)).filter((attempt) => isSpecRevision(attempt) && attempt.outcome === "succeeded").at(-1)?.endedAt;
  const moments = [await retriesSince(db, workItemId), revised, specs ?? undefined].filter((moment) => moment !== undefined);
  return moments.sort((a, b) => a.getTime() - b.getTime()).at(-1);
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
 * The latest `/resume`'s text, while no role has used it (`wasUsed`); undefined for a `/resume`
 * without text.
 */
export async function resumeGuidance(db: Db, workItemId: string): Promise<ResumeGuidance | undefined> {
  const resume = await latestResume(db, workItemId);
  if (resume === undefined) return undefined;
  const text = commandText(resume);
  if (text === "") return undefined;
  return wasUsed(resume, await listAttempts(db, workItemId)) ? undefined : { text, commentId: resume.id };
}

/**
 * Whether a role has taken a `/resume`'s text: one (not a question session or a design check, which
 * has no session) has started an attempt after it. An attempt in Build used it only if it names the
 * comment, as each session given it does.
 */
function wasUsed(resume: CommentRow, attempts: readonly AttemptRow[]): boolean {
  return attempts
    .filter((attempt) => !QUESTION_STATES.includes(attempt.state) && attempt.role !== DESIGN_CHECK_ROLE && attempt.startedAt > resume.receivedAt)
    .some((attempt) => attempt.state !== "build" || attempt.commentIds.includes(resume.id));
}

/** The state of Triage's attempts: the proposal author's, which revise the specs, and the reviewer's, which map the comment. */
export const TRIAGE_STATE = "reviewing";
const SPEC_REVISER = "proposal-author";
const MAPPER = "reviewer";

const isSpecRevision = (attempt: AttemptRow): boolean => attempt.state === TRIAGE_STATE && attempt.role === SPEC_REVISER;
const isMapping = (attempt: AttemptRow): boolean => attempt.state === TRIAGE_STATE && attempt.role === MAPPER;

/** The applied `/revise`s at acceptance, oldest first. */
function acceptanceRevises(comments: readonly CommentRow[]): CommentRow[] {
  return comments.filter((comment) => comment.verb === "revise" && comment.outcome === "applied" && comment.stateMet === "awaiting-acceptance");
}

/** The `/resume`s whose text Triage was given for a `/revise`, oldest first: those its attempts name beside it. */
function resumesGiven(comments: readonly CommentRow[], attempts: readonly AttemptRow[], revise: CommentRow): CommentRow[] {
  const named = new Set(attempts.filter((attempt) => attempt.state === TRIAGE_STATE && attempt.commentIds.includes(revise.id)).flatMap((attempt) => attempt.commentIds));
  return comments.filter((comment) => comment.verb === "resume" && named.has(comment.id));
}

/** How far Triage came with the latest applied `/revise` at acceptance, from the ledger only. */
export interface TriageProgress {
  revise: CommentRow;
  /** Every Triage attempt for it, oldest first: the spec revisions and the mappings. */
  attempts: AttemptRow[];
  /**
   * The latest successful revision of the specs. With `changed: true` its commit may be missing,
   * when Triage died before the push: only the branch tells.
   */
  revision: AttemptRow | undefined;
  /**
   * The latest successful mapping made on that revision; undefined for one from before it. A mapping
   * runs only once the revision is on the branch, so the `/revise` is finished in both steps.
   */
  mapping: AttemptRow | undefined;
  /**
   * The `/resume`s with text that Triage gets with the comment, oldest first: those given before,
   * and of the ones after the `/revise` the latest and each earlier one that no role has used, such
   * as when an `/abort` and another `/resume` came before a session started.
   */
  resumes: CommentRow[];
}

/** The latest applied acceptance `/revise` and what Triage did with it; undefined without one. */
export async function triageProgress(db: Db, workItemId: string): Promise<TriageProgress | undefined> {
  const comments = await listComments(db, workItemId);
  const revise = acceptanceRevises(comments).at(-1);
  if (revise === undefined) return undefined;
  const all = await listAttempts(db, workItemId);
  const attempts = all.filter((attempt) => attempt.state === TRIAGE_STATE && attempt.commentIds.includes(revise.id));
  const succeeded = attempts.filter((attempt) => attempt.outcome === "succeeded");
  const revision = succeeded.filter(isSpecRevision).at(-1);
  const mapping = revision === undefined ? undefined : succeeded.filter((attempt) => isMapping(attempt) && BigInt(attempt.id) > BigInt(revision.id)).at(-1);
  const given = new Set(resumesGiven(comments, attempts, revise).map((comment) => comment.id));
  const latest = await latestResume(db, workItemId);
  const isNew = (comment: CommentRow) =>
    comment.verb === "resume" && comment.outcome === "applied" && comment.receivedAt > revise.receivedAt && commandText(comment) !== "" && (comment.id === latest?.id || !wasUsed(comment, all));
  return { revise, attempts, revision, mapping, resumes: comments.filter((comment) => given.has(comment.id) || isNew(comment)) };
}

/**
 * What Triage still has to do for the latest applied acceptance `/revise`:
 * - `unmapped`: no mapping succeeded on a successful revision of the specs, as for one that the
 *   factory mapped before it could revise specs. A session has to run.
 * - `unapplied`: the mapping succeeded, but Triage stopped before the work item became `build`. Its
 *   tasks are still to be reopened, with no session.
 */
export type UnfinishedRevision = "unmapped" | "unapplied";

/**
 * Whether a `/resume` of this work item finishes an acceptance `/revise` in Triage first
 * (fix-revise-updates-spec, decisions 7 and 13), from the ledger only: undefined without such a
 * `/revise`, once its tasks were reopened, and once acceptance was asked for again after it.
 * Whether the pull request is merged, which comes before this, only the forge tells.
 */
export async function unfinishedRevision(db: Db, item: WorkItemRow): Promise<UnfinishedRevision | undefined> {
  const progress = await triageProgress(db, item.id);
  if (progress === undefined) return undefined;
  const asked = await latestApproval(db, item.id, "acceptance");
  if (asked !== undefined && asked.requestedAt > progress.revise.receivedAt) return undefined;
  const { mapping } = progress;
  if (mapping === undefined) return "unmapped";
  // An applied mapping made the work item `build`, and it comes back to `reviewing` only once its tasks were built.
  if ((item.stoppedIn ?? item.state) !== TRIAGE_STATE) return undefined;
  const built = (await listAttempts(db, item.id)).some((attempt) => attempt.state === "build" && BigInt(attempt.id) > BigInt(mapping.id));
  return built ? undefined : "unapplied";
}

/** Every applied `/revise` at acceptance, oldest first, with the `/resume` texts Triage was given for it: Review's `revisions.md`. */
export async function ownerRevisions(db: Db, workItemId: string): Promise<{ text: string; guidance: string[] }[]> {
  const comments = await listComments(db, workItemId);
  const attempts = await listAttempts(db, workItemId);
  return acceptanceRevises(comments).map((revise) => ({ text: commandText(revise), guidance: resumesGiven(comments, attempts, revise).map(commandText) }));
}

/**
 * The owner's `/revise` text for a task an acceptance revision reopened (add-acceptance-release,
 * decision 10): for its first build after Triage reopened it, once; undefined otherwise.
 */
export async function revisionGuidance(db: Db, workItemId: string, task: TaskRow): Promise<ResumeGuidance | undefined> {
  if (task.reopenedBy === null) return undefined;
  const attempts = await listAttempts(db, workItemId);
  const reopening = attempts.find((attempt) => attempt.id === task.reopenedBy);
  if (reopening === undefined || !isMapping(reopening)) return undefined;
  const since = BigInt(reopening.id);
  if (attempts.some((attempt) => attempt.state === "build" && attempt.taskId === task.taskId && BigInt(attempt.id) > since)) return undefined;
  const revision = (await listComments(db, workItemId)).find((comment) => reopening.commentIds.includes(comment.id) && comment.verb === "revise");
  if (revision === undefined) return undefined;
  const text = commandText(revision);
  return text === "" ? undefined : { text, commentId: revision.id };
}
