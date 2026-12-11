/**
 * add-acceptance-release tasks 5.1 to 5.3: a closed pull request, through the `command` task
 * (`command --pull-request <n>`, design.md, decisions 5, 15, 16 and 17), on the deploy fixture.
 */
import { findWorkItemByIssue, type WorkItemRow } from "@ceh/factory-ledger";
import { beforeEach, describe, expect, it } from "vitest";
import { handlePullRequestClosed, type PullRequestClosedContext } from "../src/commands/pull-request.ts";
import { changeIdOf, reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions } from "./fake-executions.ts";
import { git } from "./work-item-fixture.ts";

const f = useDeployFixture("pull_request_closed");

let executions: FakeExecutions;
let ecsTasks: FakeEcsTasks;
beforeEach(() => {
  executions = new FakeExecutions();
  ecsTasks = new FakeEcsTasks();
});

function context(): PullRequestClosedContext {
  return { db: f.db.pool, forge: f.forge, target: TARGET, executions, ecsTasks, taskTokens: f.tokens };
}

const current = async (issueNumber: number): Promise<WorkItemRow | undefined> => findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);

/** A pull request from `head`, closed unmerged; returns its number. */
async function closed(head: string): Promise<number> {
  if (git(f.remote, "branch", "--list", head) === "") git(f.remote, "branch", head, "master");
  const pr = await f.forge.openPullRequest({ head, base: "master", title: head, body: "" });
  f.forge.closePullRequest(pr.number);
  return pr.number;
}

describe("a closed pull request reaches the command task (task 5.1)", { timeout: 60_000 }, () => {
  it("Scenario: Pull request of no work item is ignored", async () => {
    await reviewedWorkItem(f, 40);
    const before = await current(40);
    const number = await closed("someone-elses-branch");

    const outcome = await handlePullRequestClosed(context(), number);

    expect(outcome).toMatchObject({ outcome: "ignored" });
    expect(f.forge.comments).toEqual([]);
    expect(await current(40)).toEqual(before);
    expect(executions.stops).toEqual([]);
    expect(executions.starts).toEqual([]);
  });

  it("ignores the follow-up archive branch, a released or rejected work item, and a pull request still open", async () => {
    const item = await reviewedWorkItem(f, 40);
    const followUp = await closed(`archive-${changeIdOf(40)}`);
    expect(await handlePullRequestClosed(context(), followUp)).toMatchObject({ outcome: "ignored", workItem: { id: item.id } });

    const open = await f.forge.openPullRequest({ head: changeIdOf(40), base: "master", title: "open", body: "" });
    expect(await handlePullRequestClosed(context(), open.number)).toMatchObject({ outcome: "ignored" });
    f.forge.closePullRequest(open.number);

    for (const state of ["released", "rejected"]) {
      await f.db.pool.query("UPDATE work_items SET state = $2 WHERE id = $1", [item.id, state]);
      expect(await handlePullRequestClosed(context(), open.number)).toMatchObject({ outcome: "ignored", workItem: { state } });
    }
    expect(f.forge.comments).toEqual([]);
  });
});
