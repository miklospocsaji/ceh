/**
 * Design (add-build-loop design, "Worker states"): the architect writes `design.md` and any
 * contracts under the target's contracts path. Its output is accepted once the change passes
 * `openspec validate --strict` and the result its schema (the runner checks both), and its interim
 * forms are the ones design.md lists; each accepted design is committed and pushed, and only then is
 * its attempt succeeded, with the changed contracts as git has them. A design whose contracts are
 * not the ones that last passed is checked first (add-interim-contracts, `design-check.ts`): Design
 * ends with the route `check-design`, the build container runs the target's `base` gates on the commit, and Design runs
 * again and records the check. A failed one goes to the architect's next attempt, and the failure of
 * the last attempt's design escalates; one without an outcome runs once more. Then:
 * - `medium`: a design reviewer runs in a session of its own. `approve` sends the work item to
 *   Plan; `changes-requested` sends the findings to the architect's next attempt.
 * - `large`: the work item waits for the owner's design approval.
 * Design escalates after MAX_DESIGN_ATTEMPTS architect attempts in total, or at once on an
 * `auth-mode-mismatch`. A `small` change comes here only when the build loop found a design flaw,
 * and then takes the `medium` route.
 *
 * Back from the build loop for a design flaw, the architect's first attempt has the flaw's
 * evidence in its prompt, and attempts are counted from the flaw.
 *
 * Back from the owner's `/revise` of a `large` design (add-approval-feedback), the run is a
 * revision: the worktree starts from the branch head, only the architect gets the design's
 * `/revise` comments and answered questions, attempts are counted from the later of the design
 * flaw and the latest `/revise`, the result must say what changed, and the commit says it revises
 * the design. It stays one until a design of it passed its check or needed none.
 *
 * Its state is re-derived from the ledger, so a retried task goes on where the last one ended: with
 * the accepted design's check, its reviewer or its approval, or with the architect when there is no
 * accepted design, or its check or its reviewer refused it. A design that was approved before its
 * check (a resumed work item from before the check) goes on to Plan once it passes. So does a resumed
 * execution (add-work-item-resume): attempts closed `aborted` do not count, a resumed escalation
 * counts from the `/resume`, and the first role to run gets the `/resume` text.
 */
import { join } from "node:path";
import { DesignResult, ReviewResult } from "@ceh/factory-artifacts";
import { closeAttempt, latestEvent, listAttempts, openAttempt, recordEvent, setWorkItemState, type AttemptRow, type Db, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, limitMessage, type RetryEvidence, type Role, type RunRole, type WorkItem } from "@ceh/factory-roles";
import { NotApplicable } from "./approval.ts";
import { changeFiles, changeFolder, currentSpecs, readComplexity, readIfExists } from "./change-files.ts";
import { ACCEPTED_EVENT, acceptedDesigns, checkedCommit, checkEvidence, designCheckDue, isDesignCheck, lastSoundDesign, MAX_CRASHED_CHECKS, openDesignCheck, recordDesignCheck, type DesignCheckContext } from "./design-check.ts";
import { failedChecks, pendingDesignFlaw } from "./design-flaw.ts";
import { escalateWith } from "./escalation.ts";
import { renderEvidence, renderFindings } from "./evidence.ts";
import { NO_WHAT_CHANGED, revisionRun, saysWhatChanged, stageFeedback, type AttemptFailure } from "./feedback.ts";
import { changedFilesSince, commitPaths, commitWithTrailer, ensureWorktree, hasChangesUnder, headCommit, resetToRemoteHead, treeAt, type GitIdentity } from "./git.ts";
import type { Route, Transition, WorkItemState } from "./handler.ts";
import { interimFormProblems } from "./interim-forms.ts";
import { counts, resumeGuidance, retriesSince } from "./resume.ts";

/** Architect attempts per Design, in total, before the work item escalates. */
export const MAX_DESIGN_ATTEMPTS = 3;
/** Reviewer attempts that fail to return a review, in total, before the work item escalates. */
const MAX_REVIEW_FAILURES = 3;

const DESIGN: WorkItemState = "design";
const REVIEW: WorkItemState = "design-review";
const AWAITING_DESIGN: WorkItemState = "awaiting-design-approval";
const PLAN: WorkItemState = "plan";
/** States Design has finished with; a repeated Design does nothing for them. */
const PAST: readonly string[] = [AWAITING_DESIGN, PLAN, "build", "pr-open", "escalated"];

/** The trailer that ties a design commit to its architect attempt, so Design finds it after a crash. */
const ATTEMPT_TRAILER = "Factory-Attempt";

export interface DesignContext extends DesignCheckContext {
  runRole: RunRole;
  architect: Role;
  designReviewer: Role;
  /** The local clone the work item's worktree is added to. */
  repo: string;
  /** The factory's home directory; defaults to `factoryHome()`. */
  home?: string;
  /** The author and committer of the design commit; defaults to `FACTORY_GIT_IDENTITY`. */
  committer?: GitIdentity;
}

export async function design(ctx: DesignContext, item: WorkItemRow): Promise<Transition> {
  if (PAST.includes(item.state)) {
    const route: Route | undefined = item.state === AWAITING_DESIGN ? "owner-review" : item.state === "escalated" ? undefined : "plan";
    return { kind: "advance", workItem: item, ...(route === undefined ? {} : { route }) };
  }
  if (item.state !== "proposal-approved" && item.state !== DESIGN && item.state !== REVIEW) {
    throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not ready for Design`);
  }
  const { db } = ctx;

  const worktree = await ensureWorktree({ repo: ctx.repo, changeId: item.changeId, branch: item.branch, ...(ctx.home === undefined ? {} : { home: ctx.home }) });
  // First, since a revision is answered by a checked design, and its reset drops an unpushed commit.
  await settleOpenAttempts(ctx, item, worktree);
  const stage = await stageFeedback(db, item.id, "design");
  const { revision, since: revisedAt } = item.state === DESIGN ? await revisionRun(db, item.id, DESIGN, stage, lastSoundDesign) : { revision: false, since: undefined };
  if (revision) await resetToRemoteHead(worktree, item.branch, item.changeId);
  const reading = readComplexity(await readIfExists(join(worktree, changeFolder(item.changeId), ".openspec.yaml")));
  if (!reading.ok) {
    return escalateWith(ctx, item, `The factory escalated \`${item.changeId}\` to the owner: ${reading.problem}.`, `unknown x-complexity: ${reading.problem}`);
  }
  const flaw = await pendingDesignFlaw(db, item.id);
  if (reading.complexity === "small" && flaw === undefined) throw new NotApplicable(`work item ${item.changeId} is a small change, which skips Design`);
  const complexity = reading.complexity === "small" ? "medium" : reading.complexity;
  const issue = await ctx.forge.getIssue(item.issueNumber);

  // What counts since the design flaw and the latest `/revise`: the design that stands, and what became of it.
  const since = flaw === undefined ? 0n : BigInt(flaw.attempt.id);
  // An answered `/question` is the architect's too, but no attempt at the design.
  const attempts = (await listAttempts(db, item.id)).filter((attempt) => attempt.state === DESIGN || attempt.state === REVIEW);
  const current = attempts.filter((attempt) => BigInt(attempt.id) > since && (revisedAt === undefined || attempt.startedAt > revisedAt));
  const accepted = acceptedDesigns(current).at(-1);
  const after = accepted === undefined ? [] : current.filter((attempt) => BigInt(attempt.id) > BigInt(accepted.id));
  const failedCheck = after.filter((attempt) => isDesignCheck(attempt) && attempt.failureReason === "base").at(-1);
  const requested = after.filter((attempt) => attempt.state === REVIEW && attempt.outcome === "succeeded").map((attempt) => ReviewResult.parse(attempt.result)).find((review) => review.verdict === "changes-requested");
  const resetAt = await retriesSince(db, item.id);
  let guidance = await resumeGuidance(db, item.id);
  /** The `/resume` text for the first attempt only, and the comment ids that attempt names. */
  const takeGuidance = (commentIds: readonly string[] = []): { input: Partial<WorkItem>; commentIds: string[] } => {
    const taken = guidance;
    guidance = undefined;
    return taken === undefined ? { input: {}, commentIds: [...commentIds] } : { input: { ownerGuidance: { text: taken.text } }, commentIds: [...commentIds, taken.commentId] };
  };

  let workItem = item.state === "proposal-approved" ? await setWorkItemState(db, item.id, DESIGN, { from: item.state }) : item;
  let architectAttempts = current.filter((attempt) => attempt.role === ctx.architect.name && counts(attempt, resetAt)).length;
  let reviewFailures = 0;
  // The failed check stands until the next accepted design, whatever else fails in between.
  const standing = failedCheck === undefined ? undefined : checkEvidence(failedCheck);
  let evidence: RetryEvidence | undefined;
  if (standing !== undefined) evidence = standing;
  else if (requested !== undefined) evidence = changesRequested(requested);
  // A revision answers the owner, not the flaw the design was already revised for.
  else if (flaw !== undefined && architectAttempts === 0 && (!revision || (revisedAt !== undefined && flaw.attempt.startedAt > revisedAt))) evidence = flaw.evidence;
  let needsDesign = accepted === undefined || failedCheck !== undefined || requested !== undefined;

  // Only the architect, on a revision, gets the owner's feedback; the reviewer sees the artifacts only.
  const roleInput = async (forArchitect = false): Promise<WorkItem> => ({
    id: item.id,
    changeId: item.changeId,
    worktree,
    issue: { title: issue.title, body: issue.body },
    changeFiles: await changeFiles(worktree, item.changeId),
    specs: await currentSpecs(worktree),
    ...(forArchitect && revision ? { ownerFeedback: stage.feedback } : {}),
  });

  for (;;) {
    if (needsDesign) {
      if (workItem.state !== DESIGN) workItem = await setWorkItemState(db, item.id, DESIGN, { from: workItem.state });
      if (architectAttempts >= MAX_DESIGN_ATTEMPTS) {
        return failedCheck !== undefined && evidence === standing ? escalateCheck(ctx, workItem, architectAttempts, failedCheck) : escalate(ctx, workItem, architectAttempts, evidence);
      }
      architectAttempts += 1;
      const guided = takeGuidance(revision ? stage.commentIds : []);
      const attempt = await openAttempt(db, { workItemId: item.id, state: DESIGN, role: ctx.architect.name, commentIds: guided.commentIds });
      const check = async (result: unknown) => (revision && !saysWhatChanged(result) ? NO_WHAT_CHANGED : checkInterimForms(ctx, item, worktree, result));
      const outcome = await runArchitect(ctx, item, attempt, worktree, { ...(await roleInput(true)), ...guided.input }, withStanding(evidence, standing), check, revision);
      if (!outcome.ok) {
        evidence = { reason: outcome.failure.reason, evidence: outcome.failure.evidence };
        if (outcome.failure.reason === "auth-mode-mismatch") return escalate(ctx, workItem, architectAttempts, evidence);
        continue;
      }
    }

    const now = await listAttempts(db, item.id);
    const design = acceptedDesigns(now).at(-1);
    if (design === undefined) throw new Error(`work item ${item.changeId} has no accepted design to go on with`);
    if (await designCheckDue(db, item.id)) {
      if (workItem.state !== DESIGN) workItem = await setWorkItemState(db, item.id, DESIGN, { from: workItem.state });
      const crashed = crashedChecks(now, design, resetAt);
      const last = crashed.at(-1);
      const commit = (last === undefined ? undefined : await checkedCommit(db, last)) ?? (await headCommit(worktree));
      if (crashed.length >= MAX_CRASHED_CHECKS) {
        const body = `The factory escalated \`${item.changeId}\` to the owner. The design check, the target's typecheck, lint and unit tests on the design's commit ${commit.slice(0, 7)}, ended ${String(crashed.length)} times in a row without an outcome, so nothing says whether the design is sound. The build task's log has the details; \`/resume\` runs the check again.`;
        return escalateWith(ctx, workItem, body, `the design check ended ${String(crashed.length)} times without an outcome`);
      }
      await openDesignCheck(ctx, item, worktree, commit);
      return { kind: "advance", workItem, route: "check-design" };
    }
    if (await approvedBefore(db, now, design, complexity)) {
      return { kind: "advance", workItem: await setWorkItemState(db, item.id, PLAN, { from: workItem.state }), result: design.result, route: "plan" };
    }
    if (complexity === "large") {
      return { kind: "advance", workItem: await setWorkItemState(db, item.id, AWAITING_DESIGN, { from: workItem.state }), result: design.result, route: "owner-review" };
    }
    if (workItem.state !== REVIEW) workItem = await setWorkItemState(db, item.id, REVIEW, { from: workItem.state });

    // The reviewer starts from the artifacts only, with no evidence: a fresh session every time.
    const guided = takeGuidance();
    const attempt = await openAttempt(db, { workItemId: item.id, state: REVIEW, role: ctx.designReviewer.name, commentIds: guided.commentIds });
    const outcome = await runAttempt(ctx, attempt, ctx.designReviewer, { ...(await roleInput()), ...guided.input }, undefined);
    if (!outcome.ok) {
      reviewFailures += 1;
      if (outcome.failure.reason === "auth-mode-mismatch" || reviewFailures >= MAX_REVIEW_FAILURES) {
        return escalate(ctx, workItem, architectAttempts, { reason: outcome.failure.reason, evidence: outcome.failure.evidence }, "design review", ctx.designReviewer);
      }
      needsDesign = false;
      continue;
    }
    const review = ReviewResult.parse(outcome.result);
    if (review.verdict === "approve") {
      return { kind: "advance", workItem: await setWorkItemState(db, item.id, PLAN, { from: REVIEW }), result: outcome.result, route: "plan" };
    }
    evidence = changesRequested(review);
    workItem = await setWorkItemState(db, item.id, DESIGN, { from: REVIEW });
    needsDesign = true;
  }
}

/**
 * Closes what the last Design left open. A check is recorded from its outcome. An architect whose
 * result was accepted is succeeded if its commit is on the branch, which is pushed (again). Anything
 * else crashed: it counts as failed, and toward the limit.
 */
async function settleOpenAttempts(ctx: DesignContext, item: WorkItemRow, worktree: string): Promise<void> {
  const open = (await listAttempts(ctx.db, item.id)).filter((attempt) => (attempt.state === DESIGN || attempt.state === REVIEW) && attempt.endedAt === null);
  for (const attempt of open) {
    if (isDesignCheck(attempt)) {
      await recordDesignCheck(ctx, attempt);
      continue;
    }
    const pushed = await acceptedResult(ctx, item, attempt, worktree);
    if (pushed === undefined) await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: "error" });
    else {
      await ctx.forge.pushBranch({ worktree, branch: item.branch });
      await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result: pushed.result });
    }
  }
}

/** The accepted result of an open architect attempt whose commit the worktree holds, or that had nothing to commit. */
async function acceptedResult(ctx: DesignContext, item: WorkItemRow, attempt: AttemptRow, worktree: string): Promise<{ result: unknown } | undefined> {
  const data = (await latestEvent(ctx.db, item.id, ACCEPTED_EVENT))?.data as { attempt?: unknown; result?: unknown; committed?: unknown } | undefined;
  if (data?.attempt !== attempt.id) return undefined;
  if (data.committed === true && (await commitWithTrailer(worktree, ctx.target.defaultBranch, trailerOf(attempt))) === undefined) return undefined;
  return { result: data.result };
}

const trailerOf = (attempt: AttemptRow): string => `${ATTEMPT_TRAILER}: ${attempt.id}`;

/** The design's checks that left no outcome, since its last one that did and since the retries started again. */
function crashedChecks(attempts: readonly AttemptRow[], design: AttemptRow, resetAt: Date | undefined): AttemptRow[] {
  const checks = attempts.filter((attempt) => isDesignCheck(attempt) && BigInt(attempt.id) > BigInt(design.id) && counts(attempt, resetAt));
  return checks.slice(checks.findLastIndex((check) => check.failureReason !== "no-outcome") + 1);
}

/** Whether `design` was approved already, before its check: by the owner for a `large` change, by the design reviewer otherwise. */
async function approvedBefore(db: Db, attempts: readonly AttemptRow[], design: AttemptRow, complexity: "medium" | "large"): Promise<boolean> {
  if (complexity === "medium") {
    return attempts.some((attempt) => attempt.state === REVIEW && attempt.outcome === "succeeded" && BigInt(attempt.id) > BigInt(design.id) && ReviewResult.parse(attempt.result).verdict === "approve");
  }
  const { rows } = await db.query(
    "SELECT 1 FROM approvals WHERE work_item_id = $1 AND kind = 'design' AND outcome = 'approved' AND resolved_at > (SELECT ended_at FROM attempts WHERE id = $2)",
    [design.workItemId, design.id],
  );
  return rows.length > 0;
}

function changesRequested(review: ReviewResult): RetryEvidence {
  return { reason: "changes-requested", evidence: renderFindings(review.findings) };
}

/** The last failure, with the design's failed check, which still has to be fixed, after it. */
function withStanding(evidence: RetryEvidence | undefined, standing: RetryEvidence | undefined): RetryEvidence | undefined {
  if (evidence === undefined || standing === undefined || evidence === standing) return evidence;
  return { reason: evidence.reason, evidence: `${evidence.evidence}\n\nAn earlier failure still stands, too. ${standing.evidence}` };
}

type AttemptOutcome = { ok: true; result: unknown } | { ok: false; failure: AttemptFailure };

/**
 * One attempt of a role, closed in the ledger with its result or failure reason. Errors other than
 * AttemptFailed close it and reject.
 */
async function runAttempt(
  ctx: DesignContext,
  attempt: AttemptRow,
  role: Role,
  input: WorkItem,
  evidence: RetryEvidence | undefined,
): Promise<AttemptOutcome> {
  const outcome = await runSession(ctx, attempt, role, input, evidence);
  if (outcome.ok) await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result: outcome.result });
  return outcome;
}

/** The session of an attempt, which stays open when its result is good. */
async function runSession(
  ctx: DesignContext,
  attempt: AttemptRow,
  role: Role,
  input: WorkItem,
  evidence: RetryEvidence | undefined,
  check?: (result: unknown) => Promise<AttemptFailure | undefined>,
): Promise<AttemptOutcome> {
  try {
    const result = await ctx.runRole(role, input, evidence);
    const failure = await check?.(result);
    if (failure === undefined) return { ok: true, result };
    await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: failure.reason });
    return { ok: false, failure };
  } catch (error) {
    if (!(error instanceof AttemptFailed)) {
      await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: "error" });
      throw error;
    }
    await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: error.reason });
    return { ok: false, failure: error };
  }
}

/**
 * The architect's attempt: its session, whose result `check` may fail, then the commit and push of
 * the design, and only then the attempt's success. The result waits in an event meanwhile, so a
 * crash after the push loses no design (`settleOpenAttempts`). An error here leaves the attempt open.
 */
async function runArchitect(
  ctx: DesignContext,
  item: WorkItemRow,
  attempt: AttemptRow,
  worktree: string,
  input: WorkItem,
  evidence: RetryEvidence | undefined,
  check: (result: unknown) => Promise<AttemptFailure | undefined>,
  revision: boolean,
): Promise<AttemptOutcome> {
  const { db } = ctx;
  const { contracts, defaultBranch } = ctx.target;
  const outcome = await runSession(ctx, attempt, ctx.architect, input, evidence, check);
  if (!outcome.ok) return outcome;
  // An `/abort` during the session closed the attempt: its design does not go to the branch.
  if ((await listAttempts(db, item.id)).find((row) => row.id === attempt.id)?.endedAt !== null) throw new Error(`attempt ${attempt.id} is not open`);

  // Which contracts the change's designs changed is git's to say, not the architect's (decision 2).
  const result = { ...(outcome.result as object), contracts: await changedFilesSince(worktree, defaultBranch, contracts) };
  // The architect may write only design.md and the target's contracts path; the commit takes only these.
  const paths = [`${changeFolder(item.changeId)}/design.md`, contracts];
  const committed = await hasChangesUnder(worktree, paths);
  // Contracts are code, so a design that adds or changes them is a feature commit
  // (add-build-loop, "Commits and pull requests say what they hold").
  const what = revision ? "revise the design" : "design the change";
  const subject = (await hasChangesUnder(worktree, [contracts])) ? `feat(${item.changeId}): ${what} and its contracts` : `docs(${item.changeId}): ${what}`;
  await commitPaths({
    worktree,
    paths,
    ...(ctx.committer === undefined ? {} : { identity: ctx.committer }),
    message: `${subject}\n\nWritten by the ${ctx.architect.name} role for issue #${String(item.issueNumber)}.\n\n${trailerOf(attempt)}`,
  });
  await recordEvent(db, item.id, ACCEPTED_EVENT, { attempt: attempt.id, result, committed, contracts: await treeAt(worktree, "HEAD", contracts) });
  await ctx.forge.pushBranch({ worktree, branch: item.branch });
  await closeAttempt(db, attempt.id, { outcome: "succeeded", result });
  return { ok: true, result };
}

/** Compares the result's interim forms with design.md and the contract files, which are read from git (add-interim-contracts, decision 2). */
async function checkInterimForms(ctx: DesignContext, item: WorkItemRow, worktree: string, result: unknown): Promise<AttemptFailure | undefined> {
  const forms = DesignResult.parse(result).interimForms;
  const designMd = (await readIfExists(join(worktree, changeFolder(item.changeId), "design.md"))) ?? "";
  const { contracts, defaultBranch } = ctx.target;
  const changed = forms.length === 0 ? [] : await changedFilesSince(worktree, defaultBranch, contracts);
  const problems = interimFormProblems(designMd, forms, contracts, changed);
  return problems.length === 0 ? undefined : { reason: "invalid-result", evidence: problems.join("\n") };
}

/** The last attempt's design failed its check: the comment names the failed checks and quotes their output, already fenced. */
async function escalateCheck(ctx: DesignContext, item: WorkItemRow, used: number, check: AttemptRow): Promise<Transition> {
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner. The design failed after ${String(used)} architect attempt(s): the last design's commit fails the target's own checks, so nothing can be built on it.`,
    failedChecks(check.gates),
  ].join("\n\n");
  return escalateWith(ctx, item, body, `design escalated after ${String(used)} architect attempt(s): base`);
}

async function escalate(ctx: DesignContext, item: WorkItemRow, used: number, last: RetryEvidence | undefined, what = "design", role: Role = ctx.architect): Promise<Transition> {
  const reason = last?.reason ?? "no attempts left";
  const limit = limitMessage(role, last?.reason);
  const summary =
    last?.reason === "auth-mode-mismatch"
      ? `The ${what} attempt failed with \`auth-mode-mismatch\`, which is never retried.`
      : last?.reason === "changes-requested"
        ? `The design reviewer requested changes to each of ${String(used)} designs.`
        : `The ${what} failed after ${String(used)} architect attempt(s)${last === undefined ? "" : `; the last one failed with \`${last.reason}\``}.${limit === undefined ? "" : ` ${limit}`}`;
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner. ${summary}`,
    ...(last === undefined ? [] : [last.reason === "changes-requested" ? "The last findings:" : "Evidence from the last attempt:", last.reason === "changes-requested" ? last.evidence : renderEvidence(last.evidence)]),
  ].join("\n\n");
  return escalateWith(ctx, item, body, `${what} escalated after ${String(used)} architect attempt(s): ${reason}`);
}
