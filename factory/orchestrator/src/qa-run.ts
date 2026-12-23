/**
 * QA runs (add-qa-explorer design, "Flow" and "Files of a QA run"; add-qa-skip-check): what
 * CheckTest and CheckQA share. A QA run starts when a deploy passes its smoke check: the worker
 * plans its checks from the change's specs and tests at the reviewed head, and gives them out in
 * batches, one per attempt of the QA explorer. How a run goes on is in `qa-progress.ts`.
 *
 * Each attempt is opened in the ledger by the worker, in state `qa` and role `qa-explorer`, once
 * its `input.json` and then `next.json` are written, so a crash before the open leaves nothing to
 * record, and `/abort` finds it open while the QA task runs. The input holds the attempt's batch
 * and the run as it stood before it. Its store prefix is `qa/<change-id>/<n>`, with `n` counted
 * over the work item's QA explorer attempts, those of an older format included.
 *
 * `lastQaRun` finds the last run that ended, for everything that reads one.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { CodeReviewResult, QaInput, QaRunReport, qaVerdict, type QaBuildFindings, type QaFailedScenario, type QaVerdict } from "@ceh/factory-artifacts";
import { scenarioTests } from "@ceh/factory-gates";
import { inTransaction, latestEvent, latestReview, listAttempts, openAttempt, recordEvent, type AttemptRow, type Db, type TaskRow, type WorkItemRow } from "@ceh/factory-ledger";
import { isBrowserTest } from "@ceh/factory-target";
import type { ArtifactStore } from "./build-io.ts";
import { changeFolder } from "./change-files.ts";
import { classificationOf } from "./design-flaw.ts";
import type { HandlerContext } from "./handler.ts";
import { DEPLOY_ROLE, DEPLOYING_TEST } from "./prepare-test.ts";
import { qaAttemptPrefix, qaInputKey, qaNextKey } from "./qa-io.ts";
import { parseScenarios, planQa } from "./qa-plan.ts";
import { reviewedHead } from "./review.ts";

const run = promisify(execFile);

/** The work item's state while QA runs, and its QA attempts' state. */
export const QA = "qa";
/** The QA explorer's attempts' role. */
export const QA_ROLE = "qa-explorer";
/** Failed QA sessions in a row, failed sign-ins aside, that end a QA run. */
export const MAX_QA_ATTEMPTS = 3;
/** The most scenarios one QA session is given (add-qa-skip-check, decision 5). */
export const QA_BATCH_SCENARIOS = 10;
/** The sessions a QA run may have beyond one per batch it started with, failed sign-ins aside. */
export const QA_EXTRA_SESSIONS = 4;
/** Failed sign-ins in a row within a QA run: the second escalates. A session that got past its sign-in starts the count again. */
export const MAX_QA_LOGINS = 2;
/** QA reports labelled `bug` per work item (since an escalated resume): the next one escalates. */
export const MAX_QA_ROUNDS = 2;

/** The artifact store, with the bytes of a file: CheckQA checks screenshots and copies them to the evidence prefix. */
export interface QaStore extends ArtifactStore {
  /** Writes the key's bytes to `path`; rejects when the key does not exist. */
  getFile(key: string, path: string): Promise<void>;
  /** Stores the file at `path` under the key. */
  putFile(key: string, path: string): Promise<void>;
}

/** The work item's QA explorer attempts, oldest first. */
export async function qaAttempts(db: Db, workItemId: string): Promise<AttemptRow[]> {
  return (await listAttempts(db, workItemId)).filter((attempt) => attempt.state === QA && attempt.role === QA_ROLE);
}

/** A QA attempt's number, from its store prefix `qa/<change-id>/<n>`. */
export function qaAttemptNumber(attempt: AttemptRow): number {
  const n = Number(attempt.storePrefix?.split("/").at(-1));
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`QA attempt ${attempt.id} has no QA store prefix`);
  return n;
}

/** The event each opened session records, for `/status`: how far its QA run is. */
export const QA_PROGRESS_EVENT = "qa-progress";
export interface QaProgressEvent {
  /** The run's settled checks before the session, and all its checks. */
  settled: number;
  total: number;
  /** The session's number in its run; a sign-in that failed was none. */
  session: number;
}

/**
 * How far the QA run of a work item in `qa` is, for `/status`: its latest `qa-progress` event;
 * undefined in any other state, and for an event older than the latest deploy to `test`, which is
 * an earlier run's.
 */
export async function currentQaProgress(db: Db, item: WorkItemRow, attempts: readonly AttemptRow[]): Promise<QaProgressEvent | undefined> {
  if (item.state !== QA) return undefined;
  const event = await latestEvent(db, item.id, QA_PROGRESS_EVENT);
  const deploy = attempts.findLast(isTestDeploy);
  return event === undefined || (deploy !== undefined && event.at < deploy.startedAt) ? undefined : (event.data as QaProgressEvent);
}

/** Writes the next QA attempt's input, then `next.json`, then opens its attempt with its `qa-progress` event. */
export async function openQaAttempt(ctx: { db: Db; store: ArtifactStore }, item: WorkItemRow, input: Omit<QaInput, "attempt">): Promise<AttemptRow> {
  const n = (await qaAttempts(ctx.db, item.id)).length + 1;
  const { checks, sessions } = input.progress;
  const event: QaProgressEvent = { settled: checks.filter((check) => check.settled).length, total: checks.length, session: sessions.filter((session) => session.failure !== "login-failed").length + 1 };
  await ctx.store.put(qaInputKey(item.changeId, n), `${JSON.stringify(QaInput.parse({ ...input, attempt: n }), null, 2)}\n`);
  await ctx.store.put(qaNextKey(item.changeId), `${JSON.stringify({ attempt: n })}\n`);
  return inTransaction(ctx.db, async (tx) => {
    await recordEvent(tx, item.id, QA_PROGRESS_EVENT, event);
    return openAttempt(tx, { workItemId: item.id, state: QA, role: QA_ROLE, storePrefix: qaAttemptPrefix(item.changeId, n) });
  });
}

/** A QA attempt's input, as the worker wrote it; undefined for one of an older format. */
export async function readQaInput(store: ArtifactStore, attempt: AttemptRow, changeId: string): Promise<QaInput | undefined> {
  return QaInput.safeParse(JSON.parse(await store.get(qaInputKey(changeId, qaAttemptNumber(attempt))))).data;
}

const HANDOVER_EVENT = "qa-handover";

/**
 * Records that the execution was told to run the open QA attempt's session. The worker calls it
 * once CheckQA's answer is sent, so that a CheckQA that repeats before that does not take the
 * session it has just opened for one that ran and left nothing.
 */
export async function recordQaHandover(db: Db, item: WorkItemRow): Promise<void> {
  const open = (await qaAttempts(db, item.id)).find((attempt) => attempt.endedAt === null);
  if (open !== undefined) await recordEvent(db, item.id, HANDOVER_EVENT, { attempt: open.id });
}

/** Whether `recordQaHandover` was called for the attempt. */
export async function wasHandedOver(db: Db, item: WorkItemRow, attempt: AttemptRow): Promise<boolean> {
  return ((await latestEvent(db, item.id, HANDOVER_EVENT))?.data as { attempt?: unknown } | undefined)?.attempt === attempt.id;
}

export interface StartQaContext extends HandlerContext {
  store: ArtifactStore;
  /** A fresh clone of the target's repository: the change's files and tests are read at the reviewed head. */
  repo: string;
  /** The task's home, where the reviewed head's worktree is while the run is planned. */
  home: string;
}

/**
 * The first attempt of a QA run, after a deploy of `commit` passed its smoke check, with every
 * check open whatever an earlier run settled: the issue, `proposal.md`, the delta specs and the
 * plan at the head the latest approving review read, and the target's web URL. No diff, no code
 * and no test. An open QA attempt (a repeated CheckTest) is returned as it is.
 */
export async function startQa(ctx: StartQaContext, item: WorkItemRow, commit: string): Promise<AttemptRow> {
  const open = (await qaAttempts(ctx.db, item.id)).find((attempt) => attempt.endedAt === null);
  if (open !== undefined) return open;
  const { target } = ctx;
  const head = await approvedHead(ctx, item);
  const folder = changeFolder(item.changeId);
  await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${item.branch}:refs/remotes/origin/${item.branch}`);
  const proposal = await show(ctx.repo, head, `${folder}/proposal.md`);
  const paths = (await git(ctx.repo, "ls-tree", "-r", "--name-only", head, "--", `${folder}/specs`)).split("\n").filter((path) => path.endsWith("/spec.md"));
  const specs = await Promise.all(
    paths.sort().map(async (path) => ({ capability: path.slice(`${folder}/specs/`.length, -"/spec.md".length), content: await show(ctx.repo, head, path) })),
  );
  if (parseScenarios(specs).length === 0) throw new Error(`the change ${item.changeId} has no scenario in its delta specs at ${head.slice(0, 7)}, so QA has nothing to check`);
  const { batch, progress } = planQa({
    specs,
    tests: await atCommit(ctx, head, (worktree) => scenarioTests(worktree, target.coverageTestsDir)),
    isBrowserTest: (path) => isBrowserTest(target, path),
    viewports: target.qa.viewports,
    batchSize: QA_BATCH_SCENARIOS,
  });
  const issue = await ctx.forge.getIssue(item.issueNumber);
  return openQaAttempt(ctx, item, {
    target: target.name,
    changeId: item.changeId,
    commit,
    web: target.environments.test.web,
    issue: { number: issue.number, title: issue.title, body: issue.body },
    proposal,
    specs,
    batch,
    progress,
  });
}

/** Runs `read` on a detached worktree of the clone at `commit`, which is removed whatever comes of it. */
async function atCommit<T>(ctx: Pick<StartQaContext, "repo" | "home">, commit: string, read: (worktree: string) => Promise<T>): Promise<T> {
  await mkdir(ctx.home, { recursive: true });
  const dir = await mkdtemp(join(ctx.home, "qa-plan-"));
  try {
    const worktree = join(dir, "repo");
    await git(ctx.repo, "worktree", "add", "--quiet", "--detach", worktree, commit);
    return await read(worktree);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await git(ctx.repo, "worktree", "prune");
  }
}

/** The head the latest review approved; QA reads the change's files there. */
async function approvedHead(ctx: StartQaContext, item: WorkItemRow): Promise<string> {
  const review = await latestReview(ctx.db, item.id);
  const verdict = CodeReviewResult.safeParse(review?.result);
  const head = review !== undefined && verdict.success && verdict.data.verdict === "approve" ? await reviewedHead(ctx.store, review) : undefined;
  if (head === undefined) throw new Error(`work item ${item.changeId} has no approving review that recorded its commit`);
  return head;
}

async function show(repo: string, commit: string, path: string): Promise<string> {
  const { stdout } = await run("git", ["show", `${commit}:${path}`], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

/** Whether the attempt is a deploy to `test`: each one that passes starts a QA run. */
export function isTestDeploy(attempt: AttemptRow): boolean {
  return attempt.state === DEPLOYING_TEST && attempt.role === DEPLOY_ROLE;
}

/** A QA run that ended, read from its last attempt that succeeded, which carries its report, label, comment marker and commit trailer. */
export interface QaRun {
  attempt: AttemptRow;
  report: QaRunReport;
  verdict: QaVerdict;
  /** No deploy to `test` was started after it, so no later QA run was either. */
  current: boolean;
}

/**
 * The last QA run that ended, among all the attempts of a work item (add-qa-skip-check, decision
 * 3): one that is `clean`, or whose issues the classifier labelled. A run still under way, one
 * that ended with no verdict, and reports of an older format are passed over.
 */
export function lastQaRun(attempts: readonly AttemptRow[]): QaRun | undefined {
  for (const attempt of attempts.toReversed()) {
    if (attempt.state !== QA || attempt.role !== QA_ROLE || attempt.outcome !== "succeeded") continue;
    const report = QaRunReport.safeParse(attempt.result).data;
    const verdict = report === undefined ? undefined : qaVerdict(report);
    if (report === undefined || verdict === undefined || (verdict === "issues" && classificationOf(attempt) === undefined)) continue;
    return { attempt, report, verdict, current: !attempts.some((other) => isTestDeploy(other) && BigInt(other.id) > BigInt(attempt.id)) };
  }
  return undefined;
}

/** The scenarios a run checked, `pass` or `fail`, on at least one viewport. */
export function checkedScenarios(report: Pick<QaRunReport, "checks">): Set<string> {
  return new Set(report.checks.filter((check) => check.settled && (check.status === "pass" || check.status === "fail")).map((check) => check.scenario));
}

/** A run's failed and blocked scenarios, in its order. */
export function failedScenarios(report: Pick<QaRunReport, "checks">): QaFailedScenario[] {
  return report.checks.flatMap(({ scenario, viewport, status, note }) => (status === "fail" || status === "blocked" ? [{ scenario, viewport, status, note }] : []));
}

/**
 * The tasks a QA report labelled `bug` reopens, in plan order (add-qa-explorer, decision 9): every
 * task whose `tasks.json` entry names a failed or blocked scenario, or the scenario of a blocker
 * or major finding. Such a scenario that no task names, and such a finding with no scenario,
 * reopen the plan's last task.
 */
export function qaTasksToReopen(report: QaRunReport, tasks: readonly TaskRow[]): string[] {
  const titles = [...failedScenarios(report).map((entry) => entry.scenario), ...report.findings.filter((finding) => finding.severity !== "minor").map((finding) => finding.scenario)];
  const named = new Set<string>();
  const last = tasks.at(-1);
  for (const title of titles) {
    const owners = title === null ? [] : tasks.filter((task) => task.scenarios.includes(title));
    if (owners.length === 0 && last !== undefined) named.add(last.taskId);
    for (const owner of owners) named.add(owner.taskId);
  }
  return tasks.filter((task) => named.has(task.taskId)).map((task) => task.taskId);
}

/**
 * What a task a QA report reopened gets in its builds: the failed and blocked scenarios it names,
 * and the findings on them, with, for the plan's last task, those no task names.
 */
export function qaFindingsFor(report: QaRunReport, tasks: readonly TaskRow[], taskId: string): QaBuildFindings {
  const task = tasks.find((row) => row.taskId === taskId);
  const isLast = tasks.at(-1)?.taskId === taskId;
  const unowned = (title: string | null) => title === null || !tasks.some((row) => row.scenarios.includes(title));
  const mine = (title: string | null) => (title !== null && task?.scenarios.includes(title) === true) || (isLast && unowned(title));
  return { scenarios: failedScenarios(report).filter((entry) => mine(entry.scenario)), findings: report.findings.filter((finding) => mine(finding.scenario)) };
}
