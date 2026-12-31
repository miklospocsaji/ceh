/**
 * add-qa-explorer task 6.1 and add-qa-skip-check task 5.3: the owner's commands while QA runs. `qa` gets the busy reply,
 * `/status` names the last QA verdict, the QA fix rounds used and how far the QA run is, and `/abort` stops the QA task, closes its
 * attempt `aborted` and frees `test`.
 */
import { closeAttempt, environmentStatus, findWorkItemByIssue, listAttempts, openAttempt, recordEvent, setAttemptClassification, setQaRounds, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser } from "../src/approval.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
import { openDeployAttempt } from "../src/prepare-test.ts";
import { qaAttemptPrefix } from "../src/qa-io.ts";
import { QA_PROGRESS_EVENT, QA_ROLE, type QaProgressEvent } from "../src/qa-run.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions, submitted, taskArn } from "./fake-executions.ts";

const f = useDeployFixture("commands_qa");
const OWNER = TARGET.owner;
const QA_TASK = taskArn("qa0123456789abcd");
const executionOf = (issueNumber: number) => `arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-${String(issueNumber)}-a1b2c3`;

let roles: { proposalAuthor: Role; architect: Role };
let executions: FakeExecutions;
let ecsTasks: FakeEcsTasks;

beforeAll(async () => {
  roles = { proposalAuthor: await loadRole("proposal-author", TARGET), architect: await loadRole("architect", TARGET) };
});

beforeEach(() => {
  executions = new FakeExecutions();
  ecsTasks = new FakeEcsTasks();
});

function context(): CommandContext {
  const base = { db: f.db.pool, forge: f.forge, target: TARGET };
  return {
    ...base,
    approve: cloudApprover({ ...base, taskTokens: f.tokens }),
    revise: cloudReviser({ ...base, taskTokens: f.tokens }),
    question: { runRole: () => Promise.reject(new Error("no session in these tests")), proposalAuthor: roles.proposalAuthor, architect: roles.architect },
    executions,
    ecsTasks,
    taskTokens: f.tokens,
  };
}

async function command(body: string, issueNumber: number) {
  const { id } = f.forge.addComment({ issueNumber, author: OWNER, body });
  return handleCommand(context(), issueNumber, id);
}

const current = async (issueNumber: number): Promise<WorkItemRow> => {
  const item = await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
  if (item === undefined) throw new Error(`no work item for #${String(issueNumber)}`);
  return item;
};
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const repliesOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);

/** A reviewed work item of a cloud execution that asked for `test`: it holds it, or waits. */
async function asking(issueNumber: number): Promise<WorkItemRow> {
  const item = await reviewedWorkItem(f, issueNumber);
  await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [item.id, executionOf(issueNumber)]);
  await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(issueNumber), `token-${String(issueNumber)}`);
  f.forge.comments.length = 0;
  return current(issueNumber);
}

const checkOf = (over: object) => ({ scenario: "Thing is shown", viewport: "mobile", settled: true, status: "pass", skipReason: null, note: "seen", steps: ["open"], screenshots: [], attempt: 1, skips: 0, ...over });
const reportOf = (...checks: object[]) => ({ commit: "a".repeat(40), checks, covered: [], untested: [], findings: [] });
/** The report of an earlier QA run that ended with issues. */
const ISSUES_REPORT = reportOf(checkOf({ status: "fail", note: "missing" }));
/** The report of a QA run that ended clean. */
const CLEAN_REPORT = reportOf(checkOf({}));
/** The report so far of a run that goes on. */
const OPEN_REPORT = reportOf(checkOf({}), checkOf({ viewport: "desktop", settled: false, status: null, attempt: null }));

/** A deploy of the work item to `test` that passed: a QA run follows it. */
async function deployed(item: WorkItemRow): Promise<void> {
  const deploy = await openDeployAttempt({ db: f.db.pool }, item);
  await closeAttempt(f.db.pool, deploy.id, { outcome: "succeeded", result: { commit: "a".repeat(40) } });
}
const progressed = (item: WorkItemRow, event: QaProgressEvent) => recordEvent(f.db.pool, item.id, QA_PROGRESS_EVENT, event);

/** #40 holds test, and its QA task runs attempt `n`; with `rounds` QA fix rounds before it. */
async function inQa(issueNumber = 40, options: { rounds?: number } = {}): Promise<WorkItemRow> {
  const item = await asking(issueNumber);
  await f.db.pool.query("UPDATE work_items SET state = 'qa' WHERE id = $1", [item.id]);
  const rounds = options.rounds ?? 0;
  for (let n = 1; n <= rounds; n++) {
    await deployed(item);
    const done = await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: QA_ROLE, storePrefix: qaAttemptPrefix(item.changeId, n) });
    await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'succeeded', result = $2, classification = $3 WHERE id = $1", [
      done.id,
      JSON.stringify(ISSUES_REPORT),
      JSON.stringify({ kind: "bug", evidence: "fixable" }),
    ]);
  }
  if (rounds > 0) await setQaRounds(f.db.pool, item.id, rounds);
  await deployed(item);
  await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: QA_ROLE, storePrefix: qaAttemptPrefix(item.changeId, rounds + 1) });
  executions.histories.set(executionOf(issueNumber), [submitted(QA_TASK)]);
  return current(issueNumber);
}

/** Ends the work item's running QA run with the report; returns its attempt's id. */
async function endRun(item: WorkItemRow, result: object): Promise<string> {
  const open = (await listAttempts(f.db.pool, item.id)).find((attempt) => attempt.role === QA_ROLE && attempt.endedAt === null);
  if (open === undefined) throw new Error("no open QA attempt");
  await closeAttempt(f.db.pool, open.id, { outcome: "succeeded", result });
  return open.id;
}

describe("commands during QA (task 6.1)", { timeout: 60_000 }, () => {
  it("Scenario: Command during QA gets the busy reply", async () => {
    await inQa(40);

    const outcome = await command("/question does it work on mobile?", 40);

    expect(outcome.outcome).toBe("busy");
    const replies = repliesOn(40);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("`qa` is running, so your `/question` was not applied and is not kept");
    expect(replies[0]).toContain("/question does it work on mobile?");
    expect((await current(40)).state).toBe("qa");
    expect(executions.stops).toEqual([]);
    expect((await listAttempts(f.db.pool, (await current(40)).id)).filter((attempt) => attempt.endedAt === null)).toHaveLength(1);
  });

  it("gives /approve and /revise the busy reply in QA too", async () => {
    await inQa(40);
    for (const verb of ["/approve", "/revise smaller"]) {
      f.forge.comments.length = 0;
      expect((await command(verb, 40)).outcome).toBe("busy");
      expect(repliesOn(40)[0]).toContain("`qa` is running");
    }
  });

  it("Scenario: Status during QA", async () => {
    await inQa(40, { rounds: 1 });

    await command("/status", 40);

    const [reply] = repliesOn(40);
    expect(reply).toContain("- State: `qa`");
    expect(reply).toContain("- QA: last verdict `issues`; 1 of 2 QA fix rounds used");
    expect(reply).toMatch(/holds `test`, at /);
    expect(reply).toContain(TARGET.environments.test.web);
    expect(reply).toContain("Nothing waits for you");
  });

  it("Scenario: Status names the QA run's progress", async () => {
    // The second run of the work item: two sessions have ended, and the third runs.
    const item = await inQa(40, { rounds: 1 });
    for (const [n, settled] of [[2, 20], [3, 41]] as const) {
      const open = (await listAttempts(f.db.pool, item.id)).find((attempt) => attempt.role === QA_ROLE && attempt.endedAt === null);
      await closeAttempt(f.db.pool, open?.id ?? "", { outcome: "succeeded", result: OPEN_REPORT });
      await progressed(item, { settled, total: 66, session: n });
      await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: QA_ROLE, storePrefix: qaAttemptPrefix(item.changeId, n + 1) });
    }

    await command("/status", 40);

    const [reply] = repliesOn(40);
    expect(reply).toContain("41 of 66 checks settled, session 3");
    // The run that goes on has no verdict: the last one is the first run's.
    expect(reply).toContain("- QA: last verdict `issues`; 1 of 2 QA fix rounds used");
  });

  it("shows no earlier run's progress, and none outside QA", async () => {
    const item = await asking(40);
    await deployed(item);
    await progressed(item, { settled: 41, total: 66, session: 3 });
    const replyIn = async (state: string) => {
      await f.db.pool.query("UPDATE work_items SET state = $2 WHERE id = $1", [item.id, state]);
      f.forge.comments.length = 0;
      await command("/status", 40);
      return repliesOn(40)[0];
    };
    expect(await replyIn("qa")).toContain("41 of 66 checks settled, session 3");
    for (const state of ["build", "awaiting-acceptance", "escalated"]) expect(await replyIn(state)).not.toContain("checks settled");
    // Another deploy, and the state is `qa` with no event of its run.
    await deployed(item);
    expect(await replyIn("qa")).not.toContain("checks settled");
    await progressed(item, { settled: 0, total: 66, session: 1 });
    expect(await replyIn("qa")).toContain("0 of 66 checks settled, session 1");
    await progressed(item, { settled: 0, total: 0, session: 1 });
    expect(await replyIn("qa")).toContain("nothing to check in a browser");
  });

  it("Scenario: Status before the first QA report", async () => {
    await inQa(40);
    await command("/status", 40);
    const [reply] = repliesOn(40);
    expect(reply).toContain("- QA: no QA report yet; 0 of 2 QA fix rounds used");
  });

  it("Scenario: Status after a first clean QA run", async () => {
    const item = await inQa(40);
    await endRun(item, CLEAN_REPORT);
    await f.db.pool.query("UPDATE work_items SET state = 'awaiting-acceptance' WHERE id = $1", [item.id]);

    await command("/status", 40);

    const [reply] = repliesOn(40);
    expect(reply).toContain("- State: `awaiting-acceptance`");
    expect(reply).toContain("- QA: last verdict `clean`; 0 of 2 QA fix rounds used");
  });

  it("Scenario: Status after the QA round limit", async () => {
    // Two fix rounds, and the third report is a `bug` too: it counts, but starts no fix round.
    const item = await inQa(40, { rounds: 2 });
    const attempt = await endRun(item, ISSUES_REPORT);
    await setAttemptClassification(f.db.pool, attempt, { kind: "bug", evidence: "fixable" });
    await setQaRounds(f.db.pool, item.id, 3);
    await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'qa' WHERE id = $1", [item.id]);

    await command("/status", 40);

    const [reply] = repliesOn(40);
    expect(reply).toContain("- State: `escalated`");
    expect(reply).toContain("- QA: last verdict `issues`; 2 of 2 QA fix rounds used");
  });

  it("Scenario: Abort during QA stops the QA task", async () => {
    await inQa(40);
    await asking(41);

    const outcome = await command("/abort", 40);

    expect(outcome.outcome).toBe("applied");
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(40)]);
    expect(ecsTasks.stops.map((stop) => stop.taskArn)).toEqual([QA_TASK]);
    const qa = (await listAttempts(f.db.pool, (await current(40)).id)).filter((attempt) => attempt.role === QA_ROLE);
    expect(qa).toMatchObject([{ outcome: "aborted" }]);
    expect(await current(40)).toMatchObject({ state: "aborted", stoppedIn: "qa" });
    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("token-41");
  });
});
