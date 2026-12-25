// Fix rounds (add-reviewer task 4.5): Step, Design and Plan after a review reopened tasks, with a
// fake build runner, fake roles, the real local ledger and a temp remote.
import { LedgerRecorder, listTasks, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole } from "@ceh/factory-roles";
import { yamlLimits } from "@ceh/factory-roles/testing";
import { testTarget } from "@ceh/factory-target/testing";
import { describe, expect, it } from "vitest";
import { approved } from "../src/approval.ts";
import { design } from "../src/design.ts";
import { changeFileReader } from "../src/git.ts";
import { plan } from "../src/plan.ts";
import { review } from "../src/review.ts";
import { buildTask, classified, codeFor, currentWorkItem, SOURCE, TEST_FILE, testsFor, useBuildHarness } from "./build-harness.ts";
import type { FakeBuildStep } from "./fake-build-runner.ts";
import { createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { APPROVE, buildsOf, builtWorkItem as builtFixture, finding, PLAN3, reviewed } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, git, PLAN, planPaths, planStep, proposedWorkItem, TASKS_MD, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const f = useWorkItemFixture("review_fix");
const builds = useBuildHarness(f);

const builtWorkItem = (): Promise<WorkItemRow> => builtFixture(f, builds);
const BOOKS = PLAN.tasks[1] ?? PLAN3.tasks[1];
if (BOOKS === undefined) throw new Error("no task 1.2");

/** A fix round's test author: the task's source files exist, so it rewrites its test file only. */
const testsOnly = (test: string, source: string, scenario: string): FakeBuildStep => {
  const step = testsFor(test, source, scenario);
  return { files: { [test]: step.files?.[test] ?? "" } };
};

async function runReview(steps: FakeStep[]) {
  const r = builds.review(steps);
  return { outcome: await review(r.ctx, await currentWorkItem(f)), calls: r.calls };
}

const tasksMdIds = (): string[] =>
  git(f.remote, "show", `refs/heads/${CHANGE_ID}:${CHANGE}/tasks.md`)
    .split("\n")
    .flatMap((line) => /^- \[[ x]\] (\d+\.\d+) /.exec(line)?.[1] ?? []);

describe("fix rounds", { timeout: 120_000 }, () => {
  it("Scenario: Bug finding reopens its task", async () => {
    await builtWorkItem();
    const major = finding("major", "1.2", "code", "Books without a title are dropped.");
    const fix = await runReview([reviewed("changes-requested", [major]), classified("bug", "Fixable in task 1.2.")]);
    expect(fix.outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });

    // The implementer runs for 1.2 with the finding, in the fix-round form of the build; no other task is rebuilt.
    const h = builds.create([codeFor(BOOKS.files[0] ?? "")]);
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect(h.build.calls.map((call) => [call.taskId, call.next.role])).toEqual([["1.2", "implementer"]]);
    expect(h.build.calls[0]?.input.reviewFindings).toEqual([major]);
    expect(h.build.calls[0]?.input.fixRound).toBe(true);

    // Review runs again once 1.2 is done, and only once.
    const again = await runReview([APPROVE]);
    expect(again.outcome.kind).toBe("approve");
    expect(again.calls.map((call) => call.role)).toEqual(["reviewer"]);
  });

  it("Scenario: Fix round findings reach the implementer", async () => {
    // The Step side: the build input of task 1.2 holds its own finding, not 2.1's. factory-build puts it in the prompt (build.test.ts).
    await builtWorkItem();
    const mine = finding("major", "1.2", "code", "Books without a title are dropped.");
    const other = finding("major", "2.1", "code", "The report counts skipped lookups.");
    await runReview([reviewed("changes-requested", [mine, other]), classified("bug", "Fixable.")]);

    const h = builds.create([codeFor(BOOKS.files[0] ?? "")]);
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect(h.build.calls[0]?.next.role).toBe("implementer");
    expect(h.build.calls[0]?.input.reviewFindings).toEqual([mine]);
  });

  it("Scenario: Test finding sends the test author first", async () => {
    await builtWorkItem();
    const test = finding("blocker", "1.1", "test", "The test asserts nothing.");
    const code = finding("major", "1.1", "code", "Lookups of deleted books are kept.");
    await runReview([reviewed("changes-requested", [test, code]), classified("bug", "Fixable in task 1.1.")]);

    const h = builds.create([testsOnly(TEST_FILE, SOURCE, "Lookups are imported"), codeFor(SOURCE)]);
    expect((await buildTask(f, h, "1.1")).at(-1)?.kind).toBe("done");

    expect(h.build.calls.map((call) => call.next.role)).toEqual(["test-author", "implementer"]);
    for (const call of h.build.calls) {
      expect(call.input.reviewFindings).toEqual([test, code]);
      expect(call.input.fixRound).toBe(true);
    }
  });

  it("gives the last task the findings with no task, and counts its retries from the reopening", async () => {
    await builtWorkItem();
    const none = finding("major", null, "code", "The import is not logged.");
    await runReview([reviewed("changes-requested", [none, finding("major", "1.1")]), classified("bug", "Fixable.")]);

    const h = builds.create([codeFor("app/domain/src/report.ts")]);
    expect((await buildTask(f, h, "2.1")).at(-1)?.kind).toBe("done");
    expect(h.build.calls[0]?.input.reviewFindings).toEqual([none]);
    // A first attempt after the reopening: no evidence from before it.
    expect(h.build.calls[0]?.input.evidence).toBeUndefined();
  });

  it("Scenario: Fix round adds no task", async () => {
    const workItem = await builtWorkItem();
    const before = (await listTasks(f.db.pool, workItem.id)).map((task) => task.taskId);
    expect(tasksMdIds()).toEqual(before);

    const { outcome } = await runReview([reviewed("changes-requested", [finding("major", "1.2"), finding("major", "2.1")]), classified("bug", "Fixable.")]);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2", "2.1"] });
    expect((await listTasks(f.db.pool, workItem.id)).map((task) => task.taskId)).toEqual(before);
    expect(tasksMdIds()).toEqual(before);
  });

  it("Scenario: Review design flaw re-plans the reopened tasks", async () => {
    // A medium change, designed, planned and built.
    const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
    const routed = await approved({ ...ctx, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, await proposedWorkItem(f, "medium"));
    if (routed.kind !== "advance") throw new Error("approved did not advance");
    const architect = await loadRole("architect", TARGET);
    const designReviewer = await loadRole("design-reviewer", TARGET);
    const planner = await loadRole("planner", TARGET);
    const DESIGN_RESULT = { summary: "Parse vocab.db.", contracts: [], adrNeeded: [], openQuestions: [] };
    const architectStep = (text: string): FakeStep => ({ files: { "design.md": `# Design\n\n## Overview\n\n${text}\n` }, result: DESIGN_RESULT });
    const designApprove: FakeStep = { result: { verdict: "approve", findings: [] } };
    const designCtx = (runRole: ReturnType<typeof createFakeRoleRunner>["runRole"]) => ({ ...ctx, runRole, architect, designReviewer, store: f.store, cloneUrl: f.remote, repo: f.repo, home: f.home, committer: BOT });
    const planCtx = (runRole: ReturnType<typeof createFakeRoleRunner>["runRole"]) => ({ ...ctx, runRole, planner, repo: f.repo, home: f.home, committer: BOT });
    const first = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [architectStep("Parse with node:sqlite."), designApprove]);
    expect((await design(designCtx(first.runRole), routed.workItem)).kind).toBe("advance");
    const planner1 = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [planStep()]);
    expect((await plan({ ...planCtx(planner1.runRole), planPaths: await planPaths() }, await currentWorkItem(f))).kind).toBe("advance");
    const h = builds.create(PLAN.tasks.flatMap(buildsOf));
    for (const task of PLAN.tasks) expect((await buildTask(f, h, task.id)).at(-1)?.kind).toBe("done");

    // The review finds a flaw in the design for 1.2.
    const flaw = finding("major", "1.2", "code", "Books are parsed per lookup, so the design needs a books table first.");
    const { outcome } = await runReview([reviewed("changes-requested", [flaw]), classified("design-flaw", "Every fix in 1.2 needs the design to change.")]);
    expect(outcome).toMatchObject({ kind: "design-flaw", workItem: { state: "design", designFlaws: 1 } });
    expect(git(f.remote, "show", `refs/heads/${CHANGE_ID}:${CHANGE}/tasks.md`)).toContain("- [ ] 1.2 Parse the books");

    // The architect gets the findings as evidence; the design reviewer and the planner follow.
    const second = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [architectStep("Parse the books table first."), designApprove]);
    expect(await design(designCtx(second.runRole), await currentWorkItem(f))).toMatchObject({ kind: "advance", route: "plan" });
    expect(second.calls.map((call) => call.role)).toEqual(["architect", "design-reviewer"]);
    expect(second.calls[0]?.evidence?.reason).toBe("design-flaw");
    expect(second.calls[0]?.evidence?.evidence).toContain(flaw.summary);
    const replanned = TASKS_MD.replace("- [ ] 1.1", "- [x] 1.1");
    const planner2 = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [planStep(replanned)]);
    const planned = await plan({ ...planCtx(planner2.runRole), planPaths: await planPaths() }, await currentWorkItem(f));
    expect(planned).toMatchObject({ kind: "advance", tasks: ["1.2"] });

    // 1.1 stays done; the re-planned 1.2 starts with the test author; Review runs once it is done.
    const rebuild = builds.create([testsOnly(BOOKS.tests[0] ?? "", BOOKS.files[0] ?? "", "Books are imported"), codeFor(BOOKS.files[0] ?? "")]);
    expect((await buildTask(f, rebuild, "1.2")).at(-1)?.kind).toBe("done");
    expect(rebuild.build.calls.map((call) => [call.taskId, call.next.role])).toEqual([
      ["1.2", "test-author"],
      ["1.2", "implementer"],
    ]);
    expect((await listTasks(f.db.pool, (await currentWorkItem(f)).id)).map((task) => [task.taskId, task.status])).toEqual([
      ["1.1", "done"],
      ["1.2", "done"],
    ]);
    const again = await runReview([APPROVE]);
    expect(again.outcome.kind).toBe("approve");
  });

  it("Scenario: Review design flaw counts toward the design-flaw limit", async () => {
    const workItem = await builtWorkItem();
    await f.db.pool.query("UPDATE work_items SET design_flaws = 2 WHERE id = $1", [workItem.id]);
    const comments = f.forge.comments.length;

    const { outcome } = await runReview([reviewed("changes-requested", [finding("major", "1.2")]), classified("design-flaw", "The design is wrong.")]);

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing", designFlaws: 2 });
    expect(f.forge.comments).toHaveLength(comments + 1);
    expect((await listTasks(f.db.pool, workItem.id)).every((task) => task.status === "done")).toBe(true);
  });

  it("Scenario: Build escalation names the implementer's budget", async () => {
    await builtWorkItem();
    await runReview([reviewed("changes-requested", [finding("major", "1.2")]), classified("bug", "Fixable.")]);
    const onBudget = { outcome: "failed", reason: "budget" } as const;
    const h = builds.create([onBudget, onBudget, onBudget]);
    const comments = f.forge.comments.length;

    expect((await buildTask(f, h, "1.2")).at(-1)).toMatchObject({ kind: "escalate" });

    expect(h.build.calls.map((call) => call.next.role)).toEqual(["implementer", "implementer", "implementer"]);
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    const { maxBudgetUsd } = yamlLimits("implementer.yaml");
    for (const text of ["`implementer`", "`maxBudgetUsd`", `$${maxBudgetUsd.toFixed(2)}`, "`factory/roles/implementer.yaml`"]) expect(body, text).toContain(text);
  });

  it("names a planner stopped on its turn cap when Plan escalates", async () => {
    const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
    const routed = await approved({ ...ctx, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, await proposedWorkItem(f, "small"));
    if (routed.kind !== "advance") throw new Error("approved did not advance");
    const turns: FakeStep = { fail: new AttemptFailed("max-turns", "error_max_turns") };
    const planner = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [turns, turns, turns]);
    const planned = await plan({ ...ctx, runRole: planner.runRole, planner: await loadRole("planner", TARGET), planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT }, routed.workItem);
    expect(planned.kind).toBe("escalate");
    const body = f.forge.comments.at(-1)?.body ?? "";
    for (const text of ["`planner`", "`maxTurns`", String(yamlLimits("planner.yaml").maxTurns), "`factory/roles/planner.yaml`"]) expect(body, text).toContain(text);
  });
});
