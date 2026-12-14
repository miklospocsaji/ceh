// Migration 0009 and its queries (add-test-deploy task 2.2; design, "The lock"): the
// environments a work item can hold, and the queue of those waiting for one.
import { beforeAll, describe, expect, it } from "vitest";
import { inTransaction } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import {
  createWorkItem,
  environmentStatus,
  EnvironmentHeld,
  firstInQueue,
  heldEnvironment,
  holdEnvironment,
  lockEnvironment,
  queueForEnvironment,
  releaseEnvironment,
} from "../src/queries.ts";
import { createTestDatabase, type TestDatabase } from "../src/testing.ts";

const REPOSITORY = "miklospocsaji/vocab";

let db: TestDatabase;
let nextIssue = 1;
/** Each test gets its own repository, so their environments never meet. */
let nextRepository = 1;

beforeAll(async () => {
  db = await createTestDatabase("environments");
  await migrate(db.pool);
  return () => db.close();
});

const repository = (): string => `someone/repo-${String(nextRepository++)}`;

async function workItem(repo = REPOSITORY): Promise<{ id: string; issueNumber: number }> {
  const issueNumber = nextIssue++;
  const item = await createWorkItem(db.pool, { repository: repo, issueNumber, changeId: `add-thing-${String(issueNumber)}`, branch: `add-thing-${String(issueNumber)}`, state: "pr-open" });
  return { id: item.id, issueNumber };
}

describe("migration 0009", () => {
  it("allows one environment per repository and name, and a holder only with the time it was taken", async () => {
    await db.pool.query("INSERT INTO environments (repository, name) VALUES ('a/b', 'test')");
    await expect(db.pool.query("INSERT INTO environments (repository, name) VALUES ('a/b', 'test')")).rejects.toThrow(/environments_repository_name_key/);
    const item = await workItem("a/b");
    await expect(db.pool.query("UPDATE environments SET holder = $1 WHERE repository = 'a/b'", [item.id])).rejects.toThrow(/check/);
  });

  it("queues a work item at most once", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const item = await workItem();
    await db.pool.query("INSERT INTO environment_queue (environment_id, work_item_id, task_token) VALUES ($1, $2, 'one')", [env.id, item.id]);
    await expect(db.pool.query("INSERT INTO environment_queue (environment_id, work_item_id, task_token) VALUES ($1, $2, 'two')", [env.id, item.id])).rejects.toThrow(/environment_queue_work_item_id_key/);
  });
});

describe("environments", () => {
  it("creates an environment on first use, free, and finds the same one again", async () => {
    const repo = repository();
    const first = await lockEnvironment(db.pool, repo, "test");
    expect(first).toMatchObject({ repository: repo, name: "test", holder: null, heldSince: null });
    expect((await lockEnvironment(db.pool, repo, "test")).id).toBe(first.id);
    expect((await lockEnvironment(db.pool, repo, "prod")).id).not.toBe(first.id);
  });

  it("locks the environment's row until the transaction ends", async () => {
    const repo = repository();
    await lockEnvironment(db.pool, repo, "test");
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = inTransaction(db.pool, async (tx) => {
      await lockEnvironment(tx, repo, "test");
      order.push("first locked");
      await held;
      order.push("first done");
    });
    // Let the first transaction take the lock before the second asks for it.
    while (order.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = inTransaction(db.pool, async (tx) => {
      await lockEnvironment(tx, repo, "test");
      order.push("second locked");
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first locked", "first done", "second locked"]);
  });

  it("queues work items in the order they arrive", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const [a, b, c] = [await workItem(), await workItem(), await workItem()];
    await queueForEnvironment(db.pool, env.id, b.id, "token-b");
    await queueForEnvironment(db.pool, env.id, a.id, "token-a");
    await queueForEnvironment(db.pool, env.id, c.id, "token-c");
    expect(await firstInQueue(db.pool, env.id)).toMatchObject({ workItemId: b.id, taskToken: "token-b" });
    const status = await environmentStatus(db.pool, env.repository, "test");
    expect(status.queue.map((entry) => entry.issueNumber)).toEqual([b.issueNumber, a.issueNumber, c.issueNumber]);
  });

  it("keeps a repeated acquire in its place, with its new token", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const [a, b] = [await workItem(), await workItem()];
    await queueForEnvironment(db.pool, env.id, a.id, "token-a1");
    await queueForEnvironment(db.pool, env.id, b.id, "token-b");
    const again = await queueForEnvironment(db.pool, env.id, a.id, "token-a2");
    expect(again).toMatchObject({ workItemId: a.id, taskToken: "token-a2" });
    expect(await firstInQueue(db.pool, env.id)).toMatchObject({ workItemId: a.id, taskToken: "token-a2" });
    expect((await environmentStatus(db.pool, env.repository, "test")).queue.map((entry) => entry.workItemId)).toEqual([a.id, b.id]);
  });

  it("gives a free environment to a work item and takes it off the queue", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const [a, b] = [await workItem(), await workItem()];
    await queueForEnvironment(db.pool, env.id, a.id, "token-a");
    await queueForEnvironment(db.pool, env.id, b.id, "token-b");
    const held = await holdEnvironment(db.pool, env.id, a.id);
    expect(held.holder).toBe(a.id);
    expect(held.heldSince).toBeInstanceOf(Date);
    expect(await firstInQueue(db.pool, env.id)).toMatchObject({ workItemId: b.id });
    expect(await heldEnvironment(db.pool, a.id)).toMatchObject({ id: env.id, holder: a.id });
    expect(await heldEnvironment(db.pool, b.id)).toBeUndefined();

    const status = await environmentStatus(db.pool, env.repository, "test");
    expect(status.holder).toMatchObject({ workItemId: a.id, issueNumber: a.issueNumber });
    expect(status.holder?.heldSince).toEqual(held.heldSince);
    expect(status.queue.map((entry) => entry.workItemId)).toEqual([b.id]);
  });

  it("refuses to give an environment that is held", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const [a, b] = [await workItem(), await workItem()];
    await holdEnvironment(db.pool, env.id, a.id);
    await queueForEnvironment(db.pool, env.id, b.id, "token-b");
    await expect(holdEnvironment(db.pool, env.id, b.id)).rejects.toBeInstanceOf(EnvironmentHeld);
    // Nothing changed: a holds it, b still waits.
    const status = await environmentStatus(db.pool, env.repository, "test");
    expect(status.holder?.workItemId).toBe(a.id);
    expect(status.queue.map((entry) => entry.workItemId)).toEqual([b.id]);
  });

  it("releases an environment for its holder, and takes a waiting work item off the queue", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const [a, b, c] = [await workItem(), await workItem(), await workItem()];
    await holdEnvironment(db.pool, env.id, a.id);
    await queueForEnvironment(db.pool, env.id, b.id, "token-b");
    await queueForEnvironment(db.pool, env.id, c.id, "token-c");

    expect(await releaseEnvironment(db.pool, env.id, b.id)).toEqual({ held: false, queued: true });
    expect((await environmentStatus(db.pool, env.repository, "test")).queue.map((entry) => entry.workItemId)).toEqual([c.id]);

    expect(await releaseEnvironment(db.pool, env.id, a.id)).toEqual({ held: true, queued: false });
    const status = await environmentStatus(db.pool, env.repository, "test");
    expect(status.holder).toBeUndefined();
    expect((await lockEnvironment(db.pool, env.repository, "test")).heldSince).toBeNull();
    expect(status.queue.map((entry) => entry.workItemId)).toEqual([c.id]);
  });

  it("releases nothing for a work item that neither holds nor waits", async () => {
    const env = await lockEnvironment(db.pool, repository(), "test");
    const [holder, waiting, stranger] = [await workItem(), await workItem(), await workItem()];
    await holdEnvironment(db.pool, env.id, holder.id);
    await queueForEnvironment(db.pool, env.id, waiting.id, "token-w");
    const before = await environmentStatus(db.pool, env.repository, "test");

    expect(await releaseEnvironment(db.pool, env.id, stranger.id)).toEqual({ held: false, queued: false });
    expect(await environmentStatus(db.pool, env.repository, "test")).toEqual(before);
  });

  it("has no holder and an empty queue for an environment never used", async () => {
    expect(await environmentStatus(db.pool, repository(), "test")).toEqual({ holder: undefined, queue: [] });
  });
});
