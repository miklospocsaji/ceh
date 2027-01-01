/**
 * Step (add-build-loop design, "Worker states"): one move of a task's build, rebuilt from the
 * ledger every time, so a repeated or retried `step` is safe.
 *
 * 1. Record the task's open build attempt, if any: its `outcome.json`, `messages.jsonl` and
 *    gates result. The patch is re-checked against the role's writable globs; a passed one is
 *    applied, committed as the bot and pushed (the implementer's with the task's tick), and an
 *    implementer's ticks the task in the ledger. A failed green gate is labelled by the failure
 *    classifier; other failures are labelled here, without a classifier. A build that left no
 *    outcome is `no-outcome`, labelled `infra`.
 * 2. Decide from the task's attempts what comes next: a ticked task is done; a design flaw sends
 *    the work item back to Design; too many failures escalate; otherwise the next build's
 *    `input.json` and the task's `next.json` are written, then its attempt is opened.
 *
 * A contract task, with no source files (add-contract-tasks): its scenarios are the architect's
 * contracts', so only the test author builds it, its gates are green, and its passed attempt
 * commits the tests with the tick and finishes the task. Reopened, it starts with the test author.
 *
 * A task that finishes an interim form of a contract (add-interim-contracts): its implementer may
 * write that contract file, by the plan and the design in the ledger, and every build of it gets the
 * forms. An implementer runs for it even when its tests all passed at once.
 *
 * A return (add-test-defect-route): a green gate the classifier labels `test-defect` sends the task
 * back to its test author, from the branch head, with what failed, the implementer's notes and its
 * patch. Once its corrected tests pass the red gate and are committed, the gates run on the last
 * session's patch at the new head, with no session: a pass finishes the task, a failure is
 * classified like any other, and a patch that does not apply (`patch-conflict`) is a `bug` for the
 * implementer. At most MAX_TEST_RETURNS per task; each starts both roles' attempts again, but not
 * the `infra` count or the one re-run. When the re-run after `flaky` fails in what failed before,
 * the classifier is told so, and a second `flaky` is recorded as `bug`. An escalation quotes the
 * last session's notes and says how often the task went back; one on the test author's failed
 * attempts quotes its last session's notes first. `build-history.ts` has the counts.
 *
 * The returned test author also gets the tests its red gate had accepted as passing already: once it
 * has seen a patch that changed something, only those may be declared again (fix-red-gate-built-scenarios, decision 4).
 *
 * A retried session gets its role's last failure in full and up to MAX_EARLIER_FAILURES before it,
 * each cut (fix-red-gate-built-scenarios, decision 6); an escalation quotes only the last.
 *
 * Limits per task: MAX_TEST_AUTHOR_ATTEMPTS failed test author attempts, MAX_IMPLEMENTER_ATTEMPTS
 * implementer sessions and MAX_INFRA_FAILURES `infra` labels. Builds after `infra` and the
 * gates-only runs count toward neither role's limit.
 *
 * After a `/resume` (add-work-item-resume): an attempt closed `aborted` counts for nothing; a
 * resumed escalation's limits and last label start again from the `/resume`, while its committed
 * tests, the failures' evidence and an unfinished return carry over; and the first session gets
 * the `/resume` text in its `input.json`, never in the execution. A gates-only run gets none.
 *
 * A task a review reopened (add-reviewer, "Step after a reopen"): its limits count from the
 * reopening; it starts with the implementer, or with the test author when a finding for it is about
 * a test; and every build of it gets the review's findings for it and runs the red gate in its
 * fix-round form. Re-planned after a review's design flaw, it starts with the test author. An
 * escalation after a session stopped on a limit names the limit (D9). An unfinished task that an owner
 * revision took over (fix-revise-updates-spec, decision 6) is built the same way, from the mapping on:
 * its builds get the mapping's findings for it, possibly none, and never the earlier ones.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { BuildOutcome, ClassificationResult, GatesResult, ImplementationResult, TestResult } from "@ceh/factory-artifacts";
import {
  closeAttempt,
  incrementDesignFlaws,
  LedgerRecorder,
  listAttempts,
  listMessages,
  listTasks,
  markTaskDone,
  openAttempt,
  setAttemptClassification,
  setWorkItemState,
  type AttemptRow,
  type FailureReason,
  type TaskRow,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import { CodeReviewResult, QaRunReport, type CodeReviewFinding, type QaBuildFindings } from "@ceh/factory-artifacts";
import { AttemptFailed, isContractFile, isWritable, limitMessage, renderClassifierPrompt, replayMessages, writableFor, type RanAgain, type RetryEvidence, type ReturnedTask, type Role, type RunRole } from "@ceh/factory-roles";
import { NotApplicable } from "./approval.ts";
import { acceptedTests, evidenceOf, MAX_IMPLEMENTER_ATTEMPTS, MAX_INFRA_FAILURES, MAX_TEST_AUTHOR_ATTEMPTS, MAX_TEST_RETURNS, repeatedFailures, replay, type History } from "./build-history.ts";
import { isContractTask, nextBuildKey, taskPrefix, type ArtifactStore, type NextBuild } from "./build-io.ts";
import { classificationOf } from "./design-flaw.ts";
import { escalateWith } from "./escalation.ts";
import { cutStart, fence, NOTES_LIMIT, PATCH_LIMIT } from "./evidence.ts";
import { commitPaths, ensureWorktree, type GitIdentity } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { grantedContractFiles, taskInterimForms } from "./interim-forms.ts";
import { QA_ROLE, qaFindingsFor } from "./qa-run.ts";
import { resumeGuidance, retriesSince, revisionGuidance, TRIAGE_STATE } from "./resume.ts";

export { MAX_IMPLEMENTER_ATTEMPTS, MAX_INFRA_FAILURES, MAX_TEST_AUTHOR_ATTEMPTS };

const run = promisify(execFile);
const MAX_BUFFER = 256 * 1024 * 1024;

/** Design flaws per work item: the next one escalates. */
export const MAX_DESIGN_FLAWS = 2;

/** How many repeated failures a label or a prompt lists. */
const MAX_REPEATED = 20;

/** Git's modes of a regular file, and of a deleted one. */
const REGULAR_MODES: readonly string[] = ["100644", "100755", "000000"];

const BUILD = "build";
const TEST_AUTHOR = "test-author";
/** The trailer that ties a task commit to the build attempt it came from, so a repeated step finds it. */
const ATTEMPT_TRAILER = "Factory-Attempt";

export interface StepContext extends HandlerContext {
  /** Runs the failure classifier, which runs in the worker. */
  runRole: RunRole;
  classifier: Role;
  /** The build roles, for their names and writable globs. */
  testAuthor: Role;
  implementer: Role;
  store: ArtifactStore;
  /** What the build container clones, with no token. */
  cloneUrl: string;
  /** The local clone the work item's worktree is added to. */
  repo: string;
  /** The factory's home directory; defaults to `factoryHome()`. */
  home?: string;
  /** The author and committer of task commits; defaults to `FACTORY_GIT_IDENTITY`. */
  committer?: GitIdentity;
}

/**
 * - `done`: the task is ticked (exit 0).
 * - `build`: the next build's input is written; `afterWait` asks for a wait first (exit 20 or 21).
 * - `design-flaw`: the work item goes back to Design (exit 13).
 * - `escalate`: the work item is escalated (exit 3).
 */
export type StepResult =
  | { kind: "done"; workItem: WorkItemRow }
  | { kind: "build"; workItem: WorkItemRow; afterWait: boolean }
  | { kind: "design-flaw"; workItem: WorkItemRow }
  | { kind: "escalate"; workItem: WorkItemRow; reason: string };

export async function step(ctx: StepContext, item: WorkItemRow, taskId: string): Promise<StepResult> {
  const task = await findTask(ctx, item, taskId);
  if (task.status === "done") return { kind: "done", workItem: item };
  if (item.state !== BUILD) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not building`);

  const worktree = await ensureWorktree({ repo: ctx.repo, changeId: item.changeId, branch: item.branch, ...(ctx.home === undefined ? {} : { home: ctx.home }) });
  await syncWorktree(worktree, item.branch);

  for (const attempt of (await taskAttempts(ctx, item, task)).filter((a) => a.endedAt === null)) {
    if (attempt.role === ctx.classifier.name) await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: "error" });
    else await record(ctx, item, task, attempt, worktree);
  }

  const current = await findTask(ctx, item, taskId);
  if (current.status === "done") return { kind: "done", workItem: item };
  return decide(ctx, item, current, worktree);
}

async function findTask(ctx: StepContext, item: WorkItemRow, taskId: string): Promise<TaskRow> {
  const task = (await listTasks(ctx.db, item.id)).find((row) => row.taskId === taskId);
  if (task === undefined) throw new NotApplicable(`task ${taskId} is not in the plan of ${item.changeId}`);
  return task;
}

/** The task's attempts since its plan or, for a task a review reopened, since the reopening, in order: build attempts and classifier attempts. */
async function taskAttempts(ctx: StepContext, item: WorkItemRow, task: TaskRow): Promise<AttemptRow[]> {
  const since = startOf(task);
  return (await listAttempts(ctx.db, item.id)).filter((attempt) => attempt.state === BUILD && attempt.taskId === task.taskId && BigInt(attempt.id) > since);
}

/** Where a task's build starts: the later of its plan attempt and the review attempt that reopened it. */
function startOf(task: TaskRow): bigint {
  const plan = BigInt(task.planAttemptId);
  const reopened = task.reopenedBy === null ? 0n : BigInt(task.reopenedBy);
  return reopened > plan ? reopened : plan;
}

/**
 * What a reopened task's builds get from the review or the QA report that reopened it; undefined
 * for a task never reopened.
 */
export interface FixRound {
  /** A review's findings for the task. */
  findings?: CodeReviewFinding[];
  /** A QA report's failed scenarios and findings for the task (add-qa-explorer, decision 9). */
  qa?: QaBuildFindings;
  /** The test author runs first: the task was re-planned, or a review finding for it is about a test. */
  testFirst: boolean;
}

export async function fixRoundOf(ctx: Pick<HandlerContext, "db">, item: WorkItemRow, task: TaskRow): Promise<FixRound | undefined> {
  if (task.reopenedBy === null) return undefined;
  const attempts = await listAttempts(ctx.db, item.id);
  const reopening = attempts.find((attempt) => attempt.id === task.reopenedBy);
  const tasks = await listTasks(ctx.db, item.id);
  const replanned = BigInt(task.planAttemptId) > BigInt(task.reopenedBy);
  if (reopening?.role === QA_ROLE) {
    // The report of the attempt the task names, not the last run's: it holds what the task was
    // reopened for. One of an older format says nothing.
    const report = QaRunReport.safeParse(reopening.result);
    // The app failed, not a test: the implementer fixes it against the task's committed tests.
    return { qa: report.success ? qaFindingsFor(report.data, tasks, task.taskId) : { scenarios: [], findings: [] }, testFirst: replanned };
  }
  const parsed = CodeReviewResult.safeParse(reopening?.result);
  const last = tasks.at(-1)?.taskId === task.taskId;
  const findings = parsed.success ? parsed.data.findings.filter((finding) => finding.task === task.taskId || (last && finding.task === null)) : [];
  // A mapping can take over a task that was re-planned and never built: its tests are still to be written.
  const tested = attempts.some((attempt) => attempt.state === BUILD && attempt.taskId === task.taskId && attempt.role === TEST_AUTHOR && attempt.outcome === "succeeded" && BigInt(attempt.id) > BigInt(task.planAttemptId));
  const untested = reopening?.state === TRIAGE_STATE && !tested;
  return { findings, testFirst: replanned || untested || findings.some((finding) => finding.kind === "test") };
}

// ---------------------------------------------------------------------------------------------
// Recording a build outcome

async function record(ctx: StepContext, item: WorkItemRow, task: TaskRow, attempt: AttemptRow, worktree: string): Promise<void> {
  const { db, store } = ctx;
  const prefix = attempt.storePrefix ?? "";
  const role = attempt.role === ctx.testAuthor.name ? ctx.testAuthor : ctx.implementer;

  const outcomeKey = `${prefix}/outcome.json`;
  const outcome = (await store.exists(outcomeKey)) ? BuildOutcome.safeParse(parseJson(await store.get(outcomeKey))) : undefined;
  if (outcome === undefined || !outcome.success) {
    const evidence = outcome === undefined ? "The build task ended without writing outcome.json." : `The build task's outcome.json is invalid: ${outcome.error.message}`;
    await setAttemptClassification(db, attempt.id, { kind: "infra", evidence });
    await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "no-outcome" });
    return;
  }
  const result = outcome.data;

  // The messages first, so the cost is recorded whatever comes next; a repeat finds them there.
  if ((await listMessages(db, attempt.id)).length === 0 && (await store.exists(result.messages))) {
    await replayMessages(await store.get(result.messages), item.id, attempt.role, new LedgerRecorder(db));
  }
  const gates = result.gates === undefined ? undefined : GatesResult.parse(parseJson(await store.get(result.gates)));
  const patch = await store.get(result.patch);
  const base = (await readInput(store, prefix)).baseCommit;

  // The worker's re-check of the patch is the boundary: the outcome's own diff check is not trusted.
  const { paths, moved } = await patchPaths(worktree, patch);
  const stubs = role.writable.includes("{taskStubs}") ? await newFiles(worktree, base, task.files.filter((file) => !isContractFile(file, ctx.target.contracts))) : [];
  const forms = await taskInterimForms(db, task);
  const contractFiles = await grantedContractFiles(role.name, forms, ctx.target.contracts, (file) => existsAt(worktree, base, file));
  const writable = writableFor(role, item.changeId, stubs, contractFiles);
  const outside = [];
  for (const path of paths) if (!isWritable(path, writable) || (stubs.includes(path) && (await existsAt(worktree, base, path)))) outside.push(path);
  const withGates = gates === undefined ? {} : { gates };

  const irregular = outside.length > 0 || moved.length > 0 ? [] : await irregularPaths(worktree, base, patch, result.outcome === "passed");
  if (outside.length > 0 || moved.length > 0 || irregular.length > 0) {
    const problems = [
      ...(outside.length === 0 ? [] : [`The patch changes paths outside the ${role.name}'s writable paths, so nothing of it was committed: ${outside.sort().join(", ")}.`]),
      ...(moved.length === 0 ? [] : [`The patch renames or copies files, which the build container's patches never do, so nothing of it was committed: ${moved.join(", ")}.`]),
      ...(irregular.length === 0 ? [] : [`The patch leaves a symlink or a git repository in place of a file, not a regular file, so nothing of it was committed: ${irregular.join(", ")}.`]),
    ];
    await setAttemptClassification(db, attempt.id, { kind: "bug", evidence: problems.join(" ") });
    await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: "diff-check", ...withGates });
    return;
  }

  if (result.outcome === "passed") {
    // A contract task, or one an earlier task built (its test author's gates ran green), is done with its tests (add-contract-tasks).
    // Not one that finishes an interim form: only its implementer can write the contract (add-interim-contracts, decision 4).
    const finishing = role === ctx.implementer || isContractTask(task) || (gates?.mode === "green" && forms.length === 0);
    const commit = await commitBuild(ctx, item, task, attempt, worktree, patch, paths, base, finishing);
    if (finishing) await markTaskDone(db, item.id, task.taskId, commit);
    await closeAttempt(db, attempt.id, { outcome: "succeeded", ...(result.roleResult === undefined ? {} : { result: result.roleResult }), ...withGates });
    return;
  }

  const reason: FailureReason = result.reason ?? "error";
  if (role === ctx.implementer && reason === "green" && gates !== undefined) {
    // A step that died after it stored the label finds it here.
    const label = classificationOf(attempt) ?? (await labelGreen(ctx, item, task, attempt, gates, notesOf(result), paths, worktree));
    await setAttemptClassification(db, attempt.id, label);
  } else if (role === ctx.implementer || reason === "diff-check") {
    // Failures before the gates count as `bug`, with no classifier call.
    await setAttemptClassification(db, attempt.id, { kind: "bug", evidence: reasonEvidence(reason, result.diffCheck.outside) });
  }
  await closeAttempt(db, attempt.id, { outcome: "failed", failureReason: reason, ...withGates });
}

function reasonEvidence(reason: string, outside: readonly string[]): string {
  if (reason === "diff-check") return `The attempt changed paths outside its writable paths: ${outside.join(", ")}.`;
  if (reason === "patch-conflict") return "The earlier patch does not apply to the corrected tests, so nothing of it is in the checkout. Write the task's code again.";
  return `The attempt failed with \`${reason}\` before its gates ran.`;
}

/**
 * The label of an implementer attempt's failed green gate. For a gates-only run the notes are those
 * of the session whose patch it had, and the classifier is told what ran again. A failure that
 * repeated on the same patch is not `flaky`, whatever the classifier says (add-test-defect-route,
 * decision 10).
 */
async function labelGreen(ctx: StepContext, item: WorkItemRow, task: TaskRow, attempt: AttemptRow, gates: GatesResult, ownNotes: string, paths: readonly string[], worktree: string): Promise<ClassificationResult> {
  const h = await historyOf(ctx, item, task, await fixRoundOf(ctx, item, task), attempt);
  if (h.mode === "session") return classify(ctx, item, task, { gates, paths, worktree, notes: ownNotes });
  const notes = h.session === undefined ? "" : await sessionNotes(ctx.store, h.session);
  if (h.mode === "recheck") {
    const answer = TestResult.safeParse(h.testPassed?.result);
    return classify(ctx, item, task, { gates, paths, worktree, notes, ranAgain: { kind: "corrected-tests", testAuthorNotes: answer.success ? cutStart(answer.data.notes, NOTES_LIMIT) : "" } });
  }
  const all = repeatedFailures(h.rerunOf?.gates, gates);
  const repeated = all.length <= MAX_REPEATED ? all : [...all.slice(0, MAX_REPEATED), `and ${String(all.length - MAX_REPEATED)} more`];
  const label = await classify(ctx, item, task, { gates, paths, worktree, notes, ranAgain: { kind: "same-patch", repeated } });
  if (label.kind !== "flaky" || repeated.length === 0) return label;
  return { kind: "bug", evidence: `The failure repeated on the same patch, so it is not load. What failed in both runs:\n${repeated.map((entry) => `- ${entry}`).join("\n")}` };
}

interface GreenFailure {
  gates: GatesResult;
  paths: readonly string[];
  worktree: string;
  /** The notes of the session whose patch failed. */
  notes: string;
  ranAgain?: RanAgain;
}

/** Runs the failure classifier on a failed green gate; a classifier that fails leaves the failure a `bug`. */
async function classify(ctx: StepContext, item: WorkItemRow, task: TaskRow, { gates, paths, worktree, notes, ranAgain }: GreenFailure): Promise<ClassificationResult> {
  const attempt = await openAttempt(ctx.db, { workItemId: item.id, state: BUILD, role: ctx.classifier.name, taskId: task.taskId });
  const prompt = renderClassifierPrompt({ changeId: item.changeId, task: { id: task.taskId, title: task.title, scenarios: task.scenarios }, gates, changedPaths: paths, notes: cutStart(notes, NOTES_LIMIT), ...(ranAgain === undefined ? {} : { ranAgain }) });
  try {
    const result = ClassificationResult.parse(
      await ctx.runRole(ctx.classifier, { id: item.id, changeId: item.changeId, worktree, issue: { title: "", body: "" }, changeFiles: [], specs: [], prompt }),
    );
    await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result });
    return result;
  } catch (error) {
    const reason: FailureReason = error instanceof AttemptFailed ? error.reason : "error";
    await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: reason });
    if (!(error instanceof AttemptFailed)) throw error;
    return { kind: "bug", evidence: `The failure classifier failed with \`${reason}\`, so the failure counts as a bug.` };
  }
}

/**
 * Applies a passed build's patch in the work item's worktree, commits it as the bot and pushes.
 * The implementer's commit also ticks the task in `tasks.md`. A commit that a crashed step already
 * made for this attempt is found by its trailer and pushed again, not made twice.
 */
async function commitBuild(ctx: StepContext, item: WorkItemRow, task: TaskRow, attempt: AttemptRow, worktree: string, patch: string, paths: readonly string[], base: string, finishing: boolean): Promise<string> {
  const head = await git(worktree, "rev-parse", "HEAD");
  const made = await git(worktree, "log", "-1", "--format=%H", "--extended-regexp", `--grep=^${ATTEMPT_TRAILER}: ${attempt.id}$`, `${base}..HEAD`);
  let commit = made === "" ? undefined : made;

  if (commit === undefined) {
    const implementing = attempt.role === ctx.implementer.name;
    // The commit that finishes the task ticks it: the implementer's, or the tests of a contract task or of a task built already.
    await applyPatch(worktree, patch);
    const tasksMd = `openspec/changes/${item.changeId}/tasks.md`;
    if (finishing) await tick(join(worktree, tasksMd), task.taskId);
    const subject = implementing
      ? `feat(${item.changeId}): task ${task.taskId} ${task.title}`
      : finishing
        ? `test(${item.changeId}): task ${task.taskId} ${task.title}`
        : `test(${item.changeId}): tests for task ${task.taskId}`;
    const message = `${subject}\n\nWritten by the ${attempt.role} role for issue #${String(item.issueNumber)}.\n\n${ATTEMPT_TRAILER}: ${attempt.id}`;
    // A returned test author may have changed nothing (add-test-defect-route, decision 5): no paths, no commit.
    if (paths.length > 0 || finishing) commit = await commitPaths({ worktree, paths: finishing ? [...paths, tasksMd] : paths, message, ...(ctx.committer === undefined ? {} : { identity: ctx.committer }) });
  }
  await ctx.forge.pushBranch({ worktree, branch: item.branch });
  return commit ?? head;
}

/** Ticks the task's line, `- [ ] <id> …`; a line that is ticked already stays as it is. */
async function tick(file: string, taskId: string): Promise<void> {
  const text = await readFile(file, "utf8");
  const id = taskId.replaceAll(".", "\\.");
  const open = new RegExp(`^(\\s*- )\\[ \\]( ${id}(?:\\s|$))`, "m");
  if (open.test(text)) {
    await writeFile(file, text.replace(open, "$1[x]$2"));
    return;
  }
  if (!new RegExp(`^\\s*- \\[[xX]\\] ${id}(?:\\s|$)`, "m").test(text)) throw new Error(`tasks.md has no line for task ${taskId}`);
}

// ---------------------------------------------------------------------------------------------
// Deciding the next move

/** The task's history from its attempts, or from those before `until`. */
async function historyOf(ctx: StepContext, item: WorkItemRow, task: TaskRow, fix: FixRound | undefined, until?: AttemptRow): Promise<History> {
  const attempts = (await taskAttempts(ctx, item, task)).filter((attempt) => until === undefined || BigInt(attempt.id) < BigInt(until.id));
  // A reopened task's tests are committed already, unless it must start with the test author. A
  // contract task is only ever built by its test author (add-contract-tasks).
  const tested = !isContractTask(task) && fix !== undefined && !fix.testFirst;
  return replay({ testAuthor: ctx.testAuthor.name, implementer: ctx.implementer.name }, attempts, await retriesSince(ctx.db, item.id), tested);
}

async function decide(ctx: StepContext, item: WorkItemRow, task: TaskRow, worktree: string): Promise<StepResult> {
  const fix = await fixRoundOf(ctx, item, task);
  const contract = isContractTask(task);
  const h = await historyOf(ctx, item, task, fix);
  const label = h.last;
  const escalate = (summary: string, evidence: string, reason: string, testFailure?: AttemptRow) => escalateTask(ctx, item, h, summary, evidence, reason, testFailure);

  if (label?.kind === "design-flaw") {
    if (item.designFlaws >= MAX_DESIGN_FLAWS) {
      return escalate(`Task ${describe(task)} failed with a design flaw, the ${ordinal(item.designFlaws + 1)} in this work item, so the design goes to the owner.`, label.evidence, "design-flaw limit");
    }
    await incrementDesignFlaws(ctx.db, item.id);
    return { kind: "design-flaw", workItem: await setWorkItemState(ctx.db, item.id, "design", { from: BUILD }) };
  }
  if (label?.kind === "spec-ambiguity") {
    return escalate(`Task ${describe(task)} failed its green gates, and the failure classifier found the spec ambiguous. The owner's answer to this question is needed:`, label.evidence, "spec-ambiguity");
  }
  if (h.infra >= MAX_INFRA_FAILURES) {
    return escalate(`Task ${describe(task)} failed with an infrastructure failure ${String(h.infra)} times. The last one:`, label?.evidence ?? "", "infra");
  }
  if (h.returns > MAX_TEST_RETURNS && h.returned !== undefined) {
    const { attempt } = h.returned;
    return escalate(
      `Task ${describe(task)} failed its green gates, and the failure classifier found its tests wrong for the ${ordinal(h.returns)} time. A \`/resume\` starts with the test author.`,
      evidenceOf(attempt, classificationOf(attempt)).evidence,
      "test returns",
    );
  }
  const afterWait = label?.kind === "infra";

  if (!h.tested || contract) {
    if (h.testFailures >= MAX_TEST_AUTHOR_ATTEMPTS) {
      const limit = limitMessage(ctx.testAuthor, h.testFailure?.failureReason ?? undefined);
      return escalate(`Task ${describe(task)}: the test author failed ${String(h.testFailures)} attempts.${limit === undefined ? "" : ` ${limit}`}`, h.evidence?.evidence ?? "", "test-author attempts", h.testFailure);
    }
    const returned = h.returned === undefined ? undefined : await returnedTask(ctx.store, h.returned, h.testPassed);
    return writeBuild(ctx, item, task, worktree, { role: ctx.testAuthor.name, mode: "session", evidence: retryEvidence(h), afterWait, fix, ...(returned === undefined ? {} : { returned }) });
  }

  const sessionPrefix = h.session?.storePrefix;
  if (h.mode !== "session" && typeof sessionPrefix === "string") {
    // The re-run repeats a run on its own base; corrected tests are at the branch head.
    const repeats = h.mode === "rerun" ? h.rerunOf?.storePrefix : undefined;
    const base = typeof repeats === "string" ? { base: (await readInput(ctx.store, repeats)).baseCommit } : {};
    return writeBuild(ctx, item, task, worktree, { role: ctx.implementer.name, mode: "gates-only", patch: `${sessionPrefix}/patch.diff`, ...base, evidence: undefined, afterWait, fix });
  }
  if (h.sessions >= MAX_IMPLEMENTER_ATTEMPTS) {
    const output = h.evidence?.evidence ?? "";
    const limit = limitMessage(ctx.implementer, h.session?.failureReason ?? undefined);
    const summary =
      limit === undefined
        ? `Task ${describe(task)} failed its green gates in ${String(h.sessions)} implementer attempts. The last gate output:`
        : `Task ${describe(task)} failed in ${String(h.sessions)} implementer attempts; the last one stopped on a limit. ${limit} Its evidence:`;
    return escalate(summary, output, "implementer attempts");
  }
  return writeBuild(ctx, item, task, worktree, { role: ctx.implementer.name, mode: "session", evidence: retryEvidence(h), afterWait, fix });
}

/** The last failure in full and, when there are any, the ones before it, cut: the start of a gate's output names what failed. */
function retryEvidence(h: History): RetryEvidence | undefined {
  if (h.evidence === undefined || h.earlier.length === 0) return h.evidence;
  return { ...h.evidence, earlier: h.earlier.map(({ reason, evidence }) => ({ reason, evidence: cutStart(evidence, NOTES_LIMIT) })) };
}

/** What a returned task's test author gets: read from the store only here, so a missing object never changes the route. */
async function returnedTask(store: ArtifactStore, returned: NonNullable<History["returned"]>, testPassed: AttemptRow | undefined): Promise<ReturnedTask> {
  const { attempt, session } = returned;
  return {
    evidence: evidenceOf(attempt, classificationOf(attempt)).evidence,
    notes: cutStart(await sessionNotes(store, session), NOTES_LIMIT),
    patch: cutStart(await store.get(`${session.storePrefix ?? ""}/patch.diff`), PATCH_LIMIT),
    alreadyPassing: acceptedTests(testPassed?.gates).map(({ file, scenario, name }) => ({ file, scenario, name })),
  };
}

/** The notes of a session, the implementer's by default, from its `outcome.json`: the ledger keeps no result of a failed attempt. "" when it left none. */
async function sessionNotes(store: ArtifactStore, session: AttemptRow, schema: NotesSchema = ImplementationResult): Promise<string> {
  const key = `${session.storePrefix ?? ""}/outcome.json`;
  if (!(await store.exists(key))) return "";
  const outcome = BuildOutcome.safeParse(parseJson(await store.get(key)));
  return outcome.success ? notesOf(outcome.data, schema) : "";
}

/** The result schema of a build role. */
type NotesSchema = typeof ImplementationResult | typeof TestResult;

function notesOf(outcome: BuildOutcome, schema: NotesSchema = ImplementationResult): string {
  const result = schema.safeParse(outcome.roleResult);
  return result.success ? result.data.notes : "";
}

interface BuildRequest {
  role: string;
  mode: NextBuild["mode"];
  evidence: RetryEvidence | undefined;
  afterWait: boolean;
  /** Gates-only: the patch to re-check, and the commit it applies to, by default the branch head. */
  patch?: string;
  base?: string;
  /** For the test author of a task that came back to it. */
  returned?: ReturnedTask;
  /** A reopened task's findings: every build of it gets them, and the red gate runs in its fix-round form. */
  fix: FixRound | undefined;
}

/** Writes the attempt's `input.json` and the task's `next.json`, then opens the attempt: a crash before the open leaves nothing to record. */
async function writeBuild(ctx: StepContext, item: WorkItemRow, task: TaskRow, worktree: string, request: BuildRequest): Promise<StepResult> {
  const { db, store } = ctx;
  // Numbered over every plan's attempts of the task id, so a re-planned task never reuses a prefix.
  const n = (await listAttempts(db, item.id)).filter((attempt) => attempt.taskId === task.taskId && attempt.role === request.role).length + 1;
  const prefix = `${taskPrefix(item.changeId, task.taskId)}/${request.role}/${String(n)}`;
  // The green gates cover every scenario done so far. Every build may run them: the test author's
  // too, for a contract task or a task an earlier one built (add-contract-tasks).
  // A `/resume`'s text, or, for the first build of a task an acceptance revision reopened, the owner's `/revise` text.
  // A gates-only run has no session to read it: it waits for the next one (add-test-defect-route, decision 9).
  const guidance = request.mode === "gates-only" ? undefined : ((await resumeGuidance(db, item.id)) ?? (await revisionGuidance(db, item.id, task)));
  const forms = await taskInterimForms(db, task);
  const covered = (await listTasks(db, item.id)).filter((row) => row.status === "done" || row.taskId === task.taskId).flatMap((row) => row.scenarios);

  const input = {
    target: ctx.target.name,
    changeId: item.changeId,
    branch: item.branch,
    baseCommit: request.base ?? (await git(worktree, "rev-parse", "HEAD")),
    cloneUrl: ctx.cloneUrl,
    task: { id: task.taskId, title: task.title, dependsOn: task.dependsOn, files: task.files, scenarios: task.scenarios, tests: task.tests },
    ...(request.evidence === undefined ? {} : { evidence: request.evidence }),
    ...(request.returned === undefined ? {} : { returned: request.returned }),
    ...(forms.length === 0 ? {} : { finishes: forms }),
    coveredSoFar: covered,
    ...(guidance === undefined ? {} : { ownerGuidance: guidance.text }),
    ...(request.fix === undefined
      ? {}
      : { ...(request.fix.findings === undefined ? {} : { reviewFindings: request.fix.findings }), ...(request.fix.qa === undefined ? {} : { qaFindings: request.fix.qa }), fixRound: true }),
  };
  const next: NextBuild = { role: request.role, mode: request.mode, input: `${prefix}/input.json`, ...(request.patch === undefined ? {} : { patch: request.patch }) };
  await store.put(next.input, `${JSON.stringify(input, null, 2)}\n`);
  await store.put(nextBuildKey(item.changeId, task.taskId), `${JSON.stringify(next, null, 2)}\n`);
  await openAttempt(db, { workItemId: item.id, state: BUILD, role: request.role, taskId: task.taskId, storePrefix: prefix, ...(guidance === undefined ? {} : { commentIds: [guidance.commentId] }) });
  return { kind: "build", workItem: item, afterWait: request.afterWait };
}

/**
 * Escalates on a task: the summary and evidence, how often the task went back to its test author,
 * and the last implementer session's notes, so the owner sees the cause it named
 * (add-test-defect-route, decision 15). With `testFailure`, the last of the test author's failed
 * attempts that escalate the task, its notes come before the evidence, which can be long
 * (add-interim-contracts, decision 9). Without the notes when they can't be read.
 */
async function escalateTask(ctx: StepContext, item: WorkItemRow, h: History, summary: string, evidence: string, reason: string, testFailure?: AttemptRow): Promise<StepResult> {
  const returns = Math.min(h.returns, MAX_TEST_RETURNS);
  const notes = h.lastSession === undefined ? "" : await sessionNotes(ctx.store, h.lastSession).catch(() => "");
  const testNotes = testFailure === undefined ? "" : await sessionNotes(ctx.store, testFailure, TestResult).catch(() => "");
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner. ${summary}`,
    ...(testNotes.trim() === "" ? [] : ["The test author's notes, from its last session:", fence(cutStart(testNotes, NOTES_LIMIT))]),
    ...(testFailure === undefined || evidence === "" ? [] : ["Evidence from its last attempt:"]),
    ...(evidence === "" ? [] : [fence(evidence)]),
    ...(returns === 0 ? [] : [`The task went back to its test author ${returns === 1 ? "once" : "twice"}, because its tests were found wrong.`]),
    ...(notes.trim() === "" ? [] : ["The implementer's notes, from its last session:", fence(cutStart(notes, NOTES_LIMIT))]),
  ].join("\n\n");
  const transition = await escalateWith(ctx, item, body, reason);
  if (transition.kind !== "escalate") throw new Error("escalation did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}

const describe = (task: TaskRow): string => `${task.taskId} (${task.title})`;
const ordinal = (n: number): string => (n === 1 ? "first" : n === 2 ? "second" : n === 3 ? "third" : `${String(n)}th`);

// ---------------------------------------------------------------------------------------------
// Git and store helpers

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: MAX_BUFFER });
  return stdout.trim();
}

/** Brings the worktree's branch up to the remote's, fast-forward only. */
async function syncWorktree(worktree: string, branch: string): Promise<void> {
  await git(worktree, "fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  const [head, remote] = [await git(worktree, "rev-parse", "HEAD"), await git(worktree, "rev-parse", `refs/remotes/origin/${branch}`)];
  if (head !== remote) await git(worktree, "merge", "--quiet", "--ff-only", `refs/remotes/origin/${branch}`);
}

/**
 * The paths a patch touches, read by git without applying it. Git lists only the new path of a
 * rename or copy, so the reversed patch is listed too: it names the old one. `moved` holds the paths
 * only one of the two names. The build container's patches have none (`--no-renames`), and git can
 * also rename with no `rename from` header, so the patch's own lines are not searched for one.
 */
async function patchPaths(worktree: string, patch: string): Promise<{ paths: string[]; moved: string[] }> {
  if (patch.trim() === "") return { paths: [], moved: [] };
  return withPatchFile(patch, async (file) => {
    const list = async (...options: string[]): Promise<string[]> => {
      const { stdout } = await run("git", ["apply", ...options, "--numstat", "-z", file], { cwd: worktree, encoding: "utf8", maxBuffer: MAX_BUFFER });
      // Entries are `added\tdeleted\tpath`, NUL-terminated and unquoted, one path each.
      return stdout
        .split("\0")
        .filter((entry) => entry !== "")
        .map((entry) => entry.split("\t").slice(2).join("\t"));
    };
    const after = await list();
    const before = await list("--reverse");
    const paths = [...new Set([...after, ...before])];
    return { paths, moved: paths.filter((path) => !after.includes(path) || !before.includes(path)).sort() };
  });
}

/**
 * The paths a patch leaves as anything but a regular file, such as a symlink, sorted: git applies it
 * to an index of its own, at its base commit, and says each mode. The worktree stays as it is. A
 * failed build's patch that does not apply there has none; a passed one's throws.
 */
async function irregularPaths(worktree: string, base: string, patch: string, passed: boolean): Promise<string[]> {
  if (patch.trim() === "") return [];
  return withPatchFile(patch, async (file) => {
    const options = { cwd: worktree, encoding: "utf8", maxBuffer: MAX_BUFFER, env: { ...process.env, GIT_INDEX_FILE: `${file}.index` } } as const;
    await run("git", ["read-tree", base], options);
    try {
      await run("git", ["apply", "--cached", "--binary", file], options);
    } catch (error) {
      if (passed) throw error;
      return [];
    }
    // Entries are `:<old mode> <new mode> <old id> <new id> <status>`, then the path, each NUL-terminated.
    const { stdout } = await run("git", ["diff-index", "--cached", "--raw", "--no-renames", "-z", base], options);
    const fields = stdout.split("\0");
    return fields.filter((_, i) => i % 2 === 1 && !REGULAR_MODES.includes((fields[i - 1] ?? "").split(" ")[1] ?? "")).sort();
  });
}

async function applyPatch(worktree: string, patch: string): Promise<void> {
  if (patch.trim() === "") return;
  await withPatchFile(patch, (file) => run("git", ["apply", "--binary", file], { cwd: worktree, maxBuffer: MAX_BUFFER }));
}

async function withPatchFile<T>(patch: string, fn: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "factory-patch-"));
  try {
    const file = join(dir, "patch.diff");
    await writeFile(file, patch);
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function existsAt(worktree: string, commit: string, path: string): Promise<boolean> {
  return git(worktree, "cat-file", "-e", `${commit}:${path}`).then(
    () => true,
    () => false,
  );
}

/** The task's files that did not exist at `base`: the test author's stubs, as the build container finds them. */
async function newFiles(worktree: string, base: string, files: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) if (!(await existsAt(worktree, base, file))) found.push(file);
  return found;
}

async function readInput(store: ArtifactStore, prefix: string): Promise<{ baseCommit: string }> {
  const input = parseJson(await store.get(posix.join(prefix, "input.json"))) as { baseCommit?: unknown } | null;
  if (typeof input?.baseCommit !== "string") throw new Error(`${prefix}/input.json has no base commit`);
  return { baseCommit: input.baseCommit };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
