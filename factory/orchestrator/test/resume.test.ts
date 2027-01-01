/**
 * add-work-item-resume tasks 1.6, 1.8 and 1.10: Adopt (`intake --resume`) and the entry states,
 * retry counts after an abort or a resume, and the `/resume` guidance reaching the next role. On
 * the work-item fixture (a temp remote, a FakeForge, the real ledger), with the command handler's
 * `/abort` and `/resume` against fake Step Functions and ECS clients. Then the resume of a design
 * from before the design check (add-interim-contracts, decision 10), and of an acceptance `/revise`
 * that Triage did not finish (fix-revise-updates-spec, decision 7).
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeApproval, closeAttempt, createWorkItem, findOpenApproval, findWorkItemByIssue, LedgerRecorder, listAttempts, listComments, listTasks, markTaskDone, openApproval, openAttempt, reopenTask, setAttemptClassification, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole, type Role } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approved, awaitApproval, cloudApprover, cloudReviser, type TaskTokens } from "../src/approval.ts";
import { handleCommand, type CommandContext, type CommandOutcome } from "../src/commands/handle.ts";
import { design } from "../src/design.ts";
import { changeFileReader, worktreePath } from "../src/git.ts";
import { adopt, intake, resumeTarget, type Adoption } from "../src/intake.ts";
import { plan } from "../src/plan.ts";
import { proposal } from "../src/proposal.ts";
import { review, reviewReopener } from "../src/review.ts";
import { step } from "../src/step.ts";
import { COMMANDS_INSTRUCTION } from "../src/summary.ts";
import { triage, TRIAGE_STATE } from "../src/triage.ts";
import { buildTask, classified, CODE, codeFor, currentWorkItem, TEST_FILE, TESTS, testsFor, useBuildHarness } from "./build-harness.ts";
import { FakeTaskTokens } from "./deploy-fixture.ts";
import { EXECUTION, FakeEcsTasks, FakeExecutions, NEW_EXECUTION } from "./fake-executions.ts";
import { createFakeBuildRunner, type FakeBuildStep } from "./fake-build-runner.ts";
import { CHANGE_FILES, createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { builtWorkItem, finding, ownerPush, reviewed } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, CONTRACT, FINAL_CONTRACT, finishingWorkItem, git, ISSUE, NINE_TASKS, NINE_TASKS_MD, plannedWorkItem, planPaths, planStep, proposedWorkItem, SPEC, uncheckedDesignWorkItem, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const f = useWorkItemFixture("resume");
const builds = useBuildHarness(f);

const GREEN_OUTPUT = "AssertionError: expected [ 'cat' ] to deeply equal []";
const failedGreen = (): FakeBuildStep => ({ ...CODE, outcome: "failed", reason: "green", output: GREEN_OUTPUT });
const BUG = classified("bug", "parseLookups returns the fixture's words.");
const QUESTION = "The spec does not say what an empty title becomes.";
const GUIDANCE = 'Treat an empty title as "Untitled"';

/** A proposal with no delta spec: it fails strict validation. */
const NO_DELTA: FakeStep = { files: { "proposal.md": CHANGE_FILES.proposal } };
const VALID: FakeStep = { files: { "proposal.md": CHANGE_FILES.proposal, ".openspec.yaml": CHANGE_FILES.metadata, "specs/vocab-import/spec.md": CHANGE_FILES.spec } };
const DESIGN_STEP: FakeStep = {
  files: { "design.md": "# Design\n\n## Overview\n\nRead vocab.db with node:sqlite.\n" },
  result: { summary: "Read vocab.db with node:sqlite.", contracts: [], adrNeeded: [], openQuestions: [] },
};
const APPROVE_REVIEW: FakeStep = { result: { verdict: "approve", findings: [] } };
/** An attempt that fails whatever the worktree holds. */
const MAX_TURNS: FakeStep = { fail: new AttemptFailed("max-turns", "The session reached its turn limit.") };

class NoTaskTokens implements TaskTokens {
  succeed(): Promise<void> {
    return Promise.reject(new Error("no task token in these tests"));
  }
  fail(): Promise<void> {
    return Promise.resolve();
  }
}

let executions: FakeExecutions;
let roles: { proposalAuthor: Role; architect: Role; designReviewer: Role; planner: Role; reviewer: Role };

beforeAll(async () => {
  roles = {
    proposalAuthor: await loadRole("proposal-author", TARGET),
    architect: await loadRole("architect", TARGET),
    designReviewer: await loadRole("design-reviewer", TARGET),
    planner: await loadRole("planner", TARGET),
    reviewer: await loadRole("reviewer", TARGET),
  };
});

beforeEach(() => {
  executions = new FakeExecutions();
});

const base = () => ({ db: f.db.pool, forge: f.forge, target: TARGET });

function commandContext(taskTokens: TaskTokens = new NoTaskTokens()): CommandContext {
  return {
    ...base(),
    approve: cloudApprover({ ...base(), taskTokens }),
    revise: cloudReviser({ ...base(), taskTokens }),
    question: { runRole: () => Promise.reject(new Error("no session")), proposalAuthor: roles.proposalAuthor, architect: roles.architect, reviewer: roles.reviewer },
    executions,
    ecsTasks: new FakeEcsTasks(),
  };
}

/** The owner's command on the fixture's issue, as the `command` task handles it. */
async function owner(body: string, taskTokens?: TaskTokens): Promise<CommandOutcome & { commentId: number }> {
  const { id } = f.forge.addComment({ issueNumber: ISSUE.number, author: TARGET.owner, body });
  return { ...(await handleCommand(commandContext(taskTokens), ISSUE.number, id)), commentId: id };
}

/** The work item, as a cloud execution's: it gets that execution's ARN. */
async function inTheCloud(workItem: WorkItemRow): Promise<WorkItemRow> {
  await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [workItem.id, EXECUTION]);
  return currentWorkItem(f);
}

async function abortNow(): Promise<void> {
  const outcome = await owner("/abort");
  expect(outcome.outcome).toBe("applied");
}

/** `/resume` once the execution has ended, then Adopt in the new execution. */
async function resume(text = ""): Promise<Adoption> {
  if (executions.statuses.get(EXECUTION) === undefined) executions.statuses.set(EXECUTION, "FAILED");
  const outcome = await owner(`/resume ${text}`.trim());
  expect(outcome.outcome).toBe("applied");
  return adopt(base(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION });
}

function entered(adoption: Adoption): Extract<Adoption, { kind: "entered" }> {
  if (adoption.kind !== "entered") throw new Error(`not adopted: ${adoption.reason}`);
  return adoption;
}

function roleContext(steps: FakeStep[]) {
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  return { runRole: fake.runRole, calls: fake.calls };
}

async function approvedWorkItem(complexity: string): Promise<WorkItemRow> {
  const transition = await approved({ ...base(), readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, await proposedWorkItem(f, complexity));
  if (transition.kind !== "advance") throw new Error(`approved did not advance: ${JSON.stringify(transition)}`);
  return transition.workItem;
}

describe("Adopt and the entry states", { timeout: 60_000 }, () => {
  it("Scenario: Resume at an approval asks again", async () => {
    const workItem = await inTheCloud(await proposedWorkItem(f, "medium"));
    await awaitApproval(base(), workItem, "token-1");
    await abortNow();

    const adoption = entered(await resume());

    expect(adoption).toMatchObject({ entry: "await-approval", tasks: [], workItem: { state: "awaiting-proposal-approval", executionArn: NEW_EXECUTION, stoppedIn: null } });
    await awaitApproval(base(), adoption.workItem, "token-2");
    const { rows } = await f.db.pool.query<{ task_token: string; state: string; outcome: string | null }>("SELECT task_token, state, outcome FROM approvals ORDER BY id");
    expect(rows).toEqual([
      { task_token: "token-1", state: "closed", outcome: "aborted" },
      { task_token: "token-2", state: "open", outcome: null },
    ]);
    expect(f.forge.comments.filter((comment) => comment.body.includes(COMMANDS_INSTRUCTION))).toHaveLength(2);
  });

  it("Scenario: Resume after approval asks for no second approval", async () => {
    const approvedItem = await inTheCloud(await approvedWorkItem("medium"));
    await setWorkItemState(f.db.pool, approvedItem.id, "design", { from: "proposal-approved" });
    await openAttempt(f.db.pool, { workItemId: approvedItem.id, state: "design", role: roles.architect.name });
    await abortNow();

    const adoption = entered(await resume());
    expect(adoption).toMatchObject({ entry: "design", workItem: { state: "design" } });
    const fake = roleContext([DESIGN_STEP, APPROVE_REVIEW]);
    const transition = await design({ ...base(), ...fake, architect: roles.architect, designReviewer: roles.designReviewer, store: f.store, cloneUrl: f.remote, repo: f.repo, home: f.home, committer: BOT }, adoption.workItem);

    expect(transition).toMatchObject({ kind: "advance", route: "plan", workItem: { state: "plan" } });
    expect(fake.calls.map((call) => call.role)).toEqual(["architect", "design-reviewer"]);
    expect(await findOpenApproval(f.db.pool, approvedItem.id)).toBeUndefined();
    expect((await f.db.pool.query("SELECT 1 FROM approvals")).rows).toEqual([]);
  });

  it("Scenario: Resume after an execution failed outside the factory", async () => {
    const approvedItem = await inTheCloud(await approvedWorkItem("small"));
    await setWorkItemState(f.db.pool, approvedItem.id, "plan", { from: "proposal-approved" });
    // The dead execution's planner attempt is still open; nothing aborted it.
    const dead = await openAttempt(f.db.pool, { workItemId: approvedItem.id, state: "plan", role: roles.planner.name });
    executions.statuses.set(EXECUTION, "ABORTED");

    const adoption = entered(await resume());

    expect(adoption).toMatchObject({ entry: "plan", tasks: [], workItem: { state: "plan", executionArn: NEW_EXECUTION } });
    expect((await listAttempts(f.db.pool, approvedItem.id)).find((attempt) => attempt.id === dead.id)?.outcome).toBe("aborted");
    const fake = roleContext([planStep()]);
    const transition = await plan({ ...base(), ...fake, planner: roles.planner, planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT }, adoption.workItem);
    expect(transition).toMatchObject({ kind: "advance", workItem: { state: "build" }, tasks: ["1.1", "1.2"] });
    expect(fake.calls.map((call) => call.role)).toEqual(["planner"]);
  });

  it("Scenario: Resume during the build skips finished tasks", async () => {
    const workItem = await inTheCloud(await plannedWorkItem(f));
    await markTaskDone(f.db.pool, workItem.id, "1.1", "1".repeat(40));
    await abortNow();

    const adoption = entered(await resume());

    expect(adoption).toMatchObject({ entry: "build", tasks: ["1.2"], workItem: { state: "build" } });
    const h = builds.create([]);
    expect(await step(h.ctx, await currentWorkItem(f), "1.1")).toMatchObject({ kind: "done" });
    expect(h.build.calls).toEqual([]);
    expect(await step(h.ctx, await currentWorkItem(f), "1.2")).toMatchObject({ kind: "build" });
  });

  it("runs only the reviewer for a work item resumed in design-review", async () => {
    const workItem = await inTheCloud(await approvedWorkItem("medium"));
    // The owner aborts while the design reviewer's session runs.
    const first = roleContext([DESIGN_STEP, { ...APPROVE_REVIEW, during: abortNow }]);
    const designCtx = { ...base(), architect: roles.architect, designReviewer: roles.designReviewer, store: f.store, cloneUrl: f.remote, repo: f.repo, home: f.home, committer: BOT };
    await expect(design({ ...designCtx, ...first }, workItem)).rejects.toThrow();
    expect(await currentWorkItem(f)).toMatchObject({ state: "aborted", stoppedIn: "design-review" });

    const adoption = entered(await resume());

    expect(adoption).toMatchObject({ entry: "design", workItem: { state: "design-review" } });
    const second = roleContext([APPROVE_REVIEW]);
    expect(await design({ ...designCtx, ...second }, adoption.workItem)).toMatchObject({ kind: "advance", route: "plan" });
    expect(second.calls.map((call) => call.role)).toEqual(["design-reviewer"]);
  });

  it("ends a resume of a work item whose pull request is open, and of an issue with no work item", async () => {
    expect(await adopt(base(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION })).toMatchObject({ kind: "ended" });

    await createWorkItem(f.db.pool, { repository: TARGET.repository, issueNumber: ISSUE.number, changeId: "add-x", branch: "add-x", state: "pr-open", executionArn: EXECUTION });
    expect(await adopt(base(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION })).toMatchObject({ kind: "ended" });
    expect((await currentWorkItem(f)).executionArn).toBe(EXECUTION);
  });

  it("answers the same for a repeated Adopt of the same execution", async () => {
    const workItem = await inTheCloud(await plannedWorkItem(f));
    await abortNow();
    const first = entered(await resume());

    const again = entered(await adopt(base(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION }));

    expect([again.entry, again.tasks, again.workItem.state]).toEqual([first.entry, first.tasks, first.workItem.state]);
    expect((await findWorkItemByIssue(f.db.pool, TARGET.repository, ISSUE.number))?.id).toBe(workItem.id);
  });
});

describe("retry counts", { timeout: 60_000 }, () => {
  it("Scenario: Aborted attempt does not count", async () => {
    const created = await intake(base(), { issueNumber: ISSUE.number });
    if (created.kind !== "advance") throw new Error("intake did not advance");
    const workItem = await inTheCloud(created.workItem);
    const proposalCtx = { ...base(), role: roles.proposalAuthor, repo: f.repo, home: f.home, committer: BOT };
    // One failed attempt, then the owner aborts during the second.
    const first = roleContext([NO_DELTA, { ...VALID, during: abortNow }]);
    await expect(proposal({ ...proposalCtx, ...first }, workItem)).rejects.toThrow();
    expect((await listAttempts(f.db.pool, workItem.id)).map((attempt) => attempt.outcome)).toEqual(["failed", "aborted"]);

    const adoption = entered(await resume());
    expect(adoption).toMatchObject({ entry: "proposal", workItem: { state: "proposal" } });
    const second = roleContext([MAX_TURNS, MAX_TURNS, VALID]);
    const transition = await proposal({ ...proposalCtx, ...second }, adoption.workItem);

    expect(second.calls).toHaveLength(2);
    expect(transition).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "proposal" } });
  });

  it("Scenario: Resumed escalation gets fresh retries", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const before = builds.create([TESTS, failedGreen(), failedGreen(), failedGreen()], [BUG, BUG, BUG]);
    expect((await buildTask(f, before, "1.1")).at(-1)).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "build" } });

    expect(entered(await resume())).toMatchObject({ entry: "build", tasks: ["1.1", "1.2"] });
    const after = builds.create([failedGreen(), failedGreen(), failedGreen()], [BUG, BUG, BUG]);
    const results = await buildTask(f, after, "1.1");

    expect(after.build.calls.map((call) => call.next.role)).toEqual(["implementer", "implementer", "implementer"]);
    expect(results.at(-1)).toMatchObject({ kind: "escalate" });
  });

  it("Scenario: Escalation records where the work item stopped", async () => {
    const approvedItem = await approvedWorkItem("small");
    const invalid = planStep(undefined, { tasks: [] });
    const fake = roleContext([invalid, invalid, invalid]);

    const transition = await plan({ ...base(), ...fake, planner: roles.planner, planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT }, approvedItem);

    expect(fake.calls).toHaveLength(3);
    expect(transition).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "plan" } });
  });

  it("gives a work item escalated for its design flaws a fresh design-flaw count on resume", async () => {
    const workItem = await inTheCloud(await plannedWorkItem(f));
    await f.db.pool.query("UPDATE work_items SET design_flaws = 2 WHERE id = $1", [workItem.id]);
    await setWorkItemState(f.db.pool, workItem.id, "escalated", { from: "build" });

    expect(entered(await resume()).workItem).toMatchObject({ state: "build", designFlaws: 0 });
  });

  it("keeps an aborted work item's design-flaw count on resume", async () => {
    const workItem = await inTheCloud(await plannedWorkItem(f));
    await f.db.pool.query("UPDATE work_items SET design_flaws = 1 WHERE id = $1", [workItem.id]);
    await abortNow();

    expect(entered(await resume()).workItem).toMatchObject({ state: "build", designFlaws: 1 });
  });
});

describe("the /resume guidance", { timeout: 60_000 }, () => {
  it("Scenario: Resume guidance reaches the next role", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const before = builds.create([TESTS, failedGreen()], [classified("spec-ambiguity", QUESTION)]);
    expect((await buildTask(f, before, "1.1")).at(-1)).toMatchObject({ kind: "escalate" });

    entered(await resume(GUIDANCE));
    const resumeComment = (await listComments(f.db.pool, (await currentWorkItem(f)).id)).find((comment) => comment.verb === "resume");
    const books = testsFor("app/domain/test/books.test.ts", "app/domain/src/books.ts", "Books are imported");
    const after = builds.create([CODE, books, codeFor("app/domain/src/books.ts")]);
    expect((await buildTask(f, after, "1.1")).at(-1)).toMatchObject({ kind: "done" });
    expect((await buildTask(f, after, "1.2")).at(-1)).toMatchObject({ kind: "done" });

    const [implementer, ...next] = after.build.calls;
    expect(implementer?.next.role).toBe("implementer");
    expect(implementer?.input.ownerGuidance).toBe(GUIDANCE);
    expect(implementer?.input.evidence?.evidence).toContain(QUESTION);
    expect(next.map((call) => call.input.ownerGuidance)).toEqual([undefined, undefined]);
    // The attempt names the /resume it was given; the store, not the execution, holds the text.
    const attempts = (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).filter((attempt) => attempt.role === "implementer");
    expect(attempts.at(-2)?.commentIds).toEqual([resumeComment?.id]);
    expect(attempts.at(-1)?.commentIds).toEqual([]);
  });

  it("gives a worker role the /resume text on the first attempt after the resume only", async () => {
    const created = await intake(base(), { issueNumber: ISSUE.number });
    if (created.kind !== "advance") throw new Error("intake did not advance");
    await inTheCloud(created.workItem);
    await abortNow();

    const adoption = entered(await resume("Use SQLite, not CSV."));
    const fake = roleContext([NO_DELTA, VALID]);
    await proposal({ ...base(), ...fake, role: roles.proposalAuthor, repo: f.repo, home: f.home, committer: BOT }, adoption.workItem);

    expect(fake.calls.map((call) => call.item.ownerGuidance)).toEqual([{ text: "Use SQLite, not CSV." }, undefined]);
    const attempts = await listAttempts(f.db.pool, adoption.workItem.id);
    expect(attempts.map((attempt) => attempt.commentIds.length)).toEqual([1, 0]);
  });

  it("gives no guidance for a /resume without text", async () => {
    const workItem = await inTheCloud(await plannedWorkItem(f));
    await abortNow();
    entered(await resume());

    const h = builds.create([TESTS]);
    await step(h.ctx, await currentWorkItem(f), "1.1");
    await h.build.runBuild({ changeId: workItem.changeId, taskId: "1.1" });

    expect(h.build.calls[0]?.input.ownerGuidance).toBeUndefined();
  });
});

describe("the failures before a /resume (fix-red-gate-built-scenarios)", { timeout: 120_000 }, () => {
  it("Scenario: Resumed test author sees every failure", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const failedRed = (output: string): FakeBuildStep => ({ ...TESTS, outcome: "failed", reason: "red", output });
    const strayFile: FakeBuildStep = { files: { ...TESTS.files, "package.json": "{}\n" }, outcome: "failed", reason: "diff-check" };
    const before = builds.create([failedRed("the first red output"), strayFile, failedRed("the last red output")]);
    expect((await buildTask(f, before, "1.1")).at(-1)).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "build" } });

    entered(await resume(GUIDANCE));
    const after = builds.create([TESTS, CODE]);
    expect((await buildTask(f, after, "1.1")).at(-1)?.kind).toBe("done");

    const input = after.build.calls[0]?.input;
    expect(after.build.calls[0]?.next.role).toBe("test-author");
    expect(input?.ownerGuidance).toBe(GUIDANCE);
    expect(input?.evidence?.reason).toBe("red");
    expect(input?.evidence?.evidence).toContain("the last red output");
    expect(input?.evidence?.earlier?.map((failure) => failure.reason)).toEqual(["red", "diff-check"]);
    expect(input?.evidence?.earlier?.[0]?.evidence).toContain("the first red output");
    expect(input?.evidence?.earlier?.[1]?.evidence).toContain("package.json");
  });
});

describe("resuming a return to the test author (add-test-defect-route)", { timeout: 120_000 }, () => {
  const NOTES = "The fetch mock has no base URL.";
  const DEFECT = classified("test-defect", "The mock throws for any code.");
  const defective = (): FakeBuildStep => ({ ...failedGreen(), notes: NOTES });
  const corrected = (mark: string): FakeBuildStep => ({ files: { [TEST_FILE]: `${TESTS.files?.[TEST_FILE] ?? ""}// ${mark}\n` } });
  const PASSES: FakeBuildStep = {};
  const runs = (h: ReturnType<typeof builds.create>) => h.build.calls.map((call) => `${call.next.role} ${call.next.mode}`);
  const run = (h: ReturnType<typeof builds.create>) => buildTask(f, h, "1.1", 30);
  /** Steps and builds until the next build of the task waits to run, `count` builds in. */
  async function runBuilds(h: ReturnType<typeof builds.create>, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      expect((await step(h.ctx, await currentWorkItem(f), "1.1")).kind).toBe("build");
      await h.build.runBuild({ changeId: (await currentWorkItem(f)).changeId, taskId: "1.1" });
    }
    expect((await step(h.ctx, await currentWorkItem(f), "1.1")).kind).toBe("build");
  }

  it("Scenario: Resume after a third test defect starts with the test author", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const third = classified("test-defect", "The mock still counts one request too many.");
    const before = builds.create([TESTS, defective(), corrected("one"), failedGreen(), corrected("two"), failedGreen()], [DEFECT, DEFECT, third]);
    expect((await run(before)).at(-1)).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "build" } });

    entered(await resume("The word count is per book"));
    // It may go back twice more: the third defect after the resume escalates again.
    const after = builds.create([corrected("three"), failedGreen(), corrected("four"), failedGreen(), corrected("five"), failedGreen()], [DEFECT, DEFECT, DEFECT]);
    expect((await run(after)).at(-1)?.kind).toBe("escalate");

    expect(runs(after)).toEqual(Array.from({ length: 3 }, () => ["test-author session", "implementer gates-only"]).flat());
    const first = after.build.calls[0]?.input;
    expect(first?.ownerGuidance).toBe("The word count is per book");
    expect(first?.returned?.evidence).toContain("one request too many");
    expect(first?.returned?.notes).toBe(NOTES);
    expect(after.build.calls.slice(1).map((call) => call.input.ownerGuidance)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("Scenario: Aborted check of the last patch runs again", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const before = builds.create([TESTS, defective(), corrected("one")], [DEFECT]);
    await runBuilds(before, 3);
    await abortNow();

    entered(await resume());
    const after = builds.create([PASSES]);
    expect((await run(after)).at(-1)?.kind).toBe("done");

    expect(runs(after)).toEqual(["implementer gates-only"]);
    const checks = (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).filter((attempt) => attempt.role === "implementer").map((attempt) => attempt.outcome);
    expect(checks).toEqual(["failed", "aborted", "succeeded"]);
    expect(after.build.calls[0]?.next.patch).toBe(before.build.calls[1]?.next.input.replace("input.json", "patch.diff"));
  });

  it("goes on with the test author when the abort met it", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const before = builds.create([TESTS, defective()], [DEFECT]);
    await runBuilds(before, 2);
    await abortNow();

    entered(await resume());
    const after = builds.create([corrected("one"), PASSES]);
    expect((await run(after)).at(-1)?.kind).toBe("done");
    expect(runs(after)).toEqual(["test-author session", "implementer gates-only"]);
    expect(after.build.calls[0]?.input.returned?.notes).toBe(NOTES);
  });

  it("Scenario: Guidance skips a gates-only run", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const before = builds.create([TESTS, defective(), corrected("one")], [DEFECT]);
    await runBuilds(before, 3);
    await abortNow();

    entered(await resume("keep the old column names"));
    const after = builds.create([failedGreen(), failedGreen(), CODE], [BUG, BUG]);
    expect((await run(after)).at(-1)?.kind).toBe("done");

    expect(runs(after)).toEqual(["implementer gates-only", "implementer session", "implementer session"]);
    expect(after.build.calls.map((call) => call.input.ownerGuidance)).toEqual([undefined, "keep the old column names", undefined]);
  });

  it("checks the last patch first after an escalation on the third infra failure", async () => {
    await inTheCloud(await plannedWorkItem(f));
    const infra = classified("infra", "The registry was down.");
    const before = builds.create([TESTS, defective(), corrected("one"), failedGreen(), failedGreen(), failedGreen()], [DEFECT, infra, infra, infra]);
    expect((await run(before)).at(-1)?.kind).toBe("escalate");
    expect(runs(before).slice(3)).toEqual(["implementer gates-only", "implementer gates-only", "implementer gates-only"]);

    entered(await resume());
    const after = builds.create([PASSES]);
    expect((await run(after)).at(-1)?.kind).toBe("done");
    expect(runs(after)).toEqual(["implementer gates-only"]);
  });
});

describe("resuming a built task that finishes a contract (add-interim-contracts)", { timeout: 120_000 }, () => {
  it("goes on with the implementer, whose tests are committed already", async () => {
    await inTheCloud(await finishingWorkItem(f));
    const before = builds.create([{ files: { [TEST_FILE]: "// passes at once\n" }, built: true }]);
    await step(before.ctx, await currentWorkItem(f), "1.1");
    await before.build.runBuild({ changeId: (await currentWorkItem(f)).changeId, taskId: "1.1" });
    await step(before.ctx, await currentWorkItem(f), "1.1");
    await abortNow();

    const adoption = entered(await resume("Keep it short"));
    expect(adoption.workItem.state).toBe("build");
    const after = builds.create([{ files: { ...CODE.files, [CONTRACT]: FINAL_CONTRACT } }]);
    expect((await buildTask(f, after, "1.1")).at(-1)?.kind).toBe("done");
    expect(after.build.calls.map((call) => call.next.role)).toEqual(["implementer"]);
    expect(after.build.calls[0]?.input.ownerGuidance).toBe("Keep it short");
  });
});

describe("resuming a design that was never checked (add-interim-contracts, decision 10)", { timeout: 120_000 }, () => {
  const TYPE_ERROR = "app/web/test/Browse.test.tsx(3,7): error TS2741: Property 'translated' is missing.";
  const IDS = NINE_TASKS.tasks.map((task) => task?.id);
  const INTERIM = "export type Translated = boolean | undefined;\n";
  const REVISED: FakeStep = {
    files: { "design.md": "# Design\n\n## Contracts\n\n`Translated` may be undefined.\n", [`../../../${CONTRACT}`]: INTERIM },
    result: { summary: "Browse words, step by step.", contracts: [], adrNeeded: [], openQuestions: [] },
  };
  const attemptsOf = async (role: string) => (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).filter((attempt) => attempt.role === role);
  const adoptAgain = () => adopt(base(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION });

  /** Escalates the work item as its first task's test author fails its three attempts. */
  async function escalateInBuild(): Promise<void> {
    const red: FakeBuildStep = { ...TESTS, outcome: "failed", reason: "red", output: TYPE_ERROR };
    expect((await buildTask(f, builds.create([red, red, red]), "1.1")).at(-1)).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "build" } });
  }

  /** One Design task of the cloud, with a home of its own. */
  async function designOnce(steps: FakeStep[] = []) {
    rmSync(f.home, { recursive: true, force: true });
    const fake = roleContext(steps);
    const transition = await design({ ...base(), ...fake, architect: roles.architect, designReviewer: roles.designReviewer, store: f.store, cloneUrl: f.remote, repo: f.repo, home: f.home, committer: BOT }, await currentWorkItem(f));
    return { transition, calls: fake.calls };
  }
  async function planOnce(steps: FakeStep[]) {
    rmSync(f.home, { recursive: true, force: true });
    const fake = roleContext(steps);
    const transition = await plan({ ...base(), ...fake, planner: roles.planner, planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT }, await currentWorkItem(f));
    return { transition, calls: fake.calls };
  }
  const runCheck = (check: FakeBuildStep = {}) => createFakeBuildRunner(f.store, [check]).runBuild({ design: true, issueNumber: ISSUE.number });
  const CHECK = { kind: "advance", route: "check-design", workItem: { state: "design" } };

  it("Scenario: Resume sends an unchecked broken design to the architect", async () => {
    await inTheCloud(await uncheckedDesignWorkItem(f));
    await escalateInBuild();

    const adoption = entered(await resume(GUIDANCE));

    expect(adoption).toMatchObject({ entry: "design", tasks: [], workItem: { state: "design", executionArn: NEW_EXECUTION, stoppedIn: null } });
    const first = await designOnce();
    expect(first.transition).toMatchObject(CHECK);
    expect(first.calls).toEqual([]);
    await runCheck({ outcome: "failed", output: TYPE_ERROR });
    const revised = await designOnce([REVISED]);
    expect(revised.calls.map((call) => call.role)).toEqual(["architect"]);
    expect(revised.calls[0]?.evidence?.evidence).toContain(TYPE_ERROR);
    expect(revised.calls[0]?.item.ownerGuidance).toEqual({ text: GUIDANCE });
    // Only the three attempts from before the resume.
    expect(await attemptsOf("test-author")).toHaveLength(3);
  });

  it("Scenario: Resume with a sound unchecked design goes on", async () => {
    const workItem = await inTheCloud(await uncheckedDesignWorkItem(f));
    const oldPlan = (await listTasks(f.db.pool, workItem.id))[0]?.planAttemptId;
    await escalateInBuild();
    entered(await resume(GUIDANCE));

    expect((await designOnce()).transition).toMatchObject(CHECK);
    await runCheck();
    const checked = await designOnce();

    expect(checked.transition).toMatchObject({ kind: "advance", route: "plan", workItem: { state: "plan" } });
    expect(checked.calls).toEqual([]);
    expect(await attemptsOf("architect")).toHaveLength(1);
    expect((await f.db.pool.query("SELECT outcome FROM approvals WHERE kind = 'design'")).rows).toEqual([{ outcome: "approved" }]);

    // The planner gets the text, and its plan replaces the old one's rows.
    const planned = await planOnce([planStep(NINE_TASKS_MD, NINE_TASKS)]);
    expect(planned.calls[0]?.item.ownerGuidance).toEqual({ text: GUIDANCE });
    expect(planned.transition).toMatchObject({ kind: "advance", workItem: { state: "build" }, tasks: IDS });
    const { rows } = await f.db.pool.query<{ status: string; old: boolean; n: number }>("SELECT status, plan_attempt_id = $2 AS old, count(*)::int AS n FROM tasks WHERE work_item_id = $1 GROUP BY 1, 2 ORDER BY 1", [workItem.id, oldPlan]);
    expect(rows).toEqual([
      { status: "pending", old: false, n: 9 },
      { status: "superseded", old: true, n: 9 },
    ]);
  });

  it("Scenario: Revised design asks for approval again", async () => {
    const workItem = await inTheCloud(await uncheckedDesignWorkItem(f));
    await escalateInBuild();
    entered(await resume(GUIDANCE));
    await designOnce();
    await runCheck({ outcome: "failed", output: TYPE_ERROR });
    expect((await designOnce([REVISED])).transition).toMatchObject(CHECK);
    await runCheck();

    const { transition } = await designOnce();

    expect(transition).toMatchObject({ kind: "advance", route: "owner-review", workItem: { state: "awaiting-design-approval" } });
    await awaitApproval(base(), await currentWorkItem(f), "token-2", "design");
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "design" });
    await expect(planOnce([])).rejects.toThrow("still has an open design approval");
    await closeApproval(f.db.pool, workItem.id, TARGET.owner, "approved");
    expect((await planOnce([planStep(NINE_TASKS_MD, NINE_TASKS)])).transition).toMatchObject({ kind: "advance", workItem: { state: "build" }, tasks: IDS });
  });

  it("sends an unchecked design with a pending design flaw to the architect, and checks only the new one", async () => {
    const workItem = await inTheCloud(await uncheckedDesignWorkItem(f));
    const FLAW = "The contract has no field for the book.";
    const failed = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "build", role: "implementer", taskId: "1.1" });
    await setAttemptClassification(f.db.pool, failed.id, { kind: "design-flaw", evidence: FLAW });
    await closeAttempt(f.db.pool, failed.id, { outcome: "failed", failureReason: "green" });
    await setWorkItemState(f.db.pool, workItem.id, "escalated", { from: "build" });

    expect(entered(await resume(GUIDANCE))).toMatchObject({ entry: "design", workItem: { state: "design" } });
    const revised = await designOnce([REVISED]);

    expect(revised.calls.map((call) => call.role)).toEqual(["architect"]);
    expect(revised.calls[0]?.evidence).toMatchObject({ reason: "design-flaw" });
    expect(revised.calls[0]?.evidence?.evidence).toContain(FLAW);
    expect(revised.calls[0]?.item.ownerGuidance).toEqual({ text: GUIDANCE });
    // The one check is of the new design.
    expect(revised.transition).toMatchObject(CHECK);
    const checks = await attemptsOf("design-check");
    expect(checks).toHaveLength(1);
    expect(BigInt(checks[0]?.id ?? 0)).toBeGreaterThan(BigInt((await attemptsOf("architect")).at(-1)?.id ?? 0));
    await runCheck();
    expect((await designOnce()).transition).toMatchObject({ route: "owner-review", workItem: { state: "awaiting-design-approval" } });
  });

  it("Scenario: Resume with a finished task keeps building", async () => {
    const workItem = await inTheCloud(await uncheckedDesignWorkItem(f));
    await markTaskDone(f.db.pool, workItem.id, "1.1", "1".repeat(40));
    await setWorkItemState(f.db.pool, workItem.id, "escalated", { from: "build" });

    expect(entered(await resume())).toMatchObject({ entry: "build", tasks: IDS.slice(1), workItem: { state: "build" } });
    expect(await attemptsOf("design-check")).toEqual([]);
  });

  it("keeps building when the only finished task was reopened by a review", async () => {
    const workItem = await inTheCloud(await uncheckedDesignWorkItem(f));
    await markTaskDone(f.db.pool, workItem.id, "1.1", "1".repeat(40));
    const review = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "review", role: "reviewer" });
    await reopenTask(f.db.pool, workItem.id, "1.1", review.id);
    await abortNow();

    expect(entered(await resume())).toMatchObject({ entry: "build", tasks: IDS });
  });

  it("enters Design for one that was aborted in the build, too, and answers the same when Adopt repeats", async () => {
    await inTheCloud(await uncheckedDesignWorkItem(f));
    await abortNow();
    const first = entered(await resume());

    const again = entered(await adoptAgain());

    expect(first).toMatchObject({ entry: "design", tasks: [], workItem: { state: "design" } });
    expect(again).toEqual(first);
  });

  it("answers the same after an Adopt that crashed before it stored the work item", async () => {
    await inTheCloud(await uncheckedDesignWorkItem(f));
    await escalateInBuild();
    executions.statuses.set(EXECUTION, "FAILED");
    await owner("/resume");
    await f.db.pool.query("ALTER TABLE work_items ADD CONSTRAINT crash CHECK (state <> 'design') NOT VALID");
    try {
      await expect(adoptAgain()).rejects.toThrow("crash");
    } finally {
      await f.db.pool.query("ALTER TABLE work_items DROP CONSTRAINT crash");
    }
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "build", executionArn: EXECUTION });

    expect(entered(await adoptAgain())).toMatchObject({ entry: "design", tasks: [], workItem: { state: "design" } });
  });
});

describe("resuming an acceptance /revise (fix-revise-updates-spec, decision 7)", { timeout: 120_000 }, () => {
  const SPEC_MD = `${CHANGE}/specs/vocab-import/spec.md`;
  const REVISION = "the sideways swipe is too short";
  const NOTHING: FakeStep = { result: { changed: false, whatChanged: "", notInSpecs: [], staleDocuments: [] } };
  const TO_120: FakeStep = {
    result: { changed: true, whatChanged: "The swipe is 120px now.", notInSpecs: [], staleDocuments: [] },
    during: () => {
      const path = join(worktreePath(CHANGE_ID, f.home), SPEC_MD);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll("80px", "120px"));
      return Promise.resolve();
    },
  };
  const mapped = (task: string, summary: string): FakeStep => reviewed("changes-requested", [finding("major", task, "code", summary)]);
  const changedCode = (source: string): FakeBuildStep => ({ files: Object.fromEntries(Object.entries(codeFor(source).files ?? {}).map(([file, code]) => [file, `${code}// 120px\n`])) });

  const pending = async (): Promise<string[]> => (await listTasks(f.db.pool, (await currentWorkItem(f)).id)).filter((task) => task.status === "pending").map((task) => task.taskId);
  const triageRoles = async (): Promise<string[]> => (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).filter((attempt) => attempt.state === TRIAGE_STATE).map((attempt) => `${attempt.role} ${attempt.outcome ?? "open"}`);

  /** Triage on the current work item, with its two roles scripted. */
  async function runTriage(steps: FakeStep[]) {
    const fake = roleContext(steps);
    const ctx = { ...base(), runRole: fake.runRole, proposalAuthor: roles.proposalAuthor, reviewer: roles.reviewer, store: builds.store(), repo: f.repo, home: f.home, committer: BOT, taskTokens: new FakeTaskTokens() };
    return { outcome: await triage(ctx, await currentWorkItem(f)), calls: fake.calls };
  }

  /** Three tasks built, a spec that says 80px, and the owner's `/revise` applied at acceptance: Triage's turn. */
  async function revisedAtAcceptance(): Promise<WorkItemRow> {
    const { id } = await inTheCloud(await builtWorkItem(f, builds));
    ownerPush(f, SPEC_MD, SPEC.replace("uploads a vocab.db", "swipes 80px"));
    await f.db.pool.query("UPDATE work_items SET state = 'awaiting-acceptance' WHERE id = $1", [id]);
    await openApproval(f.db.pool, { workItemId: id, taskToken: "acceptance", kind: "acceptance" });
    expect((await owner(`/revise ${REVISION}`, new FakeTaskTokens())).outcome).toBe("applied");
    return currentWorkItem(f);
  }

  /** What the factory before this change did next: it mapped the comment to task 1.2, with no revision of the specs, and built it. */
  async function mappedByTheOldFactory(): Promise<WorkItemRow> {
    const workItem = await revisedAtAcceptance();
    const revise = (await listComments(f.db.pool, workItem.id)).find((comment) => comment.verb === "revise");
    const opened = await openAttempt(f.db.pool, { workItemId: workItem.id, state: TRIAGE_STATE, role: "reviewer", commentIds: [revise?.id ?? ""] });
    const old = await closeAttempt(f.db.pool, opened.id, { outcome: "succeeded", result: { verdict: "changes-requested", findings: [finding("major", "1.2", "code", "Swipe 120px.")] } });
    await reviewReopener({ repo: f.repo, home: f.home, committer: BOT })(base(), workItem, old);
    await setWorkItemState(f.db.pool, workItem.id, "build", { from: "reviewing" });
    expect((await buildTask(f, builds.create([changedCode("app/domain/src/books.ts")]), "1.2")).at(-1)?.kind).toBe("done");
    return currentWorkItem(f);
  }

  /** The guidance and findings in the input of a task's next build. */
  async function nextBuild(task: string): Promise<{ text: string; ownerGuidance?: string }> {
    expect((await step(builds.create([]).ctx, await currentWorkItem(f), task)).kind).toBe("build");
    const next = JSON.parse(await builds.store().get(`work-items/${CHANGE_ID}/tasks/${task}/next.json`)) as { input: string };
    const text = await builds.store().get(next.input);
    return { text, ...(JSON.parse(text) as { ownerGuidance?: string }) };
  }

  it("Scenario: Revision from before the specs could change is finished", async () => {
    // vocab #74: mapped and built, then Review sends two tasks back for departing from the spec's 80px.
    await mappedByTheOldFactory();
    const r = builds.review([reviewed("changes-requested", [finding("blocker", "1.2", "code", "The spec says 80px."), finding("major", "2.1", "test", "Swipe 80px here.")]), BUG]);
    expect(await review(r.ctx, await currentWorkItem(f))).toMatchObject({ kind: "fix-round", tasks: ["1.2", "2.1"] });
    await abortNow();
    expect(await currentWorkItem(f)).toMatchObject({ state: "aborted", stoppedIn: "build", reviewRounds: 1 });
    expect(await pending()).toEqual(["1.2", "2.1"]);

    const adoption = entered(await resume("120px"));

    expect(adoption).toMatchObject({ entry: "revise", tasks: [], workItem: { state: "reviewing", stoppedIn: null, executionArn: NEW_EXECUTION } });
    expect(f.forge.comments.at(-1)?.body).toContain("Your revision is finished first");

    // Both sessions of Triage get both texts, and the mapping is a new one, on the revised specs.
    const { outcome, calls } = await runTriage([TO_120, mapped("1.2", "Swipe 120px.")]);
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2", "2.1"], workItem: { state: "build", reviewRounds: 0 } });
    expect(calls.map((call) => call.role)).toEqual(["proposal-author", "reviewer"]);
    for (const text of [REVISION, "120px"]) expect(calls[0]?.item.prompt).toContain(text);
    const mapping = (await listAttempts(f.db.pool, adoption.workItem.id)).at(-1);
    for (const text of [REVISION, "120px"]) expect(await builds.store().get(`${mapping?.storePrefix ?? ""}/input/revision.md`)).toContain(text);
    expect(git(f.remote, "show", `refs/heads/${CHANGE_ID}:${SPEC_MD}`)).toContain("swipes 120px");

    // The fix round: no build is told 80px any more.
    for (const task of ["1.2", "2.1"]) expect((await nextBuild(task)).text).not.toContain("80px");
  });

  it("Scenario: Finished revision resumes in the build", async () => {
    await revisedAtAcceptance();
    expect((await runTriage([TO_120, mapped("1.2", "Swipe 120px.")])).outcome.kind).toBe("fix-round");
    await abortNow();
    const sessions = await triageRoles();

    // Before any build of the fix round, and after one.
    expect(entered(await resume())).toMatchObject({ entry: "build", tasks: ["1.2"], workItem: { state: "build" } });
    expect((await buildTask(f, builds.create([changedCode("app/domain/src/books.ts")]), "1.2")).at(-1)?.kind).toBe("done");
    await reopenTask(f.db.pool, (await currentWorkItem(f)).id, "1.2", (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).at(-1)?.id ?? "");
    await abortNow();
    expect(entered(await resume("keep it smooth"))).toMatchObject({ entry: "build", tasks: ["1.2"] });
    expect(await triageRoles()).toEqual(sessions);
  });

  it("Scenario: Escalated revision is tried again", async () => {
    await revisedAtAcceptance();
    // `changed: true` with no change is an invalid result.
    const invalid: FakeStep = { result: { changed: true, whatChanged: "Nothing.", notInSpecs: [], staleDocuments: [] } };
    expect((await runTriage([invalid, invalid, invalid])).outcome.kind).toBe("escalate");
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing" });

    expect(entered(await resume())).toMatchObject({ entry: "revise", tasks: [], workItem: { state: "reviewing" } });

    const again = await runTriage([invalid, invalid, TO_120, mapped("1.2", "Swipe 120px.")]);
    expect(again.outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
  });

  it("enters Triage for a revision that was aborted in Triage, and answers the same when Adopt repeats", async () => {
    await revisedAtAcceptance();
    await expect(runTriage([NOTHING, { ...mapped("1.2", "Swipe 120px."), during: abortNow }])).rejects.toThrow();
    expect(await currentWorkItem(f)).toMatchObject({ state: "aborted", stoppedIn: "reviewing" });

    expect(entered(await resume())).toMatchObject({ entry: "revise", workItem: { state: "reviewing" } });
    expect(entered(await adopt(base(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION }))).toMatchObject({ entry: "revise", workItem: { state: "reviewing" } });

    // The revision of the specs that succeeded is not repeated.
    expect((await runTriage([mapped("1.2", "Swipe 120px.")])).calls.map((call) => call.role)).toEqual(["reviewer"]);
  });

  it("enters Triage for a mapping that was never applied, which reopens its tasks with no session", async () => {
    await revisedAtAcceptance();
    const createComment = f.forge.comment.bind(f.forge);
    f.forge.comment = () => Promise.reject(new Error("the task died"));
    await expect(runTriage([TO_120, mapped("1.2", "Swipe 120px.")])).rejects.toThrow("the task died");
    f.forge.comment = createComment;
    expect((await currentWorkItem(f)).state).toBe("reviewing");
    await abortNow();

    expect(entered(await resume("keep it smooth"))).toMatchObject({ entry: "revise", tasks: [], workItem: { state: "reviewing" } });
    expect(f.forge.comments.at(-1)?.body).toContain("is mapped onto the plan already");

    const { outcome, calls } = await runTriage([]);
    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    expect(calls).toEqual([]);
    expect((await nextBuild("1.2")).ownerGuidance).toBe("keep it smooth");
  });

  it("comes before the fix round on an escalated review, which would need text", async () => {
    const workItem = await mappedByTheOldFactory();
    const r = builds.review([reviewed("changes-requested", [finding("blocker", "1.2", "code", "The spec says 80px.")]), classified("spec-ambiguity", "80px or 120px?")]);
    expect((await review(r.ctx, workItem)).kind).toBe("escalate");

    // This Adopt has no way to reopen a review's tasks: it reopens none.
    expect(entered(await resume())).toMatchObject({ entry: "revise", tasks: [], workItem: { state: "reviewing" } });
    expect(await pending()).toEqual([]);
  });

  it("does not enter Triage once acceptance was asked again, or the pull request is merged", async () => {
    const workItem = await mappedByTheOldFactory();
    await f.db.pool.query("UPDATE work_items SET state = 'aborted', stopped_in = 'qa' WHERE id = $1", [workItem.id]);
    const stopped = await currentWorkItem(f);
    expect((await resumeTarget(base(), stopped)).target?.entry).toBe("revise");

    const merged = vi.spyOn(f.forge, "findMergedPullRequest").mockResolvedValue({ number: 7, url: "https://github.com/x/y/pull/7", state: "closed", merged: true, mergeCommitSha: "1".repeat(40), headSha: "2".repeat(40), headRef: CHANGE_ID, baseRef: "master", head: CHANGE_ID, base: "master", title: "Import", body: "x" });
    expect((await resumeTarget(base(), stopped)).target?.entry).toBe("release");
    merged.mockRestore();

    await openApproval(f.db.pool, { workItemId: workItem.id, taskToken: "again", kind: "acceptance" });
    await closeApproval(f.db.pool, workItem.id, TARGET.owner, "aborted");
    expect((await resumeTarget(base(), stopped)).target?.entry).toBe("review");
  });
});
