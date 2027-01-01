/**
 * add-acceptance-release tasks 4.2 to 4.4: the owner's `/approve`, `/revise` and `/question` while
 * a work item awaits acceptance, through the `command` task's handler, on the deploy fixture: the
 * work item holds `test`, its acceptance approval is open with a task token.
 */
import { existsSync, readdirSync } from "node:fs";
import { closeAttempt, environmentStatus, findOpenApproval, findWorkItemByIssue, openApproval, openAttempt, type WorkItemRow } from "@ceh/factory-ledger";
import { LedgerRecorder, listAttempts } from "@ceh/factory-ledger";
import { loadRole, specRevisionLimits, type Role, type RunRole } from "@ceh/factory-roles";
import { beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { APPROVAL_OUTPUT, cloudApprover, cloudReviser } from "../src/approval.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
import { recordReleaseStep, type ReleaseStep } from "../src/release-step.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions } from "./fake-executions.ts";
import { createFakeRoleRunner } from "./fake-role-runner.ts";

const f = useDeployFixture("commands_acceptance");
const OWNER = TARGET.owner;
const TOKEN = "acceptance-token-40";
const executionOf = (issueNumber: number) => `arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-${String(issueNumber)}-a1b2c3`;

let roles: { proposalAuthor: Role; architect: Role; reviewer: Role };
let executions: FakeExecutions;
let ecsTasks: FakeEcsTasks;

beforeEach(async () => {
  roles = { proposalAuthor: await loadRole("proposal-author", TARGET), architect: await loadRole("architect", TARGET), reviewer: await loadRole("reviewer", TARGET) };
});

beforeEach(() => {
  executions = new FakeExecutions();
  ecsTasks = new FakeEcsTasks();
});

function context(runRole: RunRole = () => Promise.reject(new Error("no session in this test"))): CommandContext {
  const base = { db: f.db.pool, forge: f.forge, target: TARGET };
  return {
    ...base,
    approve: cloudApprover({ ...base, taskTokens: f.tokens }),
    revise: cloudReviser({ ...base, taskTokens: f.tokens }),
    question: { runRole, ...roles, store: f.store, home: f.root },
    executions,
    ecsTasks,
    taskTokens: f.tokens,
  };
}

async function command(body: string, issueNumber = 40, runRole?: RunRole) {
  const { id } = f.forge.addComment({ issueNumber, author: OWNER, body });
  return handleCommand(context(runRole), issueNumber, id);
}

const current = async (issueNumber = 40): Promise<WorkItemRow> => {
  const item = await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
  if (item === undefined) throw new Error(`no work item for #${String(issueNumber)}`);
  return item;
};
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const repliesOn = (issueNumber = 40) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);

/** #40 of a cloud execution, holding `test`, awaiting acceptance with its approval open. */
async function awaitingAcceptance(issueNumber = 40): Promise<WorkItemRow> {
  const item = await reviewedWorkItem(f, issueNumber);
  await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [item.id, executionOf(issueNumber)]);
  await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(issueNumber), `token-${String(issueNumber)}`);
  await f.db.pool.query("UPDATE work_items SET state = 'awaiting-acceptance' WHERE id = $1", [item.id]);
  await openApproval(f.db.pool, { workItemId: item.id, taskToken: TOKEN, kind: "acceptance" });
  f.forge.comments.length = 0;
  f.tokens.successes.length = 0;
  f.tokens.errors.clear();
  return current(issueNumber);
}

describe("/approve at acceptance (task 4.2)", { timeout: 60_000 }, () => {
  it("Scenario: Owner accepts the change", async () => {
    const workItem = await awaitingAcceptance();

    const outcome = await command("/approve");

    expect(outcome.outcome).toBe("applied");
    const { rows } = await f.db.pool.query<{ kind: string; state: string; resolved_by: string; outcome: string }>(
      "SELECT kind, state, resolved_by, outcome FROM approvals WHERE work_item_id = $1",
      [workItem.id],
    );
    expect(rows).toEqual([{ kind: "acceptance", state: "closed", resolved_by: OWNER, outcome: "approved" }]);
    expect(f.tokens.successes).toEqual([{ taskToken: TOKEN, output: APPROVAL_OUTPUT }]);
    expect((await current()).state).toBe("releasing");
    expect((await status()).holder?.issueNumber).toBe(40);
    const replies = repliesOn();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/being released/);
    expect(replies[0]).toContain(workItem.changeId);
  });

  it("reopens the approval and restores the state when resuming fails", async () => {
    const workItem = await awaitingAcceptance();
    f.tokens.errors.set(TOKEN, new Error("TaskTimedOut"));

    const outcome = await command("/approve");

    expect(outcome.outcome).toBe("refused");
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "acceptance", taskToken: TOKEN });
    expect((await current()).state).toBe("awaiting-acceptance");
    expect(repliesOn()[0]).toMatch(/as built did not go through/);
  });
});

describe("/revise at acceptance (fix-revise-updates-spec task 2.2)", { timeout: 60_000 }, () => {
  /** The work item with this much estimated cost so far. */
  async function costing(usd: number): Promise<WorkItemRow> {
    const workItem = await awaitingAcceptance();
    await f.db.pool.query("INSERT INTO attempts (work_item_id, state, role, n, outcome, ended_at, cost_usd_estimate) VALUES ($1, 'build', 'implementer', 1, 'succeeded', now(), $2)", [workItem.id, usd]);
    return workItem;
  }
  const sessions = () => specRevisionLimits().maxBudgetUsd + roles.reviewer.maxBudgetUsd;

  it("counts the budget of the proposal author's mode, not a proposal's, and the reviewer's together", async () => {
    // A proposal's budget of its own, so that the two differ.
    roles = { ...roles, proposalAuthor: { ...roles.proposalAuthor, maxBudgetUsd: specRevisionLimits().maxBudgetUsd + 5 } };
    const workItem = await costing(TARGET.budgetUsd.subscription - sessions() + 0.01);

    const outcome = await command("/revise swipe 120px");

    expect(outcome.outcome).toBe("refused");
    expect(repliesOn()[0]).toContain(`the budget of $${sessions().toFixed(2)} for its 2 sessions`);
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ state: "open" });
  });

  it("is applied within both budgets, and says that the specs come first", async () => {
    await costing(TARGET.budgetUsd.subscription - sessions());

    expect((await command("/revise swipe 120px")).outcome).toBe("applied");
    expect(repliesOn()[0]).toMatch(/proposal author first changes .* specs .*Then the reviewer maps/);
  });

  it("names the mode's limits file in /status when the revision of the specs stopped on a limit, and a proposal's for a proposal", async () => {
    const workItem = await awaitingAcceptance();
    for (const [state, file] of [["reviewing", "overlays/revise-specs.yaml"], ["proposal", "proposal-author.yaml"]] as const) {
      const attempt = await openAttempt(f.db.pool, { workItemId: workItem.id, state, role: "proposal-author" });
      await closeAttempt(f.db.pool, attempt.id, { outcome: "failed", failureReason: "max-turns" });
      await command("/status");
      expect(repliesOn().at(-1), state).toContain(`set in \`factory/roles/${file}\``);
    }
  });
});

describe("/question at acceptance (task 4.4)", { timeout: 60_000 }, () => {
  it("Scenario: Reviewer answers a question at acceptance", async () => {
    const workItem = await awaitingAcceptance();
    const answer = "An empty file imports nothing: `importThings` returns an empty list, as the test `Thing is shown` checks.";
    let seen: string[] = [];
    let model: string | undefined;
    const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [{ result: { answer } }]);
    const runRole: RunRole = async (role, item, evidence) => {
      // The input folder is there while the session runs: Review's files, at the branch head.
      seen = item.inputDir === undefined ? [] : readdirSync(item.inputDir).sort();
      model = role.model;
      return fake.runRole(role, item, evidence);
    };

    const outcome = await command("/question what happens to an empty file?", 40, runRole);

    expect(outcome.outcome).toBe("applied");
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call?.role).toBe("reviewer");
    expect(call?.config.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(call?.config.writable).toEqual([]);
    expect(model).toBe(roles.reviewer.model);
    expect(call?.item.prompt).toContain("what happens to an empty file?");
    expect(call?.item.prompt).toContain(`${call?.item.inputDir ?? "?"}/README.md`);
    expect(seen).toEqual(["README.md", "already-passing.json", "diff.patch", "issue.md", "tasks.json"]);
    expect(existsSync(call?.item.inputDir ?? "/")).toBe(false);
    const replies = repliesOn();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(answer);
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "acceptance", state: "open", taskToken: TOKEN });
    expect((await current()).state).toBe("awaiting-acceptance");
    expect((await listAttempts(f.db.pool, workItem.id)).at(-1)).toMatchObject({ state: "acceptance-question", role: "reviewer", outcome: "succeeded" });
    expect(f.tokens.successes).toEqual([]);
  });
});

describe("commands at acceptance, in Release and after it (task 7.1)", { timeout: 60_000 }, () => {
  /** An applied acceptance `/revise`, as the ledger records one. */
  async function revisedOnce(workItem: WorkItemRow): Promise<void> {
    await f.db.pool.query(
      "INSERT INTO comments (work_item_id, repository, issue_number, github_comment_id, author, verb, body, outcome, state_met) VALUES ($1, $2, $3, 9001, $4, 'revise', '/revise bigger', 'applied', 'awaiting-acceptance')",
      [workItem.id, TARGET.repository, workItem.issueNumber, OWNER],
    );
  }

  it("Scenario: Command while releasing gets the busy reply", async () => {
    const workItem = await awaitingAcceptance();
    await f.db.pool.query("UPDATE work_items SET state = 'releasing' WHERE id = $1", [workItem.id]);

    const outcome = await command("/revise rename the button");

    expect(outcome.outcome).toBe("busy");
    expect(repliesOn()).toEqual([expect.stringContaining("`releasing` is running, so your `/revise` was not applied and is not kept")]);
    expect(await current()).toMatchObject({ state: "releasing" });
    expect(executions.stops).toEqual([]);
  });

  it("Scenario: Status at acceptance", async () => {
    const workItem = await awaitingAcceptance();
    await revisedOnce(workItem);
    await f.db.pool.query("INSERT INTO attempts (work_item_id, state, role, n, outcome, result, ended_at) VALUES ($1, 'qa', 'qa-explorer', 1, 'succeeded', $2, now())", [workItem.id, JSON.stringify({ commit: "a".repeat(40), checks: [], covered: ["Thing is shown"], untested: [], findings: [] })]);

    await command("/status");

    const [reply] = repliesOn();
    expect(reply).toContain("`awaiting-acceptance`");
    expect(reply).toContain("1 of 5 revisions");
    expect(reply).toContain("last verdict `clean`");
    expect(reply).toContain(TARGET.environments.test.web);
    expect(reply).toMatch(/waits for your acceptance/);
  });

  it("Scenario: Status while releasing", async () => {
    const workItem = await awaitingAcceptance();
    await f.db.pool.query("UPDATE work_items SET state = 'releasing' WHERE id = $1", [workItem.id]);
    await recordReleaseStep(f.db.pool, workItem, { step: "waiting-for-checks", checks: ["check"] });

    await command("/status");

    const [reply] = repliesOn();
    expect(reply).toContain("`releasing`");
    expect(reply).toMatch(/Current step: waiting for `check`/);
    expect(reply).toMatch(/Nothing waits for you/);
  });

  it("names each release step, and the production commit once released", async () => {
    const workItem = await awaitingAcceptance();
    await f.db.pool.query("UPDATE work_items SET state = 'releasing' WHERE id = $1", [workItem.id]);
    const steps: [ReleaseStep, RegExp][] = [
      [{ step: "archive" }, /Current step: archiving the change/],
      [{ step: "merged", commit: "a".repeat(40) }, /Current step: merged at aaaaaaa/],
      [{ step: "deploying-production", deploy: 3, commit: "b".repeat(40) }, /Current step: deploying production .*bbbbbbb/],
    ];
    for (const [step, expected] of steps) {
      f.forge.comments.length = 0;
      await recordReleaseStep(f.db.pool, workItem, step);
      await command("/status");
      expect(repliesOn()[0]).toMatch(expected);
    }

    await f.db.pool.query("INSERT INTO attempts (work_item_id, state, role, n, outcome, result, ended_at) VALUES ($1, 'releasing', 'deploy', 1, 'succeeded', $2, now())", [workItem.id, JSON.stringify({ commit: "c".repeat(40) })]);
    await f.db.pool.query("UPDATE work_items SET state = 'released' WHERE id = $1", [workItem.id]);
    f.forge.comments.length = 0;
    await command("/status");
    const [reply] = repliesOn();
    expect(reply).toContain(`Production: ${TARGET.environments.prod.web}, at commit ${"c".repeat(40)}`);
    expect(reply).toMatch(/the change is released/);
  });

  it("Scenario: Abort at acceptance frees test", async () => {
    await awaitingAcceptance(40);
    await reviewedWorkItem(f, 41);
    await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE issue_number = $1", [41, executionOf(41)]);
    await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(41), "token-41");
    f.forge.comments.length = 0;

    const outcome = await command("/abort");

    expect(outcome.outcome).toBe("applied");
    expect(executions.stops.map((stop) => stop.executionArn)).toEqual([executionOf(40)]);
    const { rows } = await f.db.pool.query<{ kind: string; outcome: string }>("SELECT kind, outcome FROM approvals WHERE work_item_id = $1", [(await current(40)).id]);
    expect(rows).toEqual([{ kind: "acceptance", outcome: "aborted" }]);
    expect(await current(40)).toMatchObject({ state: "aborted", stoppedIn: "awaiting-acceptance" });
    expect((await status()).holder?.issueNumber).toBe(41);
  });

  it("Scenario: Abort with nothing running is answered", async () => {
    for (const [issueNumber, state] of [
      [40, "aborted"],
      [41, "escalated"],
      [42, "released"],
    ] as const) {
      const item = await reviewedWorkItem(f, issueNumber);
      await f.db.pool.query("UPDATE work_items SET state = $2, execution_arn = $3 WHERE id = $1", [item.id, state, executionOf(issueNumber)]);
    }
    f.forge.addIssue({ number: 43, title: "Rejected" });
    const rejected = await reviewedWorkItem(f, 43);
    await f.db.pool.query("UPDATE work_items SET state = 'rejected', execution_arn = $2 WHERE id = $1", [rejected.id, executionOf(43)]);
    f.forge.addIssue({ number: 44, title: "pr-open, not holding test" });
    const open = await reviewedWorkItem(f, 44);
    await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [open.id, executionOf(44)]);
    f.forge.addIssue({ number: 45, title: "No work item" });

    for (const issueNumber of [40, 41, 42, 43, 44, 45]) {
      const before = (await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber))?.state;
      const outcome = await command("/abort", issueNumber);
      expect(outcome.outcome).toBe("refused");
      expect(repliesOn(issueNumber)).toEqual([expect.stringMatching(/Nothing runs/)]);
      expect((await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber))?.state).toBe(before);
    }
    expect(executions.stops).toEqual([]);
  });

  it("Scenario: Revise after release is answered", async () => {
    const workItem = await awaitingAcceptance();
    await f.db.pool.query("UPDATE work_items SET state = 'released' WHERE id = $1", [workItem.id]);

    const outcome = await command("/revise make it blue");

    expect(outcome.outcome).toBe("refused");
    const [reply] = repliesOn();
    expect(reply).toMatch(/is released/);
    expect(reply).toMatch(/new issue/);
    expect(await current()).toMatchObject({ state: "released" });
  });

  it("answers /approve and /question after a rejection as done", async () => {
    const workItem = await awaitingAcceptance();
    await f.db.pool.query("UPDATE work_items SET state = 'rejected' WHERE id = $1", [workItem.id]);

    for (const verb of ["/approve", "/question why?"]) {
      f.forge.comments.length = 0;
      expect((await command(verb)).outcome).toBe("refused");
      expect(repliesOn()).toEqual([expect.stringMatching(/is rejected/)]);
    }
    expect(f.tokens.successes).toEqual([]);
  });
});
