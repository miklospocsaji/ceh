/**
 * add-acceptance-release tasks 4.2 to 4.4: the owner's `/approve`, `/revise` and `/question` while
 * a work item awaits acceptance, through the `command` task's handler, on the deploy fixture: the
 * work item holds `test`, its acceptance approval is open with a task token.
 */
import { environmentStatus, findOpenApproval, findWorkItemByIssue, openApproval, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { APPROVAL_OUTPUT, cloudApprover, cloudReviser } from "../src/approval.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions } from "./fake-executions.ts";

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

function context(): CommandContext {
  const base = { db: f.db.pool, forge: f.forge, target: TARGET };
  return {
    ...base,
    approve: cloudApprover({ ...base, taskTokens: f.tokens }),
    revise: cloudReviser({ ...base, taskTokens: f.tokens }),
    question: { runRole: () => Promise.reject(new Error("no session in these tests")), ...roles },
    executions,
    ecsTasks,
    taskTokens: f.tokens,
  };
}

async function command(body: string, issueNumber = 40) {
  const { id } = f.forge.addComment({ issueNumber, author: OWNER, body });
  return handleCommand(context(), issueNumber, id);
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
