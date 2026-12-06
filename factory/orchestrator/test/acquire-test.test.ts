/**
 * add-test-deploy task 4.1: AcquireTest, a waitForTaskToken task once the pull request is open.
 * A free `test` is taken at once, answering the token; otherwise the work item waits in the queue
 * with its execution paused, and its issue gets one comment naming the holder.
 */
import { environmentStatus, findWorkItemByIssue } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { NotApplicable } from "../src/approval.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { ACQUIRED_OUTPUT, TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { reviewedWorkItem, TARGET, TEST_BRANCH, useDeployFixture } from "./deploy-fixture.ts";

const f = useDeployFixture("acquire_test");

const ctx = () => ({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens });
const current = async (issueNumber: number) => findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber);

describe("AcquireTest", () => {
  it("Scenario: Free test environment is taken at once", async () => {
    const item = await reviewedWorkItem(f, 40);

    const outcome = await acquireTestState(ctx(), item, "token-40");

    expect(outcome.kind).toBe("held");
    // The token is answered, so the execution goes on to the deploy.
    expect(f.tokens.successes).toEqual([{ taskToken: "token-40", output: ACQUIRED_OUTPUT }]);
    expect((await status()).holder?.issueNumber).toBe(40);
    expect((await current(40))?.state).toBe("awaiting-test");
    expect(commentsOn(40)).toEqual([]);
  });

  it("Scenario: Second work item waits for test", async () => {
    await acquireTestState(ctx(), await reviewedWorkItem(f, 40), "token-40");
    const second = await reviewedWorkItem(f, 41);

    const outcome = await acquireTestState(ctx(), second, "token-41");

    expect(outcome).toMatchObject({ kind: "waiting", holder: { issueNumber: 40 } });
    expect((await current(41))?.state).toBe("awaiting-test");
    // Its token is not answered: the execution stays paused, with no task running.
    expect(f.tokens.successes.map((success) => success.taskToken)).toEqual(["token-40"]);
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([41]);
    // Nothing is pushed for it.
    expect(f.forge.branchSha(TEST_BRANCH)).toBeUndefined();
  });

  it("Scenario: Waiting work item names the holder", async () => {
    await acquireTestState(ctx(), await reviewedWorkItem(f, 40), "token-40");
    const second = await reviewedWorkItem(f, 41);

    await acquireTestState(ctx(), second, "token-41");
    // A repeated AcquireTest keeps its place and posts no second comment.
    await acquireTestState(ctx(), (await current(41)) ?? second, "token-41-again");

    const comments = commentsOn(41);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("#40");
    expect(comments[0]?.body).toMatch(/issue #40 closes/);
    expect(comments[0]?.body).toMatch(/abort/);
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([41]);
  });

  it("answers the new token of a work item that holds test already", async () => {
    const item = await reviewedWorkItem(f, 40);
    await acquireTestState(ctx(), item, "token-40");

    const again = await acquireTestState(ctx(), (await current(40)) ?? item, "token-40-again");

    expect(again.kind).toBe("held");
    expect(f.tokens.successes.map((success) => success.taskToken)).toEqual(["token-40", "token-40-again"]);
  });

  it.each(["reviewing", "deploying-test", "aborted", "escalated"])("refuses a work item in %s", async (state) => {
    const item = await reviewedWorkItem(f, 40, state);
    await expect(acquireTestState(ctx(), item, "token-40")).rejects.toBeInstanceOf(NotApplicable);
    expect(f.tokens.successes).toEqual([]);
    expect((await status()).queue).toEqual([]);
  });
});
