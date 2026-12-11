/**
 * add-qa-explorer task 2.3: migration 0010 (`work_items.qa_rounds`) and its queries, against the
 * local Postgres: counting a QA round, the reset on an escalated `/resume`, and a work item from
 * before the migration reading 0. CheckQA's and Adopt's use of them is proved in
 * factory/orchestrator.
 */
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { adoptWorkItem, closeAttempt, createWorkItem, findWorkItemByIssue, openAttempt, setQaRounds, setWorkItemState } from "../src/queries.ts";
import { createTestDatabase, type TestDatabase } from "../src/testing.ts";

const REPOSITORY = "miklospocsaji/vocab";

let db: TestDatabase;
let nextIssue = 1;

beforeAll(async () => {
  db = await createTestDatabase("qa");
  await migrate(db.pool);
  return () => db.close();
});

async function newWorkItem(state = "qa"): Promise<{ id: string; issueNumber: number }> {
  const issueNumber = nextIssue++;
  const item = await createWorkItem(db.pool, { repository: REPOSITORY, issueNumber, changeId: `add-qa-${String(issueNumber)}`, branch: `add-qa-${String(issueNumber)}`, state });
  return { id: item.id, issueNumber };
}

describe("migration 0010", () => {
  it("gives an existing work item 0 QA rounds", async () => {
    const old = await createTestDatabase("qa_backfill");
    const before = await mkdtemp(join(tmpdir(), "ledger-migrations-"));
    try {
      const all = resolve(import.meta.dirname, "../migrations");
      for (const file of (await readdir(all)).filter((name) => name < "0010")) await cp(join(all, file), join(before, file));
      await migrate(old.pool, before);
      await old.pool.query("INSERT INTO work_items (repository, issue_number, change_id, branch, state) VALUES ($1, 40, 'add-a', 'add-a', 'pr-open')", [REPOSITORY]);
      expect(await migrate(old.pool)).toEqual(["0010_qa", "0011_release"]);
      expect((await findWorkItemByIssue(old.pool, REPOSITORY, 40))?.qaRounds).toBe(0);
    } finally {
      await rm(before, { recursive: true, force: true });
      await old.close();
    }
  });

  it("refuses a negative count", async () => {
    const item = await newWorkItem();
    await expect(db.pool.query("UPDATE work_items SET qa_rounds = -1 WHERE id = $1", [item.id])).rejects.toThrow(/check/);
  });
});

describe("QA rounds", () => {
  it("counts a round: a new work item has 0, and setQaRounds stores the count", async () => {
    const item = await newWorkItem();
    expect((await findWorkItemByIssue(db.pool, REPOSITORY, item.issueNumber))?.qaRounds).toBe(0);
    expect((await setQaRounds(db.pool, item.id, 1)).qaRounds).toBe(1);
    expect((await setQaRounds(db.pool, item.id, 2)).qaRounds).toBe(2);
    // The same count again changes nothing: a repeated CheckQA counts a report once.
    expect((await setQaRounds(db.pool, item.id, 2)).qaRounds).toBe(2);
    expect((await findWorkItemByIssue(db.pool, REPOSITORY, item.issueNumber))?.qaRounds).toBe(2);
    await expect(setQaRounds(db.pool, "999999999", 1)).rejects.toThrow(/not found/);
  });

  it("resets on the adoption of an escalated work item, and keeps them for an aborted one", async () => {
    const escalated = await newWorkItem();
    await setQaRounds(db.pool, escalated.id, 3);
    await setWorkItemState(db.pool, escalated.id, "escalated", { from: "qa" });
    const adopted = await adoptWorkItem(db.pool, escalated.id, { from: "escalated", to: "build", executionArn: "arn:resume", freshDesignFlaws: true, freshRounds: true });
    expect(adopted.qaRounds).toBe(0);

    const aborted = await newWorkItem();
    await setQaRounds(db.pool, aborted.id, 1);
    await setWorkItemState(db.pool, aborted.id, "aborted", { from: "qa" });
    const resumed = await adoptWorkItem(db.pool, aborted.id, { from: "aborted", to: "reviewing", executionArn: "arn:resume", freshDesignFlaws: false, freshRounds: false });
    expect(resumed.qaRounds).toBe(1);
  });

  it("keeps a QA attempt and its classifier's attempt in state qa", async () => {
    const item = await newWorkItem();
    const qa = await openAttempt(db.pool, { workItemId: item.id, state: "qa", role: "qa-explorer", storePrefix: "qa/add-qa/1" });
    await closeAttempt(db.pool, qa.id, { outcome: "failed", failureReason: "login-failed" });
    const classifier = await openAttempt(db.pool, { workItemId: item.id, state: "qa", role: "failure-classifier" });
    expect([qa.state, classifier.state, qa.n, classifier.n]).toEqual(["qa", "qa", 1, 2]);
  });
});
