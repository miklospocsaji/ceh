/**
 * QA runs (add-qa-explorer design, "Flow" and "Files of a QA run"): what CheckTest and CheckQA
 * share. A QA run starts when a deploy passes its smoke check and holds up to MAX_QA_ATTEMPTS
 * attempts of the QA explorer; a failed sign-in is retried once and counts toward none.
 *
 * Each attempt is opened in the ledger by the worker, in state `qa` and role `qa-explorer`, once
 * its `input.json` and then `next.json` are written, so a crash before the open leaves nothing to
 * record, and `/abort` finds it open while the QA task runs. Its store prefix is
 * `qa/<change-id>/<n>`, with `n` counted over the work item's QA explorer attempts.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodeReviewResult, QaInput, type QaBuildFindings, type QaFailedScenario, type QaReport, type QaViewport } from "@ceh/factory-artifacts";
import { latestReview, listAttempts, openAttempt, type AttemptRow, type Db, type TaskRow, type WorkItemRow } from "@ceh/factory-ledger";
import type { RetryEvidence } from "@ceh/factory-roles";
import type { ArtifactStore } from "./build-io.ts";
import { changeFolder } from "./change-files.ts";
import type { HandlerContext } from "./handler.ts";
import { qaAttemptPrefix, qaInputKey, qaNextKey } from "./qa-io.ts";
import { reviewedHead } from "./review.ts";

const run = promisify(execFile);

/** The work item's state while QA runs, and its QA attempts' state. */
export const QA = "qa";
/** The QA explorer's attempts' role. */
export const QA_ROLE = "qa-explorer";
/** QA explorer attempts per QA run, failed sign-ins aside, before the work item escalates. */
export const MAX_QA_ATTEMPTS = 3;
/** Failed sign-ins per QA run: the second escalates. */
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

/**
 * Writes the next QA attempt's input, then `next.json`, then opens its attempt. The input is the
 * QA run's first one with the attempt's number and, on a retry, the last failure's evidence.
 */
export async function openQaAttempt(ctx: { db: Db; store: ArtifactStore }, item: WorkItemRow, base: Omit<QaInput, "attempt" | "evidence">, evidence?: RetryEvidence): Promise<AttemptRow> {
  const n = (await qaAttempts(ctx.db, item.id)).length + 1;
  const input: QaInput = QaInput.parse({ ...base, attempt: n, ...(evidence === undefined ? {} : { evidence: { reason: evidence.reason, evidence: evidence.evidence } }) });
  await ctx.store.put(qaInputKey(item.changeId, n), `${JSON.stringify(input, null, 2)}\n`);
  await ctx.store.put(qaNextKey(item.changeId), `${JSON.stringify({ attempt: n })}\n`);
  return openAttempt(ctx.db, { workItemId: item.id, state: QA, role: QA_ROLE, storePrefix: qaAttemptPrefix(item.changeId, n) });
}

/** A QA attempt's input, as the worker wrote it. */
export async function readQaInput(store: ArtifactStore, attempt: AttemptRow, changeId: string): Promise<QaInput> {
  return QaInput.parse(JSON.parse(await store.get(qaInputKey(changeId, qaAttemptNumber(attempt)))));
}

export interface StartQaContext extends HandlerContext {
  store: ArtifactStore;
  /** A fresh clone of the target's repository: the change's files are read at the reviewed head. */
  repo: string;
}

/**
 * The first attempt of a QA run, after a deploy of `commit` passed its smoke check: the issue,
 * `proposal.md` and the delta specs at the head the latest approving review read, the scenario
 * titles from those specs, and the target's web URL. No diff and no code. An open QA attempt (a
 * repeated CheckTest) is returned as it is.
 */
export async function startQa(ctx: StartQaContext, item: WorkItemRow, commit: string): Promise<AttemptRow> {
  const open = (await qaAttempts(ctx.db, item.id)).find((attempt) => attempt.endedAt === null);
  if (open !== undefined) return open;
  const head = await approvedHead(ctx, item);
  const folder = changeFolder(item.changeId);
  await run("git", ["fetch", "--quiet", "origin", `+refs/heads/${item.branch}:refs/remotes/origin/${item.branch}`], { cwd: ctx.repo });
  const proposal = await show(ctx.repo, head, `${folder}/proposal.md`);
  const paths = (await git(ctx.repo, "ls-tree", "-r", "--name-only", head, "--", `${folder}/specs`)).split("\n").filter((path) => path.endsWith("/spec.md"));
  const specs = await Promise.all(
    paths.sort().map(async (path) => ({ capability: path.slice(`${folder}/specs/`.length, -"/spec.md".length), content: await show(ctx.repo, head, path) })),
  );
  const scenarios = scenarioTitles(specs);
  if (specs.length === 0 || scenarios.length === 0) throw new Error(`the change ${item.changeId} has no scenario in its delta specs at ${head.slice(0, 7)}, so QA has nothing to check`);
  const issue = await ctx.forge.getIssue(item.issueNumber);
  return openQaAttempt(ctx, item, {
    target: ctx.target.name,
    changeId: item.changeId,
    commit,
    web: ctx.target.environments.test.web,
    issue: { number: issue.number, title: issue.title, body: issue.body },
    proposal,
    specs,
    scenarios,
  });
}

/** Every scenario title of the delta specs, in order, each once. */
export function scenarioTitles(specs: readonly { content: string }[]): string[] {
  const titles = specs.flatMap((spec) => [...spec.content.matchAll(/^####\s+Scenario:\s*(.+?)\s*$/gm)].map((match) => match[1] ?? ""));
  return [...new Set(titles.filter((title) => title !== ""))];
}

/** The scenario × viewport pairs a report must name, each once. */
export function expectedPairs(scenarios: readonly string[], viewports: readonly QaViewport[]): string[] {
  return scenarios.flatMap((scenario) => viewports.map((viewport) => pairKey(scenario, viewport)));
}

export function pairKey(scenario: string, viewport: string): string {
  return `${viewport}\u0000${scenario}`;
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

/** The scenarios a report checked, `pass` or `fail`, on at least one viewport. */
export function checkedScenarios(report: QaReport): Set<string> {
  return new Set(report.scenarios.filter((entry) => entry.status === "pass" || entry.status === "fail").map((entry) => entry.scenario));
}

/** A report's failed and blocked scenarios, in its order. */
export function failedScenarios(report: QaReport): QaFailedScenario[] {
  return report.scenarios.flatMap((entry) =>
    entry.status === "fail" || entry.status === "blocked" ? [{ scenario: entry.scenario, viewport: entry.viewport, status: entry.status, note: entry.note }] : [],
  );
}

/**
 * The tasks a QA report labelled `bug` reopens, in plan order (add-qa-explorer, decision 9): every
 * task whose `tasks.json` entry names a failed or blocked scenario, or the scenario of a blocker
 * or major finding. Such a scenario that no task names, and such a finding with no scenario,
 * reopen the plan's last task.
 */
export function qaTasksToReopen(report: QaReport, tasks: readonly TaskRow[]): string[] {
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
export function qaFindingsFor(report: QaReport, tasks: readonly TaskRow[], taskId: string): QaBuildFindings {
  const task = tasks.find((row) => row.taskId === taskId);
  const isLast = tasks.at(-1)?.taskId === taskId;
  const unowned = (title: string | null) => title === null || !tasks.some((row) => row.scenarios.includes(title));
  const mine = (title: string | null) => (title !== null && task?.scenarios.includes(title) === true) || (isLast && unowned(title));
  return { scenarios: failedScenarios(report).filter((entry) => mine(entry.scenario)), findings: report.findings.filter((finding) => mine(finding.scenario)) };
}
