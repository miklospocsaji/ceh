/**
 * add-acceptance-release tasks 4.2 to 4.4: the owner's `/approve`, `/revise` and `/question` while
 * a work item awaits acceptance, through the `command` task's handler, on the deploy fixture: the
 * work item holds `test`, its acceptance approval is open with a task token.
 */
import { existsSync, readdirSync } from "node:fs";
import { environmentStatus, findOpenApproval, findWorkItemByIssue, openApproval, type WorkItemRow } from "@ceh/factory-ledger";
import { LedgerRecorder, listAttempts } from "@ceh/factory-ledger";
import { loadRole, type Role, type RunRole } from "@ceh/factory-roles";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { APPROVAL_OUTPUT, cloudApprover, cloudReviser } from "../src/approval.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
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

beforeAll(async () => {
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
    expect(seen).toEqual(["README.md", "diff.patch", "issue.md", "tasks.json"]);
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
