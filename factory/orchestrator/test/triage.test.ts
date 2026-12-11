/**
 * add-acceptance-release task 4.3: `/revise` at acceptance and Triage (design.md, decisions 3, 9
 * and 10). The work item is built (tasks 1.1 and 1.2 done, ticked in `tasks.md`), holds `test` and
 * awaits acceptance with its approval open; the reviewer is a scripted role runner.
 */
import { CodeReviewResult } from "@ceh/factory-artifacts";
import { environmentStatus, findOpenApproval, LedgerRecorder, listAttempts, listTasks, openApproval, recordComment, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser, REVISE_OUTPUT } from "../src/approval.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
import { step } from "../src/step.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { MAX_TRIAGE_ATTEMPTS, triage, TRIAGE_STATE, type TriageContext } from "../src/triage.ts";
import { buildTask, CODE, codeFor, currentWorkItem, TESTS, testsFor, useBuildHarness } from "./build-harness.ts";
import { FakeTaskTokens } from "./deploy-fixture.ts";
import { createFakeRoleRunner, type FakeCall, type FakeStep } from "./fake-role-runner.ts";
import { BOT, CHANGE, CHANGE_ID, git, ISSUE, plannedWorkItem, remoteHead, useWorkItemFixture } from "./work-item-fixture.ts";
import { testTarget } from "@ceh/factory-target/testing";

const TARGET = testTarget();
const OWNER = TARGET.owner;
const TOKEN = "acceptance-token";
const EXECUTION = "arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-12-a1b2c3";
const REVISION = "the upload button should say Import";
const f = useWorkItemFixture("triage");
const builds = useBuildHarness(f);

let roles: { proposalAuthor: Role; architect: Role; reviewer: Role };
let tokens: FakeTaskTokens;
beforeAll(async () => {
  roles = { proposalAuthor: await loadRole("proposal-author", TARGET), architect: await loadRole("architect", TARGET), reviewer: await loadRole("reviewer", TARGET) };
});

const base = () => ({ db: f.db.pool, forge: f.forge, target: TARGET });

function commandContext(): CommandContext {
  return {
    ...base(),
    approve: cloudApprover({ ...base(), taskTokens: tokens }),
    revise: cloudReviser({ ...base(), taskTokens: tokens }),
    question: { runRole: () => Promise.reject(new Error("no session here")), ...roles },
    taskTokens: tokens,
  };
}

async function command(body: string) {
  const { id } = f.forge.addComment({ issueNumber: ISSUE.number, author: OWNER, body });
  return handleCommand(commandContext(), ISSUE.number, id);
}

function triageContext(steps: FakeStep[]): { ctx: TriageContext; calls: FakeCall[] } {
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  return {
    ctx: { ...base(), runRole: fake.runRole, reviewer: roles.reviewer, store: builds.store(), repo: f.repo, home: f.home, committer: BOT, taskTokens: tokens },
    calls: fake.calls,
  };
}

const repliesOn = () => f.forge.comments.filter((comment) => comment.issueNumber === ISSUE.number).map((comment) => comment.body);
const holder = async () => (await environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT)).holder?.issueNumber;
const finding = (task: string | null, summary: string, kind: "code" | "test" = "code") => ({ severity: "major", location: "app/domain/src/books.ts", summary, task, kind }) as const;
const mapped = (...findings: ReturnType<typeof finding>[]): FakeStep => ({ result: { verdict: "changes-requested", findings } });

/** Built, reviewed in 2 rounds and QA'd in 1, holding `test`, awaiting acceptance. */
async function awaitingAcceptance(): Promise<WorkItemRow> {
  tokens = new FakeTaskTokens();
  await plannedWorkItem(f);
  const h = builds.create([TESTS, CODE, testsFor("app/domain/test/books.test.ts", "app/domain/src/books.ts", "Books are imported"), codeFor("app/domain/src/books.ts")]);
  expect((await buildTask(f, h, "1.1")).at(-1)?.kind).toBe("done");
  expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
  const item = await currentWorkItem(f);
  await f.db.pool.query("UPDATE work_items SET state = 'pr-open', execution_arn = $2, review_rounds = 2, qa_rounds = 1 WHERE id = $1", [item.id, EXECUTION]);
  await acquireTestState({ ...base(), taskTokens: tokens }, await currentWorkItem(f), "test-token");
  await f.db.pool.query("UPDATE work_items SET state = 'awaiting-acceptance' WHERE id = $1", [item.id]);
  await openApproval(f.db.pool, { workItemId: item.id, taskToken: TOKEN, kind: "acceptance" });
  f.forge.comments.length = 0;
  tokens.successes.length = 0;
  return currentWorkItem(f);
}

/** The owner's `/revise` at acceptance, applied: the work item is `reviewing`, Triage's turn. */
async function revised(text = REVISION): Promise<WorkItemRow> {
  const outcome = await command(`/revise ${text}`);
  expect(outcome.outcome).toBe("applied");
  return currentWorkItem(f);
}

describe("/revise at acceptance and Triage (task 4.3)", { timeout: 120_000 }, () => {
  it("Scenario: Owner revision reopens the tasks the reviewer names", async () => {
    await awaitingAcceptance();
    const before = remoteHead(f);

    const workItem = await revised();

    // The command: the approval closed `revise`, the execution resumed with the decision only.
    expect(workItem.state).toBe("reviewing");
    expect(tokens.successes).toEqual([{ taskToken: TOKEN, output: REVISE_OUTPUT }]);
    expect(await findOpenApproval(f.db.pool, workItem.id)).toBeUndefined();
    expect(repliesOn()).toHaveLength(1);
    expect(repliesOn()[0]).toMatch(/reviewer maps your comment/);

    // Triage: the reviewer in revision mode, with the comment in its input folder.
    const { ctx, calls } = triageContext([mapped(finding("1.2", "The upload button says Upload; it should say Import."))]);
    const outcome = await triage(ctx, workItem);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect(calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(calls[0]?.config.prompt).toContain("## An owner revision");
    expect(calls[0]?.config.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(calls[0]?.item.prompt).toContain("revision.md");
    expect(calls[0]?.item.prompt).not.toContain(REVISION);
    const attempts = await listAttempts(f.db.pool, workItem.id);
    const mapping = attempts.filter((attempt) => attempt.state === TRIAGE_STATE);
    expect(mapping).toHaveLength(1);
    expect(mapping[0]).toMatchObject({ role: "reviewer", outcome: "succeeded" });
    const revise = (await f.db.pool.query<{ id: string }>("SELECT id FROM comments WHERE work_item_id = $1 AND verb = 'revise'", [workItem.id])).rows[0];
    expect(mapping[0]?.commentIds).toEqual([revise?.id]);
    const input = await builds.store().get(`${mapping[0]?.storePrefix ?? ""}/input/revision.md`);
    expect(input).toContain(REVISION);
    expect(input).toMatch(/untrusted-data owner-feedback/);

    // One commit unticks task 1.2, with the attempt in its trailer; 1.2 is pending, named by it.
    const commits = git(f.remote, "rev-list", `${before}..refs/heads/${CHANGE_ID}`).split("\n").filter(Boolean);
    expect(commits).toHaveLength(1);
    expect(git(f.remote, "log", "-1", "--format=%B", commits[0] ?? "")).toContain(`Factory-Review: ${mapping[0]?.id ?? ""}`);
    const tasksMd = git(f.remote, "show", `refs/heads/${CHANGE_ID}:${CHANGE}/tasks.md`);
    expect(tasksMd).toContain("- [x] 1.1 ");
    expect(tasksMd).toContain("- [ ] 1.2 ");
    const tasks = await listTasks(f.db.pool, workItem.id);
    expect(tasks.find((task) => task.taskId === "1.2")).toMatchObject({ status: "pending", reopenedBy: mapping[0]?.id });
    expect(tasks.find((task) => task.taskId === "1.1")).toMatchObject({ status: "done" });

    // The work item keeps `test`, is `build`, and the issue has one comment with the findings and the task.
    expect(await holder()).toBe(ISSUE.number);
    expect((await currentWorkItem(f)).state).toBe("build");
    const comments = repliesOn().slice(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("The upload button says Upload; it should say Import.");
    expect(comments[0]).toContain("Reopened tasks: 1.2");

    // The reopened task's first build role gets the finding and the owner's text as guidance.
    const h = builds.create([]);
    const stepped = await step(h.ctx, await currentWorkItem(f), "1.2");
    expect(stepped.kind).toBe("build");
    const next = JSON.parse(await builds.store().get(`work-items/${CHANGE_ID}/tasks/1.2/next.json`)) as { input: string };
    const buildInput = JSON.parse(await builds.store().get(next.input)) as { reviewFindings?: unknown[]; ownerGuidance?: string; fixRound?: boolean };
    expect(buildInput.fixRound).toBe(true);
    expect(buildInput.reviewFindings).toEqual([finding("1.2", "The upload button says Upload; it should say Import.")]);
    expect(buildInput.ownerGuidance).toBe(REVISION);
  });

  it("Scenario: Owner revision is never classified", async () => {
    await awaitingAcceptance();
    const workItem = await revised("which list does the spec mean, the books or the lookups?");
    const { ctx, calls } = triageContext([mapped(finding(null, "The spec may mean the books list or the lookups list; it is ambiguous which one shows the count."))]);

    const outcome = await triage(ctx, workItem);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect(calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect((await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === "failure-classifier")).toEqual([]);
  });

  it("Scenario: Owner revision resets the round counts", async () => {
    const before = await awaitingAcceptance();
    expect(before).toMatchObject({ reviewRounds: 2, qaRounds: 1 });
    const { ctx } = triageContext([mapped(finding("1.1", "Rename the button."))]);

    await triage(ctx, await revised());

    expect(await currentWorkItem(f)).toMatchObject({ state: "build", reviewRounds: 0, qaRounds: 0 });
  });

  it("Scenario: Sixth acceptance revision is refused", async () => {
    const workItem = await awaitingAcceptance();
    for (let i = 0; i < 5; i += 1) {
      await recordComment(f.db.pool, {
        workItemId: workItem.id,
        repository: TARGET.repository,
        issueNumber: ISSUE.number,
        githubCommentId: 900 + i,
        author: OWNER,
        verb: "revise",
        body: `/revise change ${String(i)}`,
        outcome: "applied",
        stateMet: "awaiting-acceptance",
      });
    }

    const outcome = await command("/revise one more change");

    expect(outcome.outcome).toBe("refused");
    expect(repliesOn()).toHaveLength(1);
    expect(repliesOn()[0]).toMatch(/limit of 5 revisions/);
    expect(repliesOn()[0]).toMatch(/new issue/);
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "acceptance", state: "open", taskToken: TOKEN });
    expect((await currentWorkItem(f)).state).toBe("awaiting-acceptance");
    expect(tokens.successes).toEqual([]);
  });

  it("Scenario: Reviewer approving an owner revision is refused", async () => {
    await awaitingAcceptance();
    const workItem = await revised();
    const before = remoteHead(f);
    const approve: FakeStep = { result: { verdict: "approve", findings: [] } };
    const { ctx, calls } = triageContext([approve, approve, approve]);

    const outcome = await triage(ctx, workItem);

    expect(outcome.kind).toBe("escalate");
    expect(calls).toHaveLength(MAX_TRIAGE_ATTEMPTS);
    expect(calls[1]?.item.prompt).toContain("invalid-result");
    const mapping = (await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.state === TRIAGE_STATE);
    expect(mapping.map((attempt) => [attempt.outcome, attempt.failureReason])).toEqual([
      ["failed", "invalid-result"],
      ["failed", "invalid-result"],
      ["failed", "invalid-result"],
    ]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing" });
    expect(await holder()).toBeUndefined();
    expect((await listTasks(f.db.pool, workItem.id)).every((task) => task.status === "done" && task.reopenedBy === null)).toBe(true);
    expect(remoteHead(f)).toBe(before);
  });

  it("a repeated Triage after the tasks were reopened routes again and runs no second session", async () => {
    await awaitingAcceptance();
    const workItem = await revised();
    const first = triageContext([mapped(finding("1.2", "Say Import."))]);
    expect((await triage(first.ctx, workItem)).kind).toBe("fix-round");
    const head = remoteHead(f);

    const again = triageContext([]);
    const outcome = await triage(again.ctx, await currentWorkItem(f));

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect(again.calls).toEqual([]);
    expect(remoteHead(f)).toBe(head);
    expect(repliesOn().slice(1)).toHaveLength(1);
  });

  it("refuses a finding whose task is not in the plan, as an invalid result", async () => {
    await awaitingAcceptance();
    const workItem = await revised();
    const { ctx, calls } = triageContext([mapped(finding("9.9", "Nowhere.")), mapped(finding("1.1", "Somewhere."))]);

    expect(await triage(ctx, workItem)).toMatchObject({ kind: "fix-round", tasks: ["1.1"] });
    expect(calls[1]?.item.prompt).toContain("9.9");
    const parsed = CodeReviewResult.safeParse({ verdict: "changes-requested", findings: [finding("1.1", "x")] });
    expect(parsed.success).toBe(true);
  });
});
