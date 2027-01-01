/**
 * Triage's first step (fix-revise-updates-spec, decisions 1 to 4, 8 and 13): the proposal author, in
 * its mode for an acceptance revision, changes what the owner's `/revise` contradicts in the change's
 * documents and in those the target names, before the reviewer maps the comment.
 *
 * Each attempt starts from the branch head, in state `reviewing`, and names the comment and the
 * `/resume`s whose text it got. The runner has validated the change; the worker then checks the
 * worktree against the head it started from:
 * - only the mode's writable paths differ (`diff-check`), and no file was created, deleted or emptied
 * - the result's `changed` agrees with that (`invalid-result`)
 * - the scenarios of every delta spec, by title and place, and the tasks in `tasks.md`, are as before, since the
 *   plan and the tests are tied to them (`invalid-change`)
 * - the specs also pass once archived (`invalid-change`)
 * A passed attempt is closed with its result, then committed in one commit with the trailer
 * `Factory-Revision: <attempt id>` and pushed; one that changed nothing makes no commit. So a
 * succeeded attempt that changed something counts only if the branch has its commit: Triage died
 * in between otherwise, and the session runs again.
 */
import { join } from "node:path";
import { SpecRevisionResult } from "@ceh/factory-artifacts";
import { closeAttempt, listTasks, openAttempt, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, diffCheck, proposalRevisionRole, renderSpecRevisionPrompt, writableFor, type PromptArtifact, type RetryEvidence, type Role, type RunRole } from "@ceh/factory-roles";
import { revisionDocuments } from "@ceh/factory-target";
import { archivedSpecProblems } from "./archived-specs.ts";
import { changeFiles, changeFolder, readIfExists } from "./change-files.ts";
import { commandText, type AttemptFailure } from "./feedback.ts";
import { commitPaths, commitWithTrailer, headCommit, restoreWorktree, worktreeChanges, type GitIdentity } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { counts, retriesSince, TRIAGE_STATE, type TriageProgress } from "./resume.ts";
import { revisedTasksProblem } from "./revised-tasks.ts";

/** Attempts of each of Triage's two steps per acceptance revision before the work item escalates. */
export const MAX_TRIAGE_ATTEMPTS = 3;
/** Failures that are never retried: a limit, which only a changed YAML line moves, and a wrong auth mode. */
export const NO_RETRY: readonly string[] = ["max-turns", "budget", "auth-mode-mismatch"];
/** The trailer that ties the commit to the attempt, so a repeated Triage finds it. */
const REVISION_TRAILER = "Factory-Revision";

export interface SpecRevisionContext extends HandlerContext {
  runRole: RunRole;
  /** The proposal author as for a proposal; Triage runs its mode for an acceptance revision. */
  proposalAuthor: Role;
  committer?: GitIdentity;
}

/** How one of Triage's steps ended without a result: the role as it ran, its attempts, and the last failure. */
export interface StepFailure {
  role: Role;
  used: number;
  last: RetryEvidence | undefined;
}

export type SpecRevisionOutcome = { kind: "revised"; attempt: AttemptRow } | { kind: "failed"; failure: StepFailure };

/** The attempts of the acceptance `/revise` whose commit the branch has, oldest first. */
export async function committedRevisions(ctx: SpecRevisionContext, worktree: string, progress: TriageProgress): Promise<AttemptRow[]> {
  const found: AttemptRow[] = [];
  for (const attempt of progress.attempts) {
    if (attempt.role !== ctx.proposalAuthor.name || attempt.outcome !== "succeeded" || !SpecRevisionResult.parse(attempt.result).changed) continue;
    if ((await commitWithTrailer(worktree, ctx.target.defaultBranch, `${REVISION_TRAILER}: ${attempt.id}`)) !== undefined) found.push(attempt);
  }
  return found;
}

/**
 * The revision of the specs that the comment can be mapped on: the one made already, if it is on the
 * branch and was given every `/resume` text that Triage gets now, or a new one.
 */
export async function reviseSpecs(ctx: SpecRevisionContext, item: WorkItemRow, worktree: string, progress: TriageProgress): Promise<SpecRevisionOutcome> {
  const { revise, revision, resumes } = progress;
  if (revision !== undefined && resumes.every((resume) => revision.commentIds.includes(resume.id))) {
    const onBranch = !SpecRevisionResult.parse(revision.result).changed || (await committedRevisions(ctx, worktree, progress)).some((attempt) => attempt.id === revision.id);
    if (onBranch) return { kind: "revised", attempt: revision };
  }

  const { db } = ctx;
  const role = proposalRevisionRole(ctx.proposalAuthor, ctx.target);
  const head = await headCommit(worktree);
  const issue = await ctx.forge.getIssue(item.issueNumber);
  const resetAt = await retriesSince(db, item.id);
  const since = BigInt(revision?.id ?? 0);
  let used = progress.attempts.filter((attempt) => attempt.role === role.name && BigInt(attempt.id) > since && counts(attempt, resetAt)).length;
  let last: RetryEvidence | undefined;
  while (used < MAX_TRIAGE_ATTEMPTS) {
    used += 1;
    await restoreWorktree(worktree, head);
    const before = await changeFiles(worktree, item.changeId);
    const prompt = renderSpecRevisionPrompt({
      changeId: item.changeId,
      commit: head,
      revision: commandText(revise),
      guidance: resumes.map(commandText),
      issue: { title: issue.title, body: issue.body },
      changeFiles: before,
      documents: await documents(ctx, worktree),
      ...(last === undefined ? {} : { evidence: last }),
    });
    const attempt = await openAttempt(db, { workItemId: item.id, state: TRIAGE_STATE, role: role.name, commentIds: [revise.id, ...resumes.map((resume) => resume.id)] });
    let outcome: SpecRevisionResult | AttemptFailure;
    try {
      const result = await ctx.runRole(role, { id: item.id, changeId: item.changeId, worktree, issue: { title: issue.title, body: issue.body }, changeFiles: [], specs: [], prompt, attemptId: attempt.id }, last);
      outcome = await check(ctx, item, role, worktree, head, before, result);
    } catch (error) {
      if (!(error instanceof AttemptFailed)) {
        await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "error" });
        throw error;
      }
      outcome = { reason: error.reason, evidence: error.evidence };
    }
    if (!("reason" in outcome)) {
      const closed = await closeAttempt(db, attempt.id, { outcome: "succeeded", result: outcome });
      if (outcome.changed) await commit(ctx, item, worktree, closed);
      return { kind: "revised", attempt: closed };
    }
    await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: outcome.reason });
    last = { reason: outcome.reason, evidence: outcome.evidence };
    if (NO_RETRY.includes(outcome.reason)) break;
  }
  await restoreWorktree(worktree, head);
  return { kind: "failed", failure: { role, used, last } };
}

/** The target's documents a revision may correct, those that exist, as the worktree holds them. */
async function documents(ctx: SpecRevisionContext, worktree: string): Promise<PromptArtifact[]> {
  const found: PromptArtifact[] = [];
  for (const path of revisionDocuments(ctx.target)) {
    const content = await readIfExists(join(worktree, path));
    if (content !== undefined) found.push({ path, content });
  }
  return found;
}

/** The session's result if the worktree holds an acceptable revision of `head`, otherwise why not; `before` is the change folder at `head`. */
async function check(ctx: SpecRevisionContext, item: WorkItemRow, role: Role, worktree: string, head: string, before: readonly PromptArtifact[], result: unknown): Promise<SpecRevisionResult | AttemptFailure> {
  const { passed, outside } = await diffCheck(worktree, head, writableFor(role, item.changeId));
  if (!passed) return { reason: "diff-check", evidence: `These paths are not yours to change, so nothing was committed: ${outside.join(", ")}.` };
  const changes = await worktreeChanges(worktree, head);
  const named = (status: string) => changes.filter((change) => change.status === status).map((change) => change.path);
  const [created, deleted] = [named("A"), named("D")];
  if (created.length > 0 || deleted.length > 0) {
    return {
      reason: "invalid-change",
      evidence: [
        ...(created.length === 0 ? [] : [`These files are new: ${created.join(", ")}.`]),
        ...(deleted.length === 0 ? [] : [`These files are gone: ${deleted.join(", ")}.`]),
        "A revision changes only files that exist already: the change keeps its documents and its capabilities.",
      ].join("\n"),
    };
  }

  const emptied: string[] = [];
  for (const { path } of changes) if (((await readIfExists(join(worktree, path))) ?? "").trim() === "") emptied.push(path);
  if (emptied.length > 0) return { reason: "invalid-change", evidence: `These files are empty now: ${emptied.join(", ")}. A revision empties no file.` };

  const parsed = SpecRevisionResult.safeParse(result);
  if (!parsed.success) return { reason: "invalid-result", evidence: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n") };
  if (parsed.data.changed !== changes.length > 0) {
    return {
      reason: "invalid-result",
      evidence: parsed.data.changed ? "The result says `changed: true`, but no file differs from before the session." : `The result says \`changed: false\`, but these files differ from before the session: ${changes.map((change) => change.path).join(", ")}.`,
    };
  }
  if (!parsed.data.changed) return parsed.data;

  const after = await changeFiles(worktree, item.changeId);
  const tasksMd = (files: readonly PromptArtifact[]) => files.find((file) => file.path === `${changeFolder(item.changeId)}/tasks.md`)?.content ?? "";
  const problems = [...scenarioProblems(item.changeId, before, after), revisedTasksProblem(tasksMd(before), tasksMd(after), await listTasks(ctx.db, item.id))].filter((problem) => problem !== undefined);
  if (problems.length > 0) return { reason: "invalid-change", evidence: problems.join("\n") };
  const archived = await archivedSpecProblems({ worktree, changeId: item.changeId });
  return archived === undefined ? parsed.data : { reason: "invalid-change", evidence: archived };
}

interface SpecScenario {
  title: string;
  /** Its requirement's heading; empty outside one. */
  requirement: string;
}

/**
 * How the scenarios of each delta spec differ from before: their titles, how often each comes, the
 * requirement each is under, and their order. A requirement's own heading may change, as long as its
 * scenarios stay under it.
 */
export function scenarioProblems(changeId: string, before: readonly PromptArtifact[], after: readonly PromptArtifact[]): string[] {
  const specs = `${changeFolder(changeId)}/specs/`;
  const problems = before
    .filter(({ path }) => path.startsWith(specs) && path.endsWith("/spec.md"))
    .flatMap(({ path, content }) => fileProblems(path, scenariosOf(content), scenariosOf(after.find((file) => file.path === path)?.content ?? "")));
  return problems.length === 0 ? [] : [...problems, "A revision keeps every scenario under its title, once and in its place: the plan and the tests are tied to them."];
}

function fileProblems(path: string, old: readonly SpecScenario[], now: readonly SpecScenario[]): string[] {
  const nameBefore = requirementsBefore(old, now);
  const problems = [...new Set([...old, ...now].map((scenario) => scenario.title))].flatMap((title) => {
    const [was, is] = [old, now].map((all) => all.filter((scenario) => scenario.title === title).map((scenario) => scenario.requirement)) as [string[], string[]];
    if (is.length === 0) return [`The scenario "${title}" is gone from \`${path}\`.`];
    if (was.length === 0) return [`The scenario "${title}" is new in \`${path}\`.`];
    if (was.length !== is.length) return [`The scenario "${title}" appears ${times(is.length)} in \`${path}\`; before it was there ${times(was.length)}.`];
    const at = was.findIndex((requirement, i) => nameBefore.get(is[i] ?? "") !== requirement);
    return at === -1 ? [] : [`The scenario "${title}" moved from the requirement "${was[at] ?? ""}" to "${is[at] ?? ""}" in \`${path}\`.`];
  });
  if (problems.length > 0) return problems;
  const misplaced = old.find((scenario, i) => now[i]?.title !== scenario.title);
  return misplaced === undefined ? [] : [`The scenario "${misplaced.title}" is no longer at its place in \`${path}\`.`];
}

/** What each requirement that holds scenarios now was called before: a new heading renames the one that was at its place, if that one is gone. */
function requirementsBefore(old: readonly SpecScenario[], now: readonly SpecScenario[]): Map<string, string | undefined> {
  const [was, is] = [old, now].map((all) => [...new Set(all.map((scenario) => scenario.requirement))]) as [string[], string[]];
  return new Map(
    is.map((requirement, i) => {
      if (was.includes(requirement)) return [requirement, requirement];
      const replaced = was[i];
      return [requirement, replaced === undefined || is.includes(replaced) ? undefined : replaced];
    }),
  );
}

/** Every scenario of a delta spec in order, repeated titles included, which `parseScenarios` drops. */
function scenariosOf(content: string): SpecScenario[] {
  const found: SpecScenario[] = [];
  let requirement = "";
  for (const line of content.split(/\r?\n/)) {
    const title = /^####\s+Scenario:\s*(.+?)\s*$/.exec(line)?.[1];
    if (title !== undefined) found.push({ title, requirement });
    else if (/^#{1,3}\s/.test(line)) requirement = /^###\s+Requirement:\s*(.+?)\s*$/.exec(line)?.[1] ?? "";
  }
  return found;
}

const times = (n: number): string => (n === 1 ? "once" : n === 2 ? "twice" : `${String(n)} times`);

/** One commit of the change folder and the target's documents, pushed. */
async function commit(ctx: SpecRevisionContext, item: WorkItemRow, worktree: string, attempt: AttemptRow): Promise<void> {
  await commitPaths({
    worktree,
    paths: [changeFolder(item.changeId), ...revisionDocuments(ctx.target)],
    message: `docs(${item.changeId}): revise the specs for the owner's revision\n\nRevised by the ${attempt.role} role after the owner's /revise at acceptance on issue #${String(item.issueNumber)}.\n\n${REVISION_TRAILER}: ${attempt.id}`,
    ...(ctx.committer === undefined ? {} : { identity: ctx.committer }),
  });
  await ctx.forge.pushBranch({ worktree, branch: item.branch });
}
