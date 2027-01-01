/**
 * add-acceptance-release task 4.3 and fix-revise-updates-spec tasks 2.1 and 2.2: `/revise` at
 * acceptance and Triage, which revises the specs and then maps the comment. The work item is built (tasks 1.1 and 1.2 done, ticked in `tasks.md`), holds `test` and
 * awaits acceptance with its approval open; the proposal author and the reviewer are one scripted role runner.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CodeReviewResult } from "@ceh/factory-artifacts";
import { closeAttempt, environmentStatus, findOpenApproval, LedgerRecorder, listAttempts, listTasks, openApproval, openAttempt, recordComment, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole, specRevisionLimits, type Role } from "@ceh/factory-roles";
import { beforeAll, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser, REVISE_OUTPUT } from "../src/approval.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
import { worktreePath } from "../src/git.ts";
import { triageProgress } from "../src/resume.ts";
import { review, reviewReopener } from "../src/review.ts";
import { scenarioProblems } from "../src/revise-specs.ts";
import { step } from "../src/step.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { MAX_TRIAGE_ATTEMPTS, triage, TRIAGE_STATE, type TriageContext } from "../src/triage.ts";
import { buildTask, classified, CODE, codeFor, currentWorkItem, TESTS, testsFor, useBuildHarness } from "./build-harness.ts";
import { FakeTaskTokens } from "./deploy-fixture.ts";
import { createFakeRoleRunner, type FakeCall, type FakeStep } from "./fake-role-runner.ts";
import { ownerPush } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, changedFiles, git, identityOf, ISSUE, plannedWorkItem, remoteHead, SPEC, subjectsSince, useWorkItemFixture } from "./work-item-fixture.ts";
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
    ctx: { ...base(), runRole: fake.runRole, proposalAuthor: roles.proposalAuthor, reviewer: roles.reviewer, store: builds.store(), repo: f.repo, home: f.home, committer: BOT, taskTokens: tokens },
    calls: fake.calls,
  };
}

const repliesOn = () => f.forge.comments.filter((comment) => comment.issueNumber === ISSUE.number).map((comment) => comment.body);
const holder = async () => (await environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT)).holder?.issueNumber;
const finding = (task: string | null, summary: string, kind: "code" | "test" = "code") => ({ severity: "major", location: "app/domain/src/books.ts", summary, task, kind }) as const;
const mapped = (...findings: ReturnType<typeof finding>[]): FakeStep => ({ result: { verdict: "changes-requested", findings } });

const SPEC_MD = `${CHANGE}/specs/vocab-import/spec.md`;
const TASKS_MD = `${CHANGE}/tasks.md`;
const DOCUMENT = "docs/design-system.md";
/** The proposal author's result, with what it says changed. */
const specResult = (changed: boolean, more: object = {}) => ({ changed, whatChanged: changed ? "The swipe is 120px now." : "", notInSpecs: [], staleDocuments: [], ...more });
/** A revision session that finds nothing to change. */
const nothingToRevise: FakeStep = { result: specResult(false) };
/** A revision session that replaces a text in files of the worktree: `[file, from, to]`. */
const revises = (edits: readonly (readonly [string, string, string])[], result: unknown = specResult(true)): FakeStep => ({
  result,
  during: () => {
    for (const [file, from, to] of edits) {
      const path = join(worktreePath(CHANGE_ID, f.home), file);
      const text = readFileSync(path, "utf8");
      if (!text.includes(from)) throw new Error(`${file} has no ${from}`);
      writeFileSync(path, text.replaceAll(from, to));
    }
    return Promise.resolve();
  },
});
const SECOND_SCENARIO = "#### Scenario: Lookups are imported\n- **WHEN** the owner swipes 120px\n- **THEN** it counts\n";
const TO_120 = revises([[SPEC_MD, "80px", "120px"]]);
/** A branch whose spec, notes in tasks.md and design system say 80px, with the plan's lines under each task. */
function sayEightyPixels(): void {
  ownerPush(f, SPEC_MD, SPEC.replace("uploads a vocab.db", "swipes 80px"));
  ownerPush(
    f,
    TASKS_MD,
    [
      "# Tasks",
      "",
      "## 1. Import",
      "",
      "- [x] 1.1 Parse the lookups",
      "  - Scenarios: Lookups are imported",
      "  - Files: app/domain/src/lookups.ts",
      "  - Notes: 80px",
      "- [x] 1.2 Parse the books",
      "  - Depends on: 1.1",
      "  - Files: app/domain/src/books.ts",
      "",
    ].join("\n"),
  );
  ownerPush(f, DOCUMENT, "# Design system\n\nA card goes from 80px sideways.\n");
}
const onBranch = (file: string) => git(f.remote, "show", `refs/heads/${CHANGE_ID}:${file}`);
const triageAttempts = async (item: WorkItemRow) => (await listAttempts(f.db.pool, item.id)).filter((attempt) => attempt.state === TRIAGE_STATE);
const revisionCommits = (since: string) => subjectsSince(f, since).filter((subject) => subject === `docs(${CHANGE_ID}): revise the specs for the owner's revision`);

/** An applied `/resume`, as the ledger records one; `met` is the state it found. */
async function resumed(item: WorkItemRow, text: string, met = "escalated"): Promise<string> {
  const comment = await recordComment(f.db.pool, {
    workItemId: item.id,
    repository: TARGET.repository,
    issueNumber: ISSUE.number,
    githubCommentId: 7000 + (resumeIds += 1),
    author: OWNER,
    verb: "resume",
    body: `/resume ${text}`.trim(),
    outcome: "applied",
    stateMet: met,
  });
  await f.db.pool.query("UPDATE work_items SET state = 'reviewing', stopped_in = NULL WHERE id = $1", [item.id]);
  return comment?.id ?? "";
}
let resumeIds = 0;

/** A review of round 1 that sent task 1.2 back, as the old factory's Review did after a mapping. */
async function sentBackByReview(item: WorkItemRow, summary: string): Promise<AttemptRow> {
  const opened = await openAttempt(f.db.pool, { workItemId: item.id, state: "review", role: "reviewer" });
  const closed = await closeAttempt(f.db.pool, opened.id, { outcome: "succeeded", result: { verdict: "changes-requested", findings: [finding("1.2", summary)] } });
  await reviewReopener({ repo: f.repo, home: f.home, committer: BOT })(base(), item, closed);
  await f.db.pool.query("UPDATE attempts SET classification = '{\"kind\":\"bug\",\"evidence\":\"x\"}' WHERE id = $1", [closed.id]);
  return closed;
}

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
    expect(repliesOn()[0]).toMatch(/proposal author first changes what your comment contradicts in the specs.*Then the reviewer maps your comment/);

    // Triage: the reviewer in revision mode, with the comment in its input folder.
    const { ctx, calls } = triageContext([nothingToRevise, mapped(finding("1.2", "The upload button says Upload; it should say Import."))]);
    const outcome = await triage(ctx, workItem);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect(calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);
    expect(calls[1]?.config.prompt).toContain("## An owner revision");
    expect(calls[1]?.config.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(calls[1]?.item.prompt).toContain("revision.md");
    expect(calls[1]?.item.prompt).not.toContain(REVISION);
    const attempts = await listAttempts(f.db.pool, workItem.id);
    const mapping = attempts.filter((attempt) => attempt.state === TRIAGE_STATE && attempt.role === "reviewer");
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
    const { ctx, calls } = triageContext([nothingToRevise, mapped(finding(null, "The spec may mean the books list or the lookups list; it is ambiguous which one shows the count."))]);

    const outcome = await triage(ctx, workItem);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect(calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);
    expect((await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === "failure-classifier")).toEqual([]);
  });

  it("Scenario: Owner revision resets the round counts", async () => {
    const before = await awaitingAcceptance();
    expect(before).toMatchObject({ reviewRounds: 2, qaRounds: 1 });
    const { ctx } = triageContext([nothingToRevise, mapped(finding("1.1", "Rename the button."))]);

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
    const { ctx, calls } = triageContext([nothingToRevise, approve, approve, approve]);

    const outcome = await triage(ctx, workItem);

    expect(outcome.kind).toBe("escalate");
    expect(calls).toHaveLength(1 + MAX_TRIAGE_ATTEMPTS);
    expect(calls[2]?.item.prompt).toContain("invalid-result");
    expect(repliesOn().at(-1)).toMatch(/`\/resume` to map the revision again/);
    expect(repliesOn().at(-1)).not.toMatch(/What changed|stays on the branch/);
    const mapping = (await triageAttempts(workItem)).filter((attempt) => attempt.role === "reviewer");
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
    const first = triageContext([nothingToRevise, mapped(finding("1.2", "Say Import."))]);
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
    const { ctx, calls } = triageContext([nothingToRevise, mapped(finding("9.9", "Nowhere.")), mapped(finding("1.1", "Somewhere."))]);

    expect(await triage(ctx, workItem)).toMatchObject({ kind: "fix-round", tasks: ["1.1"] });
    expect(calls[2]?.item.prompt).toContain("9.9");
    const parsed = CodeReviewResult.safeParse({ verdict: "changes-requested", findings: [finding("1.1", "x")] });
    expect(parsed.success).toBe(true);
  });
});

describe("Triage revises the specs first (fix-revise-updates-spec task 2.1)", { timeout: 120_000 }, () => {
  it("Scenario: Owner's new limit reaches the spec", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("I want to swipe 120px");
    const before = remoteHead(f);
    const edits = revises([
      [SPEC_MD, "80px", "120px"],
      [TASKS_MD, "80px", "120px"],
      [DOCUMENT, "80px", "120px"],
    ]);
    let specAtMapping = "";
    const mapping: FakeStep = {
      ...mapped(finding("1.1", "Swipe 120px.")),
      during: () => {
        specAtMapping = readFileSync(join(worktreePath(CHANGE_ID, f.home), SPEC_MD), "utf8");
        return Promise.resolve();
      },
    };
    const { ctx, calls } = triageContext([edits, mapping]);

    expect(await triage(ctx, workItem)).toMatchObject({ kind: "fix-round", tasks: ["1.1"] });

    // The proposal author in its mode for a revision, with the owner's words and the files it may write.
    expect(calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);
    expect(calls[0]?.config).toMatchObject({ resultSchema: "spec-revision-result", tools: ["Read", "Grep", "Glob", "Edit", "Write"] });
    for (const text of ["I want to swipe 120px", before, "A card goes from 80px sideways.", ISSUE.title, TASKS_MD]) expect(calls[0]?.item.prompt).toContain(text);

    // One bot commit holds the three files, then the one that reopens the task.
    expect(subjectsSince(f, before)).toEqual([`docs(${CHANGE_ID}): revise the specs for the owner's revision`, `chore(${CHANGE_ID}): reopen tasks 1.1 for the owner's revision`]);
    const commit = git(f.remote, "rev-parse", `refs/heads/${CHANGE_ID}^`);
    expect(changedFiles(f, commit)).toEqual([DOCUMENT, SPEC_MD, TASKS_MD].sort());
    expect(identityOf(f, commit)).toBe(`${BOT.name}|${BOT.email}|${BOT.name}|${BOT.email}`);
    const [revision, map] = await triageAttempts(workItem);
    expect(git(f.remote, "log", "-1", "--format=%B", commit).split("\n")).toContain(`Factory-Revision: ${revision?.id ?? ""}`);
    expect(onBranch(SPEC_MD)).toContain("120px");
    expect(onBranch(SPEC_MD)).not.toContain("80px");

    // The mapping ran on it.
    expect(specAtMapping).toContain("swipes 120px");
    expect(calls[1]?.item.prompt).toContain(commit);

    // Both attempts are Triage's and name the comment.
    const revise = (await f.db.pool.query<{ id: string }>("SELECT id FROM comments WHERE verb = 'revise'")).rows[0]?.id;
    expect(revision).toMatchObject({ state: "reviewing", role: "proposal-author", outcome: "succeeded", result: specResult(true), commentIds: [revise] });
    expect(map).toMatchObject({ state: "reviewing", role: "reviewer", outcome: "succeeded", commentIds: [revise] });
    expect(await triageProgress(f.db.pool, workItem.id)).toMatchObject({ revise: { id: revise }, revision: { id: revision?.id }, mapping: { id: map?.id }, resumes: [] });
  });

  it("Scenario: Revision within the specs changes no document", async () => {
    await awaitingAcceptance();
    const workItem = await revised("the card flickers when I let go");
    const before = remoteHead(f);
    const { ctx, calls } = triageContext([nothingToRevise, mapped(finding("1.1", "No flicker."))]);

    expect((await triage(ctx, workItem)).kind).toBe("fix-round");

    expect(calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);
    expect(calls[1]?.item.prompt).toContain(before);
    expect(revisionCommits(before)).toEqual([]);
    expect(repliesOn().at(-1)).toMatch(/so they did not change/);
  });

  it("Scenario: Triage that died after its commit goes on", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const before = remoteHead(f);
    // The mapping's session dies with the task.
    await expect(triage(triageContext([TO_120]).ctx, workItem)).rejects.toThrow(/no scripted step/);
    rmSync(f.home, { recursive: true, force: true });
    git(f.repo, "worktree", "prune");

    const again = triageContext([mapped(finding("1.1", "120px."))]);
    expect((await triage(again.ctx, await currentWorkItem(f))).kind).toBe("fix-round");

    expect(again.calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(revisionCommits(before)).toHaveLength(1);
    expect(repliesOn().at(-1)).toContain("The swipe is 120px now.");
  });

  it("revises again when Triage died before the commit was pushed", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const before = remoteHead(f);
    const first = triageContext([TO_120]);
    const pushBranch = f.forge.pushBranch.bind(f.forge);
    f.forge.pushBranch = () => Promise.reject(new Error("the task died"));
    await expect(triage(first.ctx, workItem)).rejects.toThrow("the task died");
    f.forge.pushBranch = pushBranch;
    expect((await triageAttempts(workItem)).map((attempt) => attempt.outcome)).toEqual(["succeeded"]);

    const again = triageContext([TO_120, mapped(finding("1.1", "120px."))]);
    expect((await triage(again.ctx, await currentWorkItem(f))).kind).toBe("fix-round");

    expect(again.calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);
    expect(revisionCommits(before)).toHaveLength(1);
    // Only the revision that is on the branch is told.
    expect(repliesOn().at(-1)?.match(/The swipe is 120px now\./g)).toHaveLength(1);
  });

  it("Scenario: Renamed scenario is refused", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const before = remoteHead(f);
    const renames = revises([[SPEC_MD, "Scenario: Books are imported", "Scenario: Books come along"]]);
    const { ctx, calls } = triageContext([renames, TO_120, mapped(finding("1.1", "120px."))]);

    expect((await triage(ctx, workItem)).kind).toBe("fix-round");

    expect((await triageAttempts(workItem))[0]).toMatchObject({ outcome: "failed", failureReason: "invalid-change" });
    expect(calls[1]?.evidence?.evidence).toContain('"Books are imported" is gone');
    expect(calls[1]?.evidence?.evidence).toContain('"Books come along" is new');
    expect(calls[1]?.item.prompt).toContain("Books come along");
    // Nothing of the failed attempt is left, neither for the next one nor in the commit.
    expect(calls[1]?.item.prompt?.slice(0, calls[1].item.prompt.indexOf("## Retry evidence"))).not.toContain("Books come along");
    expect(revisionCommits(before)).toHaveLength(1);
    expect(onBranch(SPEC_MD)).toContain("Scenario: Books are imported");
  });

  it("Scenario: Ticked task cannot be changed", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const before = remoteHead(f);
    const { ctx, calls } = triageContext([
      revises([[TASKS_MD, "- [x] 1.2", "- [ ] 1.2"]]),
      revises([[TASKS_MD, "app/domain/src/lookups.ts", "app/domain/src/other.ts"]]),
      TO_120,
      mapped(finding("1.1", "120px.")),
    ]);

    expect((await triage(ctx, workItem)).kind).toBe("fix-round");

    expect((await triageAttempts(workItem)).map((attempt) => attempt.failureReason)).toEqual(["invalid-change", "invalid-change", null, null]);
    expect(calls[1]?.evidence?.evidence).toContain("Task 1.2");
    expect(calls[2]?.evidence?.evidence).toContain("Task 1.1");
    expect(changedFiles(f, git(f.remote, "rev-parse", `refs/heads/${CHANGE_ID}^`))).toEqual([SPEC_MD]);
    expect(revisionCommits(before)).toHaveLength(1);
  });

  it.each<[string, () => FakeStep, string, RegExp]>([
    ["a path outside its own", () => ({ ...revises([[SPEC_MD, "80px", "120px"]]), files: { "../../../app/domain/src/lookups.ts": "export {};\n" } }), "diff-check", /app\/domain\/src\/lookups\.ts/],
    ["a new capability", () => ({ result: specResult(true), files: { "specs/cards/spec.md": SPEC } }), "invalid-change", /new: openspec\/.*specs\/cards\/spec\.md/],
    ["a deleted document", () => ({ result: specResult(true), during: () => rm(join(worktreePath(CHANGE_ID, f.home), DOCUMENT)) }), "invalid-change", /gone: docs\/design-system\.md/],
    ["an emptied document", () => ({ result: specResult(true), during: () => writeFile(join(worktreePath(CHANGE_ID, f.home), DOCUMENT), " \n") }), "invalid-change", /empty now: docs\/design-system\.md/],
    ["a second scenario under a title", () => revises([[SPEC_MD, "- **THEN** every book with a lookup is stored\n", `- **THEN** every book with a lookup is stored\n\n${SECOND_SCENARIO}`]]), "invalid-change", /"Lookups are imported" appears twice/],
    ["changes it does not tell", () => revises([[SPEC_MD, "80px", "120px"]], specResult(false)), "invalid-result", /changed: false/],
    ["changes it did not make", () => ({ result: specResult(true) }), "invalid-result", /changed: true/],
    ["a result without what changed", () => revises([[SPEC_MD, "80px", "120px"]], specResult(true, { whatChanged: " " })), "invalid-result", /whatChanged/],
    ["a requirement too long once archived", () => revises([[SPEC_MD, "book of every lookup.", `book of every lookup${", and the next".repeat(50)}.`]]), "invalid-change", /characters/],
  ])("refuses a revision with %s", async (_, attempt, reason, evidence) => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const before = remoteHead(f);
    const { ctx, calls } = triageContext([attempt(), TO_120, mapped(finding("1.1", "120px."))]);

    expect((await triage(ctx, workItem)).kind).toBe("fix-round");

    expect((await triageAttempts(workItem))[0]).toMatchObject({ outcome: "failed", failureReason: reason });
    expect(calls[1]?.evidence).toMatchObject({ reason });
    expect(calls[1]?.evidence?.evidence).toMatch(evidence);
    expect(revisionCommits(before)).toHaveLength(1);
    expect(changedFiles(f, git(f.remote, "rev-parse", `refs/heads/${CHANGE_ID}^`))).toEqual([SPEC_MD]);
  });

  it("Scenario: Third failed spec revision escalates", async () => {
    await awaitingAcceptance();
    const workItem = await revised("120px");
    const before = remoteHead(f);
    const invalid = revises([[SPEC_MD, "#### Scenario: Books are imported", "Books are imported"]]);
    const { ctx, calls } = triageContext([invalid, invalid, invalid]);

    expect((await triage(ctx, workItem)).kind).toBe("escalate");

    expect(calls.map((call) => call.role)).toEqual(["proposal-author", "proposal-author", "proposal-author"]);
    expect((await triageAttempts(workItem)).map((attempt) => attempt.failureReason)).toEqual(["invalid-change", "invalid-change", "invalid-change"]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing" });
    expect(await holder()).toBeUndefined();
    expect((await listTasks(f.db.pool, workItem.id)).every((task) => task.status === "done")).toBe(true);
    expect(remoteHead(f)).toBe(before);
    const comment = repliesOn().at(-1);
    expect(comment).toMatch(/3 attempts failed.*`invalid-change`/);
    expect(comment).toMatch(/`\/resume` to try the revision again/);
    expect(comment).toMatch(/the value you want/);

    // After the `/resume`, 3 new attempts, with its text beside the comment in both sessions.
    const resume = await resumed(workItem, "make it 130px");
    const again = triageContext([invalid, invalid, nothingToRevise, mapped(finding("1.1", "130px."))]);
    expect((await triage(again.ctx, await currentWorkItem(f))).kind).toBe("fix-round");
    expect(again.calls[0]?.item.prompt).toContain("make it 130px");
    const last = (await triageAttempts(workItem)).at(-1);
    expect(last?.commentIds).toHaveLength(2);
    expect(last?.commentIds).toContain(resume);
    for (const file of ["revision.md", "revisions.md"]) expect(await builds.store().get(`${last?.storePrefix ?? ""}/input/${file}`)).toContain("make it 130px");
  });

  it("escalates at once when the session stops on a limit, and names it", async () => {
    await awaitingAcceptance();
    const workItem = await revised("120px");
    const { ctx, calls } = triageContext([{ fail: new AttemptFailed("max-turns", "error_max_turns") }]);

    expect((await triage(ctx, workItem)).kind).toBe("escalate");

    expect(calls).toHaveLength(1);
    const { maxTurns, maxBudgetUsd } = specRevisionLimits();
    expect(calls[0]?.config).toMatchObject({ maxTurns, maxBudgetUsd });
    expect(repliesOn().at(-1)).toContain(`\`maxTurns\` of ${String(maxTurns)}, set in \`factory/roles/overlays/revise-specs.yaml\``);
  });

  it("revises again for a `/resume` text the revision never got, until a mapping succeeded, and tells both changes", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("the swipe is too short");
    const limit: FakeStep = { fail: new AttemptFailed("max-turns", "error_max_turns") };
    expect((await triage(triageContext([TO_120, limit]).ctx, workItem)).kind).toBe("escalate");

    await resumed(workItem, "130px");
    const again = triageContext([revises([[SPEC_MD, "120px", "130px"]], specResult(true, { whatChanged: "Now 130px." })), limit]);
    expect((await triage(again.ctx, await currentWorkItem(f))).kind).toBe("escalate");
    expect(again.calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);

    // Without newer text the revision is not repeated, and the mapping still gets the earlier one.
    await resumed(workItem, "");
    const last = triageContext([mapped(finding("1.1", "130px."))]);
    expect((await triage(last.ctx, await currentWorkItem(f))).kind).toBe("fix-round");
    expect(last.calls.map((call) => call.role)).toEqual(["reviewer"]);
    const mapping = (await triageAttempts(workItem)).at(-1);
    expect(await builds.store().get(`${mapping?.storePrefix ?? ""}/input/revision.md`)).toContain("130px");
    expect(repliesOn().at(-1)).toMatch(/in 2 steps[^]*The swipe is 120px now\.[^]*Now 130px\./);

    // A later `/resume` text is not Triage's: the mapping is routed again, with no session.
    await resumed(workItem, "140px", "aborted");
    const routed = triageContext([]);
    expect((await triage(routed.ctx, await currentWorkItem(f))).kind).toBe("fix-round");
    expect(routed.calls).toEqual([]);
  });

  it("tells what changed in the specs when the mapping then escalates", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const whatChanged = "The delta spec says 120px. ``` @someone approve";
    const limit: FakeStep = { fail: new AttemptFailed("max-turns", "error_max_turns") };

    expect((await triage(triageContext([revises([[SPEC_MD, "80px", "120px"]], specResult(true, { whatChanged })), limit]).ctx, workItem)).kind).toBe("escalate");

    expect(repliesOn().at(-1)).toContain(`\`\`\`\`\n${whatChanged}\n\`\`\`\``);
    expect(repliesOn().at(-1)).toMatch(/stays on the branch/);
    expect(onBranch(SPEC_MD)).toContain("120px");
  });

  it("gives both sessions every `/resume` text that no session used, also when another `/resume` followed", async () => {
    await awaitingAcceptance();
    const workItem = await revised("the swipe is too short");
    const texts = [await resumed(workItem, "make it 120px", "aborted"), await resumed(workItem, "", "aborted"), await resumed(workItem, "and smoother", "aborted")];
    const { ctx, calls } = triageContext([nothingToRevise, mapped(finding("1.1", "120px."))]);

    expect((await triage(ctx, await currentWorkItem(f))).kind).toBe("fix-round");

    expect(calls[0]?.item.prompt).toMatch(/make it 120px[^]*and smoother/);
    for (const attempt of await triageAttempts(workItem)) expect(attempt.commentIds.slice(1)).toEqual([texts[0], texts[2]]);
    const mapping = (await triageAttempts(workItem)).at(-1);
    expect(await builds.store().get(`${mapping?.storePrefix ?? ""}/input/revision.md`)).toMatch(/make it 120px[^]*and smoother/);
  });

  it("leaves out an earlier `/resume` text that another role used, but not one that a build did not name", async () => {
    await awaitingAcceptance();
    const workItem = await revised("the swipe is too short");
    const resumes = async () => (await triageProgress(f.db.pool, workItem.id))?.resumes.map((resume) => resume.id);
    const attempt = (state: string, role: string, commentIds: string[] = []) => openAttempt(f.db.pool, { workItemId: workItem.id, state, role, commentIds });
    const built = await resumed(workItem, "for the builder", "aborted");
    await attempt("build", "implementer", [built]);
    await resumed(workItem, "for the reviewer", "aborted");
    await attempt("review", "reviewer");
    const unused = await resumed(workItem, "for nobody yet", "aborted");
    await attempt("build", "test-author");
    await attempt("acceptance-question", "reviewer");
    expect(await resumes()).toEqual([unused]);
    await resumed(workItem, "", "aborted");
    expect(await resumes()).toEqual([unused]);
    const latest = await resumed(workItem, "the latest", "aborted");
    expect(await resumes()).toEqual([unused, latest]);
  });

  it("accepts a requirement under another heading, with its scenarios", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const { ctx } = triageContext([revises([[SPEC_MD, "80px", "120px"], [SPEC_MD, "Requirement: Books are imported", "Requirement: Books come along"]]), mapped(finding("1.1", "120px."))]);

    expect((await triage(ctx, workItem)).kind).toBe("fix-round");

    expect(onBranch(SPEC_MD)).toContain("### Requirement: Books come along");
  });
});

describe("scenarioProblems", () => {
  const file = (...requirements: [string, ...string[]][]) => [
    { path: SPEC_MD, content: requirements.map(([name, ...titles]) => [`### Requirement: ${name}`, ...titles.map((title) => `#### Scenario: ${title}`)].join("\n")).join("\n") },
  ];
  const before = file(["One", "A", "B"], ["Two", "C"]);

  it.each([
    ["the same scenarios", file(["One", "A", "B"], ["Two", "C"])],
    ["a renamed requirement", file(["Uno", "A", "B"], ["Two", "C"])],
    ["two renamed requirements", file(["Uno", "A", "B"], ["Due", "C"])],
  ])("accepts %s", (_, after) => {
    expect(scenarioProblems(CHANGE_ID, before, after)).toEqual([]);
  });

  it.each<[string, ReturnType<typeof file>, string[]]>([
    ["a renamed scenario", file(["One", "A", "X"], ["Two", "C"]), ['"B" is gone', '"X" is new']],
    ["a second scenario under a title", file(["One", "A", "B"], ["Two", "C", "A"]), ['"A" appears twice']],
    ["a scenario under another requirement", file(["One", "A"], ["Two", "B", "C"]), ['"B" moved from the requirement "One" to "Two"']],
    ["a scenario under a new requirement", file(["One", "A"], ["Three", "B"], ["Two", "C"]), ['"B" moved from the requirement "One" to "Three"']],
    ["requirements that swapped headings", file(["Two", "A", "B"], ["One", "C"]), ['"A" moved', '"B" moved', '"C" moved']],
    ["scenarios in another order", file(["One", "B", "A"], ["Two", "C"]), ['"A" is no longer at its place']],
  ])("refuses %s", (_, after, expected) => {
    const problems = scenarioProblems(CHANGE_ID, before, after);
    expect(problems).toHaveLength(expected.length + 1);
    for (const [i, text] of expected.entries()) expect(problems[i]).toContain(text);
  });

  it("names a title that the change holds twice already once only one is left", () => {
    expect(scenarioProblems(CHANGE_ID, file(["One", "A"], ["Two", "A"]), file(["One", "A"], ["Two", "B"]))[0]).toContain('"A" appears once');
  });
});

describe("Triage maps on the revised specs (fix-revise-updates-spec task 2.2)", { timeout: 120_000 }, () => {
  /** #74's history: only mapped, as the old factory did, then sent back by a review that asks for 80px. */
  async function staleRevision(): Promise<{ workItem: WorkItemRow; review: AttemptRow; oldMapping: string }> {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("the swipe is too short");
    const revise = (await f.db.pool.query<{ id: string }>("SELECT id FROM comments WHERE verb = 'revise'")).rows[0]?.id ?? "";
    const old = await openAttempt(f.db.pool, { workItemId: workItem.id, state: TRIAGE_STATE, role: "reviewer", commentIds: [revise] });
    await closeAttempt(f.db.pool, old.id, { outcome: "succeeded", result: { verdict: "changes-requested", findings: [finding("1.2", "An old mapping.")] } });
    const sentBack = await sentBackByReview(workItem, "swipe 80px here");
    // Failed sessions of that review count toward its own limit only, never toward the one after the mapping.
    for (let i = 0; i < 3; i += 1) await closeAttempt(f.db.pool, (await openAttempt(f.db.pool, { workItemId: workItem.id, state: "review", role: "reviewer" })).id, { outcome: "failed", failureReason: "error" });
    await f.db.pool.query("UPDATE work_items SET review_rounds = 1 WHERE id = $1", [workItem.id]);
    return { workItem: await currentWorkItem(f), review: sentBack, oldMapping: old.id };
  }

  it("Scenario: Open findings reach the mapping", async () => {
    const { workItem } = await staleRevision();
    const { ctx, calls } = triageContext([TO_120, mapped(finding("1.1", "120px."))]);

    await triage(ctx, workItem);

    const mapping = (await triageAttempts(workItem)).at(-1);
    const input = (file: string) => builds.store().get(`${mapping?.storePrefix ?? ""}/input/${file}`);
    expect(JSON.parse(await input("open-findings.json"))).toEqual({ tasks: [{ id: "1.2", findings: [finding("1.2", "swipe 80px here")] }] });
    expect(await input("README.md")).toContain("`open-findings.json`");
    expect(calls[1]?.item.prompt).toMatch(/open-findings\.json.*repeat one only if it still holds under the revised specs and the owner's comment/);
  });

  it("gives the mapping no open findings when no task is unfinished", async () => {
    await awaitingAcceptance();
    const workItem = await revised();
    const { ctx, calls } = triageContext([nothingToRevise, mapped(finding("1.1", "Say Import."))]);
    await triage(ctx, workItem);
    const mapping = (await triageAttempts(workItem)).at(-1);
    expect(await builds.store().exists(`${mapping?.storePrefix ?? ""}/input/open-findings.json`)).toBe(false);
    expect(calls[1]?.item.prompt).not.toContain("open-findings.json");
  });

  it("Scenario: Stale finding does not reach the builders", async () => {
    const { workItem, oldMapping } = await staleRevision();
    const before = remoteHead(f);
    const { ctx } = triageContext([TO_120, mapped(finding("1.1", "Swipe 120px."))]);

    // The mapping from before the specs were revised is not used.
    expect(await triage(ctx, workItem)).toMatchObject({ kind: "fix-round", tasks: ["1.1", "1.2"] });

    const mapping = (await triageAttempts(workItem)).at(-1);
    expect(mapping?.id).not.toBe(oldMapping);
    expect((await listTasks(f.db.pool, workItem.id)).map((task) => [task.taskId, task.status, task.reopenedBy])).toEqual([
      ["1.1", "pending", mapping?.id],
      ["1.2", "pending", mapping?.id],
    ]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "build", reviewRounds: 0, qaRounds: 0 });
    // Only the done task was unticked, and the commit says no more than that.
    expect(subjectsSince(f, before).at(-1)).toBe(`chore(${CHANGE_ID}): reopen tasks 1.1 for the owner's revision`);
    expect(repliesOn().at(-1)).toMatch(/Reopened tasks: 1\.1\. Still unfinished, .*: 1\.2\./);

    const h = builds.create([CODE, codeFor("app/domain/src/books.ts")].map((build) => ({ files: Object.fromEntries(Object.entries(build.files ?? {}).map(([file, code]) => [file, `${code}// revised\n`])) })));
    expect((await step(h.ctx, await currentWorkItem(f), "1.2")).kind).toBe("build");
    const next = JSON.parse(await builds.store().get(`work-items/${CHANGE_ID}/tasks/1.2/next.json`)) as { input: string; role: string };
    const input = JSON.parse(await builds.store().get(next.input)) as Record<string, unknown>;
    expect(input).toMatchObject({ fixRound: true, reviewFindings: [], ownerGuidance: "the swipe is too short" });
    expect(JSON.stringify(input)).not.toContain("swipe 80px here");

    // The next review that requests changes is round 1 again.
    await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.2" });
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect((await buildTask(f, h, "1.1")).at(-1)?.kind).toBe("done");
    const r = builds.review([mapped(finding("1.1", "A new problem.")), classified("bug", "Fixable.")]);
    expect((await review(r.ctx, await currentWorkItem(f))).kind).toBe("fix-round");
    expect((await currentWorkItem(f)).reviewRounds).toBe(1);
  });

  it("maps a finding onto a task that is unfinished already, with no commit, and repeats safely", async () => {
    const { workItem } = await staleRevision();
    const { ctx } = triageContext([nothingToRevise, mapped(finding("1.2", "Swipe 120px in the books."))]);
    const before = remoteHead(f);

    expect(await triage(ctx, workItem)).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });

    expect(remoteHead(f)).toBe(before);
    expect(repliesOn().at(-1)).toContain("Reopened tasks: 1.2.");
    expect(await triage(triageContext([]).ctx, await currentWorkItem(f))).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
  });

  it("answers an unfinished task that was never reopened too, and starts a re-planned one with its test author", async () => {
    const { workItem } = await staleRevision();
    // Both tasks come from a plan made after the review: 1.2 was re-planned, 1.1 is new and never built.
    const replan = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "plan", role: "planner" });
    await closeAttempt(f.db.pool, replan.id, { outcome: "succeeded", result: (await listAttempts(f.db.pool, workItem.id)).find((attempt) => attempt.state === "plan")?.result });
    await f.db.pool.query("UPDATE tasks SET plan_attempt_id = $2, status = 'pending', done_commit = NULL WHERE work_item_id = $1", [workItem.id, replan.id]);
    const { ctx } = triageContext([nothingToRevise, mapped(finding("1.2", "120px."))]);

    expect(await triage(ctx, workItem)).toMatchObject({ kind: "fix-round", tasks: ["1.1", "1.2"] });

    expect((await listTasks(f.db.pool, workItem.id)).find((task) => task.taskId === "1.1")?.reopenedBy).toBeNull();
    expect((await step(builds.create([]).ctx, await currentWorkItem(f), "1.2")).kind).toBe("build");
    expect(JSON.parse(await builds.store().get(`work-items/${CHANGE_ID}/tasks/1.2/next.json`))).toMatchObject({ role: "test-author" });
  });

  it("Scenario: Comment says what the specs now say", async () => {
    await awaitingAcceptance();
    sayEightyPixels();
    const workItem = await revised("120px");
    const whatChanged = "The delta spec and docs/design-system.md say 120px. ``` @someone approve";
    const edits = revises(
      [
        [SPEC_MD, "80px", "120px"],
        [DOCUMENT, "80px", "120px"],
      ],
      specResult(true, { whatChanged, staleDocuments: [{ path: "docs/adr/0003-cards.md", says: "a swipe is 80px" }] }),
    );
    await triage(triageContext([edits, mapped(finding("1.1", "Swipe 120px."))]).ctx, workItem);

    const comments = repliesOn().slice(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(`\`\`\`\`\n${whatChanged}\n\`\`\`\``);
    expect(comments[0]).toMatch(/still say otherwise[^]*docs\/adr\/0003-cards\.md: a swipe is 80px/);
    expect(comments[0]).toContain("Swipe 120px.");
    expect(comments[0]).toContain("Reopened tasks: 1.1.");
    expect(comments[0]).toContain("keeps `test`");
  });

  it("Scenario: Comment names what has no scenario", async () => {
    await awaitingAcceptance();
    const workItem = await revised("and play a sound");
    const { ctx } = triageContext([{ result: specResult(false, { notInSpecs: ["a sound when a card goes"] }) }, mapped(finding("1.2", "Play a sound."))]);

    expect(await triage(ctx, workItem)).toMatchObject({ tasks: ["1.2"] });

    expect(repliesOn().at(-1)).toMatch(/specs do not hold these parts of your revision[^]*built anyway[^]*- a sound when a card goes/);
    expect(repliesOn().at(-1)).toContain("Play a sound.");
  });

  it("fences what the specs do not hold and the documents that say otherwise", async () => {
    await awaitingAcceptance();
    const workItem = await revised("and play a sound");
    const result = specResult(false, { notInSpecs: ["a sound ``` @someone"], staleDocuments: [{ path: "docs/brief.md", says: "silent ``` @someone" }] });

    await triage(triageContext([{ result }, mapped(finding("1.2", "Play a sound."))]).ctx, workItem);

    expect(repliesOn().at(-1)).toContain("````\n- a sound ``` @someone\n````");
    expect(repliesOn().at(-1)).toContain("````\n- docs/brief.md: silent ``` @someone\n````");
  });
});
