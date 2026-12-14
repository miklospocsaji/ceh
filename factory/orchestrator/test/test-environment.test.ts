/**
 * add-test-deploy task 2.3: the `test` environment's lock (design, "The lock"): acquireTest,
 * freeTest and the handover, on the real ledger with a fake Step Functions client.
 */
import { createWorkItem, environmentStatus, migrate, type WorkItemRow } from "@ceh/factory-ledger";
import { createTestDatabase, type TestDatabase } from "@ceh/factory-ledger/testing";
import { testTarget } from "@ceh/factory-target/testing";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TaskTokens } from "../src/approval.ts";
import { acquireTest, ACQUIRED_OUTPUT, freeTest, TEST_ENVIRONMENT, type TestLockContext } from "../src/test-environment.ts";

/** A Step Functions error, as the SDK throws it: the error's name is the API's error code. */
function sfnError(name: string): Error {
  const error = new Error(`${name}: from the fake`);
  error.name = name;
  return error;
}

/** SendTaskSuccess with a scripted error per token, and a delay so two calls overlap. */
class FakeStepFunctions implements TaskTokens {
  readonly successes: { taskToken: string; output: string }[] = [];
  /** Tokens whose SendTaskSuccess rejects with this error, every time. */
  readonly errors = new Map<string, Error>();
  delayMs = 0;

  async succeed(taskToken: string, output: string): Promise<void> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const error = this.errors.get(taskToken);
    if (error !== undefined) throw error;
    this.successes.push({ taskToken, output });
  }

  fail(): Promise<void> {
    return Promise.reject(new Error("the lock never fails a task"));
  }
}

let db: TestDatabase;
let sfn: FakeStepFunctions;
let ctx: TestLockContext;
let nextIssue = 40;
/** Each test works on its own repository, so their environments never meet. */
let nextRepository = 1;

beforeAll(async () => {
  db = await createTestDatabase("test_environment");
  await migrate(db.pool);
  return () => db.close();
});

beforeEach(() => {
  sfn = new FakeStepFunctions();
  ctx = { db: db.pool, target: testTarget({ repository: `miklospocsaji/vocab-${String(nextRepository++)}` }), taskTokens: sfn };
});

async function workItem(): Promise<WorkItemRow> {
  const issueNumber = nextIssue++;
  return createWorkItem(db.pool, {
    repository: ctx.target.repository,
    issueNumber,
    changeId: `add-thing-${String(issueNumber)}`,
    branch: `add-thing-${String(issueNumber)}`,
    state: "awaiting-test",
  });
}

const token = (item: WorkItemRow, n = 1): string => `token-${String(item.issueNumber)}-${String(n)}`;
const status = () => environmentStatus(db.pool, ctx.target.repository, TEST_ENVIRONMENT);
const waiting = async (): Promise<number[]> => (await status()).queue.map((entry) => entry.issueNumber);

describe("acquiring test", () => {
  it("gives a free test environment at once, answering the token", async () => {
    const first = await workItem();
    const outcome = await acquireTest(ctx, first, token(first));
    expect(outcome).toMatchObject({ held: true });
    expect(sfn.successes).toEqual([{ taskToken: token(first), output: ACQUIRED_OUTPUT }]);
    expect((await status()).holder?.issueNumber).toBe(first.issueNumber);
    expect(await waiting()).toEqual([]);
  });

  it("queues a work item while another holds test, and names the holder", async () => {
    const [first, second] = [await workItem(), await workItem()];
    await acquireTest(ctx, first, token(first));
    const outcome = await acquireTest(ctx, second, token(second));
    expect(outcome).toEqual({ held: false, holder: { workItemId: first.id, issueNumber: first.issueNumber } });
    expect(sfn.successes.map((call) => call.taskToken)).toEqual([token(first)]);
    expect(await waiting()).toEqual([second.issueNumber]);
  });

  it("answers the new token of a work item that holds test already", async () => {
    const first = await workItem();
    await acquireTest(ctx, first, token(first, 1));
    const again = await acquireTest(ctx, first, token(first, 2));
    expect(again).toMatchObject({ held: true });
    expect(sfn.successes.map((call) => call.taskToken)).toEqual([token(first, 1), token(first, 2)]);
    expect((await status()).holder?.issueNumber).toBe(first.issueNumber);
    expect(await waiting()).toEqual([]);
  });

  it("keeps a waiting work item's place when it asks again", async () => {
    const [first, second, third] = [await workItem(), await workItem(), await workItem()];
    await acquireTest(ctx, first, token(first));
    await acquireTest(ctx, second, token(second, 1));
    await acquireTest(ctx, third, token(third));
    await acquireTest(ctx, second, token(second, 2));
    expect(await waiting()).toEqual([second.issueNumber, third.issueNumber]);

    await freeTest(ctx, first);
    expect(sfn.successes.at(-1)?.taskToken).toBe(token(second, 2));
  });

  it("Scenario: Two work items that arrive together do not both get test", async () => {
    const [first, second] = [await workItem(), await workItem()];
    // Each SendTaskSuccess takes a while, so the second acquire arrives while the first hands over.
    sfn.delayMs = 50;
    const outcomes = await Promise.all([acquireTest(ctx, first, token(first)), acquireTest(ctx, second, token(second))]);

    expect(outcomes.filter((outcome) => outcome.held)).toHaveLength(1);
    expect(sfn.successes).toHaveLength(1);
    const now = await status();
    const holder = now.holder?.issueNumber;
    expect([first.issueNumber, second.issueNumber]).toContain(holder);
    expect(now.queue.map((entry) => entry.issueNumber)).toEqual([holder === first.issueNumber ? second.issueNumber : first.issueNumber]);
    expect(sfn.successes[0]?.taskToken).toBe(holder === first.issueNumber ? token(first) : token(second));
  });
});

describe("freeing test", () => {
  it("Scenario: Next work item deploys", async () => {
    const [w40, w41, w42] = [await workItem(), await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    await acquireTest(ctx, w41, token(w41));
    await acquireTest(ctx, w42, token(w42));

    const freed = await freeTest(ctx, w40);
    expect(freed).toMatchObject({ held: true, queued: false, next: { workItemId: w41.id, issueNumber: w41.issueNumber } });
    // #41's AcquireTest is answered, so its execution goes on to the deploy.
    expect(sfn.successes.map((call) => call.taskToken)).toEqual([token(w40), token(w41)]);
    expect(sfn.successes.at(-1)?.output).toBe(ACQUIRED_OUTPUT);
    expect((await status()).holder?.issueNumber).toBe(w41.issueNumber);
    expect(await waiting()).toEqual([w42.issueNumber]);
  });

  it("Scenario: Dead waiting execution is skipped", async () => {
    const [w40, w41, w42] = [await workItem(), await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    await acquireTest(ctx, w41, token(w41));
    await acquireTest(ctx, w42, token(w42));
    // #41's execution was stopped in the console: Step Functions no longer knows its token.
    sfn.errors.set(token(w41), sfnError("TaskDoesNotExist"));

    const freed = await freeTest(ctx, w40);
    expect(freed.next).toEqual({ workItemId: w42.id, issueNumber: w42.issueNumber });
    expect(freed.handoverError).toBeUndefined();
    expect((await status()).holder?.issueNumber).toBe(w42.issueNumber);
    expect(await waiting()).toEqual([]);
  });

  it.each(["TaskTimedOut", "InvalidToken"])("drops a waiting work item whose token is %s", async (name) => {
    const [w40, w41] = [await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    await acquireTest(ctx, w41, token(w41));
    sfn.errors.set(token(w41), sfnError(name));

    const freed = await freeTest(ctx, w40);
    expect(freed.next).toBeUndefined();
    expect((await status()).holder).toBeUndefined();
    expect(await waiting()).toEqual([]);
  });

  it("leaves test free and the queue as it is when the handover fails another way, and hands over at the next free or acquire", async () => {
    const [w40, w41, w42] = [await workItem(), await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    await acquireTest(ctx, w41, token(w41));
    const network = sfnError("TimeoutError");
    sfn.errors.set(token(w41), network);

    const freed = await freeTest(ctx, w40);
    expect(freed).toMatchObject({ held: true, next: undefined, handoverError: network });
    expect((await status()).holder).toBeUndefined();
    expect(await waiting()).toEqual([w41.issueNumber]);

    // Step Functions answers again: the next acquire hands test to #41 first, and #42 waits.
    sfn.errors.delete(token(w41));
    const outcome = await acquireTest(ctx, w42, token(w42));
    expect(outcome).toEqual({ held: false, holder: { workItemId: w41.id, issueNumber: w41.issueNumber } });
    expect((await status()).holder?.issueNumber).toBe(w41.issueNumber);
    expect(await waiting()).toEqual([w42.issueNumber]);
  });

  it("takes a waiting work item off the queue without handing test over", async () => {
    const [w40, w41, w42] = [await workItem(), await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    await acquireTest(ctx, w41, token(w41));
    await acquireTest(ctx, w42, token(w42));

    expect(await freeTest(ctx, w41)).toMatchObject({ held: false, queued: true, next: undefined });
    expect((await status()).holder?.issueNumber).toBe(w40.issueNumber);
    expect(await waiting()).toEqual([w42.issueNumber]);
    expect(sfn.successes).toHaveLength(1);
  });

  it("does nothing for a work item that neither holds nor waits", async () => {
    const [w40, w41, stranger] = [await workItem(), await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    await acquireTest(ctx, w41, token(w41));
    const before = await status();

    expect(await freeTest(ctx, stranger)).toEqual({ held: false, queued: false, next: undefined });
    expect(await status()).toEqual(before);
    expect(sfn.successes).toHaveLength(1);
  });

  it("frees test with nothing queued, and the next acquire takes it at once", async () => {
    const [w40, w41] = [await workItem(), await workItem()];
    await acquireTest(ctx, w40, token(w40));
    expect(await freeTest(ctx, w40)).toEqual({ held: true, queued: false, next: undefined });
    expect((await status()).holder).toBeUndefined();
    expect(await acquireTest(ctx, w41, token(w41))).toMatchObject({ held: true });
  });
});
