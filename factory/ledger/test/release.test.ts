/**
 * add-acceptance-release task 2.3: migration 0011 (the approval kind `acceptance`, the outcomes
 * `rejected` and `merged-by-hand`) and its queries, against the local Postgres. The handlers' use
 * of them is proved in factory/orchestrator.
 */
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import {
  closeApproval,
  closeAttempt,
  createWorkItem,
  findOpenApproval,
  latestApproval,
  openApproval,
  openAttempt,
  openQuestionAttempt,
  recordComment,
  stageComments,
  stageQuestions,
  type ApprovalOutcome,
  type NewComment,
  type WorkItemRow,
} from "../src/queries.ts";
import { createTestDatabase, type TestDatabase } from "../src/testing.ts";

const REPOSITORY = "miklospocsaji/vocab";
const OWNER = "miklospocsaji";
const AWAITING = "awaiting-acceptance";

let db: TestDatabase;
let nextCommentId = 9_100_000_001;
let nextIssue = 1;

beforeAll(async () => {
  db = await createTestDatabase("release");
  await migrate(db.pool);
  return () => db.close();
});

afterEach(async () => {
  await db.pool.query("TRUNCATE work_items, attempts, messages, events, approvals, tasks, comments CASCADE");
});

async function workItem(state = AWAITING): Promise<WorkItemRow> {
  const issueNumber = nextIssue++;
  return createWorkItem(db.pool, { repository: REPOSITORY, issueNumber, changeId: `add-thing-${String(issueNumber)}`, branch: `add-thing-${String(issueNumber)}`, state });
}

function comment(item: WorkItemRow, overrides: Partial<NewComment> = {}): NewComment {
  return {
    workItemId: item.id,
    repository: REPOSITORY,
    issueNumber: item.issueNumber,
    githubCommentId: nextCommentId++,
    author: OWNER,
    verb: "revise",
    body: "/revise the upload button should say Import",
    outcome: "applied",
    stateMet: AWAITING,
    ...overrides,
  };
}

describe("migration 0011", () => {
  it("reads approvals closed before the migration as before", async () => {
    const old = await createTestDatabase("release_backfill");
    const before = await mkdtemp(join(tmpdir(), "ledger-migrations-"));
    try {
      const all = resolve(import.meta.dirname, "../migrations");
      for (const file of (await readdir(all)).filter((name) => name < "0011")) await cp(join(all, file), join(before, file));
      await migrate(old.pool, before);
      const { rows } = await old.pool.query<{ id: string }>(
        "INSERT INTO work_items (repository, issue_number, change_id, branch, state) VALUES ($1, 11, 'add-a', 'add-a', 'pr-open'), ($1, 12, 'add-b', 'add-b', 'awaiting-design-approval') RETURNING id",
        [REPOSITORY],
      );
      const [first, second] = rows.map((row) => row.id);
      await old.pool.query("INSERT INTO approvals (work_item_id, kind, state, task_token, resolved_at, resolved_by, outcome) VALUES ($1, 'proposal', 'closed', 't1', now(), $2, 'revise')", [first, OWNER]);
      await old.pool.query("INSERT INTO approvals (work_item_id, kind, state, task_token, resolved_at, resolved_by, outcome) VALUES ($1, 'proposal', 'closed', 't2', now(), $2, 'approved')", [first, OWNER]);
      await old.pool.query("INSERT INTO approvals (work_item_id, kind, state, task_token, resolved_at, resolved_by, outcome) VALUES ($1, 'design', 'closed', 't3', now(), $2, 'aborted')", [second, OWNER]);
      await old.pool.query("INSERT INTO approvals (work_item_id, kind, state, task_token) VALUES ($1, 'design', 'open', 't4')", [second]);

      expect(await migrate(old.pool)).toEqual(["0011_release"]);

      const approvals = await old.pool.query<{ kind: string; state: string; task_token: string; outcome: string | null }>("SELECT kind, state, task_token, outcome FROM approvals ORDER BY task_token");
      expect(approvals.rows).toEqual([
        { kind: "proposal", state: "closed", task_token: "t1", outcome: "revise" },
        { kind: "proposal", state: "closed", task_token: "t2", outcome: "approved" },
        { kind: "design", state: "closed", task_token: "t3", outcome: "aborted" },
        { kind: "design", state: "open", task_token: "t4", outcome: null },
      ]);
    } finally {
      await rm(before, { recursive: true, force: true });
      await old.close();
    }
  });

  it.each<ApprovalOutcome>(["approved", "revise", "aborted", "rejected", "merged-by-hand"])("opens an acceptance approval and closes it %s", async (outcome) => {
    const item = await workItem();
    const opened = await openApproval(db.pool, { workItemId: item.id, taskToken: "t-acceptance", kind: "acceptance" });
    expect(opened).toMatchObject({ kind: "acceptance", state: "open", outcome: null });
    expect((await findOpenApproval(db.pool, item.id))?.id).toBe(opened.id);

    const closed = await closeApproval(db.pool, item.id, OWNER, outcome);

    expect(closed).toMatchObject({ id: opened.id, kind: "acceptance", state: "closed", outcome, resolvedBy: OWNER, taskToken: "t-acceptance" });
    expect(await findOpenApproval(db.pool, item.id)).toBeUndefined();
  });

  it("finds the latest approval of a kind, open or closed", async () => {
    const item = await workItem();
    expect(await latestApproval(db.pool, item.id, "acceptance")).toBeUndefined();
    await openApproval(db.pool, { workItemId: item.id, taskToken: "t1", kind: "acceptance" });
    await closeApproval(db.pool, item.id, OWNER, "revise");
    const second = await openApproval(db.pool, { workItemId: item.id, taskToken: "t2", kind: "acceptance" });
    expect(await latestApproval(db.pool, item.id, "acceptance")).toEqual(second);
    await closeApproval(db.pool, item.id, OWNER, "aborted");
    await openApproval(db.pool, { workItemId: item.id, taskToken: "t3", kind: "design" });
    expect(await latestApproval(db.pool, item.id, "acceptance")).toMatchObject({ id: second.id, state: "closed" });
  });

  it.each<ApprovalOutcome>(["rejected", "merged-by-hand"])("refuses the outcome %s for a proposal or design approval, which no pull request closes", async (outcome) => {
    const item = await workItem("awaiting-design-approval");
    await openApproval(db.pool, { workItemId: item.id, taskToken: "t", kind: "design" });
    await expect(closeApproval(db.pool, item.id, OWNER, outcome)).rejects.toThrow(/approvals_outcome_kind/);
    expect((await findOpenApproval(db.pool, item.id))?.state).toBe("open");
  });

  it("refuses an unknown kind and an unknown outcome", async () => {
    const item = await workItem();
    await expect(openApproval(db.pool, { workItemId: item.id, taskToken: "t", kind: "release" as never })).rejects.toThrow(/approvals_kind_check/);
    await openApproval(db.pool, { workItemId: item.id, taskToken: "t", kind: "acceptance" });
    await expect(closeApproval(db.pool, item.id, OWNER, "merged" as never)).rejects.toThrow(/approvals_outcome_check/);
  });
});

describe("the acceptance stage's revisions and questions", () => {
  it("counts the commands applied at acceptance, apart from the other stages and other outcomes", async () => {
    const item = await workItem();
    const first = await recordComment(db.pool, comment(item, { body: "/revise one" }));
    await recordComment(db.pool, comment(item, { body: "/revise busy", outcome: "busy", stateMet: "releasing" }));
    await recordComment(db.pool, comment(item, { body: "/revise refused", outcome: "refused" }));
    await recordComment(db.pool, comment(item, { body: "/revise proposal", stateMet: "awaiting-proposal-approval" }));
    const question = await recordComment(db.pool, comment(item, { verb: "question", body: "/question what of an empty file?" }));
    const second = await recordComment(db.pool, comment(item, { body: "/revise two" }));

    const applied = await stageComments(db.pool, item.id, "acceptance");

    expect(applied.map((row) => row.id)).toEqual([first?.id, question?.id, second?.id]);
    expect(applied.filter((row) => row.verb === "revise")).toHaveLength(2);
    expect((await stageComments(db.pool, item.id, "proposal")).map((row) => row.body)).toEqual(["/revise proposal"]);
  });

  it("joins each acceptance question with the reviewer's question attempt, and finds it open", async () => {
    const item = await workItem();
    const answered = await recordComment(db.pool, comment(item, { verb: "question", body: "/question one" }));
    const pending = await recordComment(db.pool, comment(item, { verb: "question", body: "/question two" }));
    const done = await openAttempt(db.pool, { workItemId: item.id, state: "acceptance-question", role: "reviewer", commentIds: [answered?.id ?? ""] });
    await closeAttempt(db.pool, done.id, { outcome: "succeeded", result: { answer: "It is refused." } });
    expect(await openQuestionAttempt(db.pool, item.id)).toBeUndefined();
    const running = await openAttempt(db.pool, { workItemId: item.id, state: "acceptance-question", role: "reviewer", commentIds: [pending?.id ?? ""] });

    const questions = await stageQuestions(db.pool, item.id, "acceptance");

    expect(questions.map((q) => [q.comment.id, q.attempt?.id])).toEqual([
      [answered?.id, done.id],
      [pending?.id, running.id],
    ]);
    expect((await openQuestionAttempt(db.pool, item.id))?.id).toBe(running.id);
  });
});
