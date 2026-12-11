/**
 * add-test-deploy tasks 5.1 and 5.2: the owner's commands and a closed issue around the `test`
 * environment. `/abort` and a closed issue free `test` or leave its queue; `deploying-test` gets the
 * busy reply, `awaiting-test` its own; `/status` names the holder or the queue.
 */
import { environmentStatus, findWorkItemByIssue, listAttempts, openAttempt, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser } from "../src/approval.ts";
import { handleCommand, handleIssueClosed, type CommandContext } from "../src/commands/handle.ts";
import { handlePullRequestClosed } from "../src/commands/pull-request.ts";
import { DEPLOY_ROLE } from "../src/prepare-test.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { reviewedWorkItem, TARGET, TEST_BRANCH, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions, submitted, taskArn } from "./fake-executions.ts";

const f = useDeployFixture("commands_test_deploy");
const OWNER = TARGET.owner;
const DEPLOYER_TASK = taskArn("deploy0123456789");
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

/** #40 holds test and its deployer task runs; its deploy attempt is open. */
async function deploying(issueNumber = 40): Promise<WorkItemRow> {
  const item = await asking(issueNumber);
  await f.db.pool.query("UPDATE work_items SET state = 'deploying-test' WHERE id = $1", [item.id]);
  await openAttempt(f.db.pool, { workItemId: item.id, state: "deploying-test", role: DEPLOY_ROLE, storePrefix: `deploys/${item.changeId}/1` });
  executions.histories.set(executionOf(issueNumber), [submitted(DEPLOYER_TASK)]);
  return current(issueNumber);
}

/** #40 was deployed: `pr-open`, holding test, its execution ended. */
async function deployedAndOpen(issueNumber = 40): Promise<WorkItemRow> {
  const item = await asking(issueNumber);
  await f.db.pool.query("UPDATE work_items SET state = 'pr-open' WHERE id = $1", [item.id]);
  executions.statuses.set(executionOf(issueNumber), "SUCCEEDED");
  return current(issueNumber);
}

describe("/abort and a closed issue free test (task 5.1)", { timeout: 60_000 }, () => {
  it("Scenario: Abort during a deploy frees test", async () => {
    await deploying(40);
    await asking(41);

    const outcome = await command("/abort", 40);

    expect(outcome.outcome).toBe("applied");
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(40)]);
    expect(ecsTasks.stops.map((stop) => stop.taskArn)).toEqual([DEPLOYER_TASK]);
    const attempts = (await listAttempts(f.db.pool, (await current(40)).id)).filter((attempt) => attempt.role === DEPLOY_ROLE);
    expect(attempts).toMatchObject([{ outcome: "aborted" }]);
    expect(await current(40)).toMatchObject({ state: "aborted", stoppedIn: "deploying-test" });
    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("token-41");
  });

  it("Scenario: Abort with the pull request open frees test", async () => {
    await deployedAndOpen(40);
    const pushesBefore = f.forge.forcedPushes.length;

    const outcome = await command("/abort", 40);

    expect(outcome.outcome).toBe("applied");
    expect((await status()).holder).toBeUndefined();
    expect(await current(40)).toMatchObject({ state: "aborted", stoppedIn: "pr-open" });
    expect(executions.stops).toEqual([]);
    expect(f.forge.forcedPushes).toHaveLength(pushesBefore);
    const [reply] = repliesOn(40);
    expect(reply).toMatch(/`test` is free/);
    expect(reply).toContain("/resume");
    expect(reply).toMatch(/deploys the change again/);
  });

  it("still answers /abort on a pr-open work item without test that nothing runs", async () => {
    const item = await reviewedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [item.id, executionOf(40)]);
    expect((await command("/abort", 40)).outcome).toBe("refused");
    expect((await current(40)).state).toBe("pr-open");
  });

  it("Scenario: Aborted waiting work item leaves the queue", async () => {
    await deployedAndOpen(40);
    await asking(41);
    await asking(42);

    await command("/abort", 41);
    expect(await current(41)).toMatchObject({ state: "aborted", stoppedIn: "awaiting-test" });
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([42]);

    // #40's issue closes: test goes to #42, not #41.
    await handleIssueClosed(context(), 40);
    expect((await status()).holder?.issueNumber).toBe(42);
    expect(f.tokens.successes.map((success) => success.taskToken)).not.toContain("token-41");
  });

  it("Scenario: Closing the issue while waiting for test leaves the queue", async () => {
    await deployedAndOpen(40);
    await asking(41);

    const outcome = await handleIssueClosed(context(), 41);

    expect(outcome.outcome).toBe("aborted");
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(41)]);
    expect(await current(41)).toMatchObject({ state: "aborted", stoppedIn: "awaiting-test" });
    expect((await status()).queue).toEqual([]);
    expect((await status()).holder?.issueNumber).toBe(40);
  });

  it("a merge by hand of a pr-open holder releases it, and it keeps test until released", async () => {
    // add-acceptance-release: the merge releases the change; the closed issue frees nothing. The
    // scenario "Merged pull request frees test" runs the whole release (release.test.ts).
    const workItem = await deployedAndOpen(40);
    const pr = await f.forge.openPullRequest({ head: workItem.branch, base: "master", title: "Add thing 40", body: "" });
    f.forge.addIssue({ number: pr.number, title: pr.title });
    const pushesBefore = f.forge.forcedPushes.length;
    const testBefore = f.forge.branchSha(TEST_BRANCH);
    await f.forge.mergeByHand(pr.number);

    expect(await handlePullRequestClosed(context(), pr.number)).toMatchObject({ outcome: "released" });
    expect((await handleIssueClosed(context(), 40)).outcome).toBe("nothing");

    // Released by a new execution, which frees `test` once the work item is `released` (task 6.4).
    expect(await current(40)).toMatchObject({ state: "releasing" });
    expect(executions.starts.map((start) => start.name)).toEqual([`issue-40-release-${String(pr.number)}`]);
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(f.forge.forcedPushes).toHaveLength(pushesBefore);
    expect(f.forge.branchSha(TEST_BRANCH)).toBe(testBefore);
  });

  it("frees test when the issue of a pr-open holder closes with its pull request unmerged", async () => {
    await deployedAndOpen(40);

    const outcome = await handleIssueClosed(context(), 40);

    expect(outcome.outcome).toBe("freed");
    expect((await status()).holder).toBeUndefined();
    expect((await current(40)).state).toBe("pr-open");
    expect(executions.stops).toEqual([]);
    const replies = repliesOn(40);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/`test` is free/);
  });
});

describe("replies and /status around test (task 5.2)", { timeout: 60_000 }, () => {
  it("Scenario: Command while deploying gets the busy reply", async () => {
    await deploying(40);

    const outcome = await command("/approve", 40);

    expect(outcome.outcome).toBe("busy");
    expect(repliesOn(40)).toEqual([expect.stringContaining("`deploying-test` is running, so your `/approve` was not applied and is not kept")]);
    expect((await current(40)).state).toBe("deploying-test");
    expect(executions.stops).toEqual([]);
  });

  it("Scenario: Approve while waiting for test is answered", async () => {
    await deployedAndOpen(40);
    await asking(41);

    for (const verb of ["/approve", "/revise smaller", "/question why?"]) {
      f.forge.comments.length = 0;
      const outcome = await command(verb, 41);
      expect(outcome.outcome).toBe("refused");
      const replies = repliesOn(41);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatch(/Nothing awaits approval/);
      expect(replies[0]).toMatch(/waits for `test`/);
      expect(replies[0]).toContain("#40");
    }
    expect((await current(41)).state).toBe("awaiting-test");
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([41]);
  });

  it("Scenario: Status while waiting for test", async () => {
    await deployedAndOpen(40);
    await asking(41);

    await command("/status", 41);

    const [reply] = repliesOn(41);
    expect(reply).toContain("`awaiting-test`");
    expect(reply).toMatch(/#40 holds `test`/);
  });

  it("Scenario: Status while holding test", async () => {
    await deployedAndOpen(40);

    await command("/status", 40);

    const [reply] = repliesOn(40);
    expect(reply).toContain("`pr-open`");
    expect(reply).toMatch(/holds `test`/);
    expect(reply).toContain(TARGET.environments.test.web);
    expect(reply).toMatch(/closes/);
    expect(reply).toContain("/abort");
  });
});
