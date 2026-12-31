/**
 * add-qa-explorer task 5.5 and add-qa-skip-check task 5.1: the QA fix round, and resuming a work
 * item stopped in QA, also one whose QA attempts have the older format. A small change planned with PLAN3 is built and
 * approved by Review, its pull request is open and it holds `test`, while #13 waits for it. Then
 * QA's report fails a scenario of task 1.2, which CheckQA reopens, and Step and Review run the
 * fix round, with fake build and role runners, the real local ledger and a temp remote.
 */
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { closeAttempt, createWorkItem, environmentStatus, LedgerRecorder, listAttempts, listComments, listTasks, openAttempt, setAttemptClassification, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { DeployInput, QaInput, type QaOutcome, type QaReport } from "@ceh/factory-artifacts";
import { FsStore } from "../../worker/src/store.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser } from "../src/approval.ts";
import { checkQa, QA_TRAILER, qaReopener } from "../src/check-qa.ts";
import { checkTest } from "../src/check-test.ts";
import { handleCommand, type CommandContext, type CommandOutcome } from "../src/commands/handle.ts";
import { deployInputKey, deployNumberOf, deployOutcomeKey, synthOutcomeKey } from "../src/deploy-io.ts";
import { adopt, type Adoption } from "../src/intake.ts";
import { openPr } from "../src/open-pr.ts";
import { openDeployAttempt, prepareTest } from "../src/prepare-test.ts";
import { renderPullRequestBody } from "../src/pr-body.ts";
import { qaAttemptPrefix, qaInputKey, qaMessagesKey, qaOutcomeKey, qaReportKey } from "../src/qa-io.ts";
import { planQa } from "../src/qa-plan.ts";
import { openQaAttempt, QA_ROLE, qaAttempts } from "../src/qa-run.ts";
import { review, reviewReopener } from "../src/review.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { buildTask, classified, codeFor, currentWorkItem, useBuildHarness } from "./build-harness.ts";
import { FakeTaskTokens } from "./deploy-fixture.ts";
import { EXECUTION, FakeEcsTasks, FakeExecutions, NEW_EXECUTION } from "./fake-executions.ts";
import { createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { APPROVE, builtWorkItem, ownerPush, PLAN3 } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, git, ISSUE, PLAN, remoteHead, SPEC, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const f = useWorkItemFixture("qa_fix");
const builds = useBuildHarness(f);
const BOOKS = PLAN.tasks[1];
if (BOOKS === undefined) throw new Error("no task 1.2");
const BOOKS_SCENARIO = BOOKS.scenarios[0] ?? "";
const SCENARIOS = PLAN3.tasks.flatMap((task) => task.scenarios);

let classifier: Role;
let qaExplorer: Role;
let roles: { proposalAuthor: Role; architect: Role };
beforeAll(async () => {
  classifier = await loadRole("failure-classifier", TARGET);
  qaExplorer = await loadRole("qa-explorer", TARGET);
  roles = { proposalAuthor: await loadRole("proposal-author", TARGET), architect: await loadRole("architect", TARGET) };
});

let tokens: FakeTaskTokens;
const store = (): FsStore => builds.store() as FsStore;
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const queued = async () => (await status()).queue.map((entry) => entry.issueNumber);

/** The QA report: the books scenario fails on mobile, with one major finding on it. */
const REPORT: QaReport = {
  scenarios: SCENARIOS.flatMap((scenario) =>
    (["desktop", "mobile"] as const).map((viewport) => {
      const failed = scenario === BOOKS_SCENARIO && viewport === "mobile";
      return { scenario, viewport, status: failed ? ("fail" as const) : ("pass" as const), skipReason: null, steps: ["open the import page"], screenshots: [], note: failed ? "The book list is empty on mobile." : "Seen" };
    }),
  ),
  findings: [{ severity: "major", location: "/import on mobile", summary: "Books are not listed after the import.", scenario: BOOKS_SCENARIO }],
};

/**
 * The work item of ISSUE, built, approved by Review, its pull request open and holding `test`,
 * then in `qa` with QA attempt 1 run and reported; #13 waits for `test`.
 */
async function inQa(): Promise<WorkItemRow> {
  tokens = new FakeTaskTokens();
  await builtWorkItem(f, builds);
  const r = builds.review([APPROVE]);
  expect((await review(r.ctx, await currentWorkItem(f))).kind).toBe("approve");
  const approvedItem = await currentWorkItem(f);
  const item = await setWorkItemState(f.db.pool, approvedItem.id, "pr-open", { from: approvedItem.state });
  const pr = await f.forge.openPullRequest({ head: CHANGE_ID, base: "master", title: ISSUE.title, body: "" });
  f.forge.addIssue({ number: pr.number, title: pr.title });
  await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [item.id, EXECUTION]);
  const lock = { db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: tokens };
  expect((await acquireTestState(lock, item, "token-12")).kind).toBe("held");

  f.forge.addIssue({ number: 13, title: "Another change" });
  const other = await createWorkItem(f.db.pool, { repository: TARGET.repository, issueNumber: 13, changeId: "add-another-change", branch: "add-another-change", state: "pr-open" });
  expect((await acquireTestState(lock, other, "token-13")).kind).toBe("waiting");

  // Deployed and smoke-checked: CheckTest opens QA attempt 1.
  await startRun(await setWorkItemState(f.db.pool, item.id, "qa", { from: "awaiting-test" }));
  await leave(1, REPORT);
  return currentWorkItem(f);
}

/** A deploy to `test` that passed, and the first attempt of its QA run, with both scenarios to check. */
async function startRun(item: WorkItemRow): Promise<void> {
  const deploy = await openDeployAttempt({ db: f.db.pool }, item);
  await closeAttempt(f.db.pool, deploy.id, { outcome: "succeeded", result: { commit: remoteHead(f) } });
  const specs = [{ capability: "vocab-import", content: SPEC }];
  await openQaAttempt({ db: f.db.pool, store: store() }, item, {
    target: TARGET.name,
    changeId: CHANGE_ID,
    commit: remoteHead(f),
    web: TARGET.environments.test.web,
    issue: { number: ISSUE.number, title: ISSUE.title, body: ISSUE.body },
    proposal: "# Proposal\n",
    specs,
    ...planQa({ specs, tests: new Map(), isBrowserTest: () => true, viewports: TARGET.qa.viewports, batchSize: 10 }),
  });
}

/** What the QA task leaves for attempt `n`: a report, or a failed session's reason. */
async function leave(n: number, left: QaReport | NonNullable<QaOutcome["reason"]>): Promise<void> {
  const failed = typeof left === "string";
  await store().put(qaMessagesKey(CHANGE_ID, n), "");
  if (!failed) await store().put(qaReportKey(CHANGE_ID, n), JSON.stringify(left));
  await store().put(qaOutcomeKey(CHANGE_ID, n), JSON.stringify(failed ? { passed: false, reason: left, detail: `The session ended with ${left}.` } : { passed: true }));
}

async function runCheckQa(steps: FakeStep[]) {
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  const repo = mkdtempSync(join(f.root, "check-qa-"));
  git(f.root, "clone", "--quiet", f.remote, repo);
  return checkQa(
    {
      db: f.db.pool,
      forge: f.forge,
      target: TARGET,
      store: store(),
      taskTokens: tokens,
      runRole: fake.runRole,
      classifier,
      qaExplorer,
      home: f.home,
      repo,
      evidenceUrl: "https://d1234abcd.cloudfront.net",
      committer: BOT,
    },
    await currentWorkItem(f),
  );
}

const ticks = (): Record<string, boolean> =>
  Object.fromEntries<boolean>(
    git(f.remote, "show", `refs/heads/${CHANGE_ID}:${CHANGE}/tasks.md`)
      .split("\n")
      .flatMap((line) => {
        const match = /^- \[([ x])\] (\d+\.\d+) /.exec(line);
        return match === null ? [] : [[match[2] ?? "", match[1] === "x"] as const];
      }),
  );

describe("the QA fix round (task 5.5)", { timeout: 120_000 }, () => {
  it("Scenario: Failed scenario reopens its task", async () => {
    await inQa();
    const before = remoteHead(f);
    const earlier = f.forge.comments.length;

    const outcome = await runCheckQa([classified("bug", "The books import drops the list on small screens.")]);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });
    // One bot commit unticks 1.2 only, with the QA attempt in its trailer.
    const [qa] = await qaAttempts(f.db.pool, (await currentWorkItem(f)).id);
    expect(git(f.remote, "rev-list", "--count", `${before}..refs/heads/${CHANGE_ID}`)).toBe("1");
    expect(git(f.remote, "log", "-1", "--format=%an%n%B", `refs/heads/${CHANGE_ID}`)).toContain(`${QA_TRAILER}: ${qa?.id ?? ""}`);
    expect(git(f.remote, "log", "-1", "--format=%an", `refs/heads/${CHANGE_ID}`)).toBe(BOT.name);
    expect(ticks()).toEqual({ "1.1": true, "1.2": false, "2.1": true });
    const tasks = await listTasks(f.db.pool, (await currentWorkItem(f)).id);
    expect(tasks.map((task) => [task.taskId, task.status, task.reopenedBy])).toEqual([
      ["1.1", "done", null],
      ["1.2", "pending", qa?.id],
      ["2.1", "done", null],
    ]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "build", qaRounds: 1 });
    const comments = f.forge.comments.slice(earlier).filter((comment) => comment.issueNumber === ISSUE.number);
    expect(comments).toHaveLength(1);
    for (const text of [`${BOOKS_SCENARIO} on \`mobile\`: fail`, "`bug`", "Reopened tasks: 1.2", "The books import drops the list on small screens."]) expect(comments[0]?.body).toContain(text);
  });

  it("Scenario: Test defect on a QA report counts as a bug", async () => {
    await inQa();

    const outcome = await runCheckQa([classified("test-defect", "The books test asserts the wrong list.")]);

    expect(outcome).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { state: "build", qaRounds: 1 } });
    const [qa] = await qaAttempts(f.db.pool, (await currentWorkItem(f)).id);
    const label = qa?.classification as { kind: string; evidence: string };
    expect(label.kind).toBe("bug");
    expect(label.evidence).toContain("`test-defect`");
    expect(label.evidence).toContain("The books test asserts the wrong list.");
  });

  it("Scenario: QA fix round keeps test", async () => {
    const item = await inQa();
    expect((await runCheckQa([classified("bug", "Fixable in 1.2.")])).kind).toBe("fix-round");
    expect((await status()).holder?.issueNumber).toBe(item.issueNumber);

    // The implementer rebuilds 1.2 with QA's findings for it, against its committed tests.
    const h = builds.create([codeFor(BOOKS.files[0] ?? "")], [], { taskTokens: tokens });
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect(h.build.calls.map((call) => [call.taskId, call.next.role])).toEqual([["1.2", "implementer"]]);
    expect(h.build.calls[0]?.input.fixRound).toBe(true);
    expect(h.build.calls[0]?.input.reviewFindings).toBeUndefined();
    expect(h.build.calls[0]?.input.qaFindings).toEqual({
      scenarios: [{ scenario: BOOKS_SCENARIO, viewport: "mobile", status: "fail", note: "The book list is empty on mobile." }],
      findings: REPORT.findings,
    });
    expect((await status()).holder?.issueNumber).toBe(item.issueNumber);

    // Review runs on the new head; #12 still holds test.
    const r = builds.review([APPROVE], { taskTokens: tokens });
    expect((await review(r.ctx, await currentWorkItem(f))).kind).toBe("approve");
    expect((await status()).holder?.issueNumber).toBe(item.issueNumber);

    // OpenPullRequest reuses the pull request; AcquireTest goes through at once, and #13 still waits.
    const reopened = await setWorkItemState(f.db.pool, item.id, "pr-open", { from: (await currentWorkItem(f)).state });
    expect((await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: tokens }, reopened, "token-12-again")).kind).toBe("held");
    expect(tokens.successes.map((success) => success.taskToken)).toContain("token-12-again");
    expect(await queued()).toEqual([13]);
    expect(f.forge.comments.filter((comment) => comment.issueNumber === ISSUE.number && /waits for the `test` environment/.test(comment.body))).toEqual([]);
  });

  it("Scenario: Escalation in a QA fix round frees test", async () => {
    await inQa();
    expect((await runCheckQa([classified("bug", "Fixable in 1.2.")])).kind).toBe("fix-round");
    const failed = { outcome: "failed" as const, reason: "green" as const, output: "FAIL app/domain/test/books.test.ts" };
    const h = builds.create([failed, failed, failed], [classified("bug", "Still broken."), classified("bug", "Still broken."), classified("bug", "Still broken.")], { taskTokens: tokens });

    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("escalate");

    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "build" });
    expect((await status()).holder?.issueNumber).toBe(13);
    expect(tokens.successes.map((success) => success.taskToken)).toContain("token-13");
  });

  it("an escalation with no task tokens refuses to leave test held", async () => {
    await inQa();
    expect((await runCheckQa([classified("bug", "Fixable in 1.2.")])).kind).toBe("fix-round");
    const failed = { outcome: "failed" as const, reason: "green" as const, output: "FAIL" };
    const h = builds.create([failed, failed, failed], [classified("bug", "x"), classified("bug", "x"), classified("bug", "x")]);
    await expect(buildTask(f, h, "1.2")).rejects.toThrow(/holds or waits for an environment/);
    // Nothing is said or changed: the task fails, and its retry escalates with the tokens.
    expect((await currentWorkItem(f)).state).toBe("build");
    expect((await status()).holder?.issueNumber).toBe(ISSUE.number);
    expect(f.forge.comments.filter((comment) => /escalated/.test(comment.body))).toEqual([]);
  });
});

describe("resuming in and after QA (task 6.2)", { timeout: 120_000 }, () => {
  const GUIDANCE = "the book list must also show on a 320 px screen";
  let executions: FakeExecutions;

  function commandContext(): CommandContext {
    const base = { db: f.db.pool, forge: f.forge, target: TARGET };
    return {
      ...base,
      approve: cloudApprover({ ...base, taskTokens: tokens }),
      revise: cloudReviser({ ...base, taskTokens: tokens }),
      question: { runRole: () => Promise.reject(new Error("no session")), proposalAuthor: roles.proposalAuthor, architect: roles.architect },
      executions,
      ecsTasks: new FakeEcsTasks(),
      taskTokens: tokens,
    };
  }

  async function owner(body: string): Promise<CommandOutcome> {
    const { id } = f.forge.addComment({ issueNumber: ISSUE.number, author: TARGET.owner, body });
    return handleCommand(commandContext(), ISSUE.number, id);
  }

  const adoptContext = () => ({
    db: f.db.pool,
    forge: f.forge,
    target: TARGET,
    reopenReview: reviewReopener({ repo: f.repo, home: f.home, committer: BOT }),
    reopenQa: qaReopener({ repo: f.repo, home: f.home, committer: BOT }),
  });

  /** `/resume` once the execution has ended, then Adopt in the new execution. */
  async function resume(text = ""): Promise<Extract<Adoption, { kind: "entered" }>> {
    executions.statuses.set(EXECUTION, "FAILED");
    expect((await owner(`/resume ${text}`.trim())).outcome).toBe("applied");
    const adoption = await adopt(adoptContext(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION });
    if (adoption.kind !== "entered") throw new Error(`not adopted: ${adoption.reason}`);
    return adoption;
  }

  /** Two QA runs labelled bug before the current one, as two QA fix rounds leave them; the current one is attempt 3. */
  async function twoEarlierRounds(item: WorkItemRow): Promise<void> {
    for (const n of [1, 2]) {
      if (n === 2) await leave(n, REPORT);
      expect((await runCheckQa([classified("bug", `round ${String(n)}`)])).kind).toBe("fix-round");
      await rebuilt(item);
    }
    await leave(3, REPORT);
  }

  /** The fix round's build and review, told short, and the next deploy with its QA run. */
  const rebuilt = async (item: WorkItemRow): Promise<void> => {
    const h = builds.create([codeFor(BOOKS.files[0] ?? "")], [], { taskTokens: tokens });
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    await startRun(await setWorkItemState(f.db.pool, item.id, "qa", { from: "build" }));
  };

  it("Scenario: Resume after an abort in QA deploys again", async () => {
    executions = new FakeExecutions();
    await inQa();
    expect((await owner("/abort")).outcome).toBe("applied");
    expect(await currentWorkItem(f)).toMatchObject({ state: "aborted", stoppedIn: "qa" });
    expect((await status()).holder?.issueNumber).toBe(13);
    // #13's change is merged meanwhile, which frees test.
    await f.db.pool.query("UPDATE environments SET holder = NULL, held_since = NULL WHERE holder = (SELECT id FROM work_items WHERE issue_number = 13)");

    const adoption = await resume();

    expect(adoption).toMatchObject({ entry: "review", tasks: [], workItem: { state: "reviewing", stoppedIn: null } });
    // Review reuses the approval of the unchanged head: no reviewer runs.
    const r = builds.review([]);
    expect((await review(r.ctx, await currentWorkItem(f))).kind).toBe("approve");
    expect(r.calls).toEqual([]);
    // The open pull request is reused, and test is taken again for the deploy.
    expect(await openPr({ db: f.db.pool, forge: f.forge, target: TARGET, store: store() }, await currentWorkItem(f))).toMatchObject({ workItem: { state: "pr-open" } });
    expect(f.forge.pullRequests).toHaveLength(1);
    expect((await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: tokens }, await currentWorkItem(f), "token-12-resumed")).kind).toBe("held");
  });

  it("Scenario: Resume after a QA escalation starts a fix round", async () => {
    executions = new FakeExecutions();
    const item = await inQa();
    await twoEarlierRounds(item);
    expect((await runCheckQa([classified("bug", "Still cut off.")])).kind).toBe("escalate");
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "qa", qaRounds: 3 });
    expect(ticks()["1.2"]).toBe(true);

    const adoption = await resume(GUIDANCE);

    expect(adoption).toMatchObject({ entry: "build", tasks: ["1.2"], workItem: { state: "build", qaRounds: 0 } });
    expect(ticks()).toEqual({ "1.1": true, "1.2": false, "2.1": true });
    const third = (await qaAttempts(f.db.pool, item.id)).at(-1);
    expect(git(f.remote, "log", "-1", "--format=%B", `refs/heads/${CHANGE_ID}`)).toContain(`${QA_TRAILER}: ${third?.id ?? ""}`);
    // The first build role for 1.2 gets the guidance and the report's findings for it.
    const h = builds.create([codeFor(BOOKS.files[0] ?? "")], [], { taskTokens: tokens });
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect(h.build.calls.map((call) => call.next.role)).toEqual(["implementer"]);
    expect(h.build.calls[0]?.input.ownerGuidance).toBe(GUIDANCE);
    expect(h.build.calls[0]?.input.qaFindings?.scenarios.map((entry) => `${entry.scenario} ${entry.viewport}`)).toEqual([`${BOOKS_SCENARIO} mobile`]);
    const resumeComment = (await listComments(f.db.pool, item.id)).find((comment) => comment.verb === "resume");
    expect((await listAttempts(f.db.pool, item.id)).filter((attempt) => attempt.role === "implementer").at(-1)?.commentIds).toEqual([resumeComment?.id]);
  });

  it("Scenario: Resume after a QA escalation needs guidance", async () => {
    executions = new FakeExecutions();
    await inQa();
    expect((await runCheckQa([classified("spec-ambiguity", "Which list holds the books?")])).kind).toBe("escalate");
    executions.statuses.set(EXECUTION, "FAILED");

    const outcome = await owner("/resume");

    expect(outcome.outcome).toBe("refused");
    expect(executions.starts).toEqual([]);
    const reply = f.forge.comments.filter((comment) => comment.issueNumber === ISSUE.number).at(-1)?.body ?? "";
    expect(reply).toContain("Re: `/resume`");
    expect(reply).toContain("QA's report");
    expect(reply).toContain("`/resume <what they should change>`");
  });

  it("resumes an escalation on a failed sign-in at Review, with no text", async () => {
    executions = new FakeExecutions();
    await inQa();
    await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'qa' WHERE issue_number = $1", [ISSUE.number]);
    await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'failed', failure_reason = 'login-failed' WHERE role = 'qa-explorer'");
    expect(await resume()).toMatchObject({ entry: "review", workItem: { state: "reviewing" } });
  });

  it("resumes as a fix round on a run whose last session failed: an earlier attempt carries its report", async () => {
    executions = new FakeExecutions();
    const item = await inQa();
    // The first session leaves a check open, so the run goes on, and three sessions fail in a row.
    await leave(1, { ...REPORT, scenarios: REPORT.scenarios.slice(1) });
    for (const n of [2, 3, 4]) {
      expect((await runCheckQa([])).kind).toBe("retry");
      await leave(n, "error");
    }
    expect((await runCheckQa([classified("spec-ambiguity", "Which list holds the books?")])).kind).toBe("escalate");
    const rows = await qaAttempts(f.db.pool, item.id);
    expect(rows.map((row) => row.outcome)).toEqual(["succeeded", "failed", "failed", "failed"]);
    executions.statuses.set(EXECUTION, "FAILED");
    expect((await owner("/resume")).outcome).toBe("refused");

    expect(await resume(GUIDANCE)).toMatchObject({ entry: "build", tasks: ["1.2"] });

    expect((await listTasks(f.db.pool, item.id)).find((task) => task.taskId === "1.2")?.reopenedBy).toBe(rows[0]?.id);
    const h = builds.create([codeFor(BOOKS.files[0] ?? "")], [], { taskTokens: tokens });
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect(h.build.calls[0]?.input.qaFindings?.scenarios).toMatchObject([{ scenario: BOOKS_SCENARIO, viewport: "mobile" }]);
  });

  it("resumes at Review, with no text, when the run ended with no verdict, whatever an earlier run was labelled", async () => {
    executions = new FakeExecutions();
    const item = await inQa();
    await twoEarlierRounds(item);
    // The third run is over the round limit, and its fix round is deployed again.
    expect((await runCheckQa([classified("bug", "Still cut off.")])).kind).toBe("escalate");
    await f.db.pool.query("UPDATE work_items SET state = 'qa', stopped_in = NULL WHERE id = $1", [item.id]);
    await f.db.pool.query("UPDATE environments SET holder = $1, held_since = now() WHERE name = $2", [item.id, TEST_ENVIRONMENT]);
    await startRun(await currentWorkItem(f));
    for (const n of [4, 5, 6]) {
      await leave(n, "error");
      expect((await runCheckQa([])).kind).toBe(n === 6 ? "escalate" : "retry");
    }
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "qa", qaRounds: 3 });

    expect(await resume()).toMatchObject({ entry: "review", tasks: [], workItem: { state: "reviewing" } });
    expect((await listTasks(f.db.pool, item.id)).every((task) => task.status === "done")).toBe(true);
  });

  /** #53 of vocab as it stopped: QA attempts 1 to 5 of the older format, in their files and results, the last one failed. */
  async function olderFormat(): Promise<WorkItemRow> {
    const item = await inQa();
    const old = { verdict: "issues", ...REPORT };
    const oldInput = { target: TARGET.name, changeId: CHANGE_ID, commit: remoteHead(f), web: TARGET.environments.test.web, proposal: "# Proposal\n", scenarios: SCENARIOS };
    for (const n of [1, 2, 3, 4, 5]) {
      const row = n === 1 ? (await qaAttempts(f.db.pool, item.id))[0] : await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: QA_ROLE, storePrefix: qaAttemptPrefix(CHANGE_ID, n) });
      if (row === undefined) throw new Error("no QA attempt");
      await store().put(qaInputKey(CHANGE_ID, n), JSON.stringify({ ...oldInput, attempt: n }));
      await store().put(qaReportKey(CHANGE_ID, n), JSON.stringify(old));
      if (n % 2 === 0) {
        await closeAttempt(f.db.pool, row.id, { outcome: "succeeded", result: old });
        await setAttemptClassification(f.db.pool, row.id, { kind: "bug", evidence: `round ${String(n / 2)}` });
      } else {
        await closeAttempt(f.db.pool, row.id, { outcome: "failed", failureReason: "invalid-result" });
      }
    }
    await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'qa', qa_rounds = 3 WHERE id = $1", [item.id]);
    await f.db.pool.query("UPDATE environments SET holder = NULL, held_since = NULL WHERE holder = $1", [item.id]);
    return currentWorkItem(f);
  }

  /** PrepareTest to CheckTest on the current head, as the cloud runs them. */
  async function deployToTest(): Promise<void> {
    const repo = mkdtempSync(join(f.root, "deploy-"));
    git(f.root, "clone", "--quiet", f.remote, repo);
    const ctx = { db: f.db.pool, forge: f.forge, target: TARGET, store: store(), taskTokens: tokens, home: f.home, repo };
    expect((await prepareTest({ ...ctx, committer: BOT, cloneUrl: f.remote }, await currentWorkItem(f))).kind).toBe("advance");
    const open = (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).find((attempt) => attempt.role === "deploy" && attempt.endedAt === null);
    if (open === undefined) throw new Error("no open deploy");
    const n = deployNumberOf(open);
    const { commit } = DeployInput.parse(JSON.parse(await store().get(deployInputKey(CHANGE_ID, n))));
    for (const key of [synthOutcomeKey, deployOutcomeKey]) await store().put(key(CHANGE_ID, n), JSON.stringify({ passed: true, log: "ok\n" }));
    const { runRole } = createFakeRoleRunner(new LedgerRecorder(f.db.pool), []);
    const fetch = () => Promise.resolve(Response.json({ commit }));
    expect((await checkTest({ ...ctx, runRole, classifier, fetch, now: () => 0, sleep: () => Promise.resolve() }, await currentWorkItem(f))).kind).toBe("deployed");
  }

  it("Scenario: Work item with old QA reports is resumed", async () => {
    executions = new FakeExecutions();
    const item = await olderFormat();
    // Its status and its pull request's body ignore the old reports.
    expect((await owner("/status")).outcome).toBe("applied");
    expect(f.forge.comments.at(-1)?.body).toContain("- QA: no QA report yet; 2 of 2 QA fix rounds used");
    expect(await renderPullRequestBody({ db: f.db.pool }, item)).toContain("QA rounds: 3. No QA report yet.");
    await f.db.pool.query("UPDATE environments SET holder = NULL, held_since = NULL");
    await f.db.pool.query("DELETE FROM environment_queue");
    // Web tests name both scenarios, so both are checked in the browser.
    ownerPush(f, "app/web/test/import.test.tsx", SCENARIOS.map((title) => `it("Scenario: ${title}", () => {});\n`).join(""));

    // No text is asked for, and it goes through Review and the test deploy.
    expect(await resume()).toMatchObject({ entry: "review", tasks: [], workItem: { state: "reviewing", qaRounds: 0 } });
    expect((await review(builds.review([APPROVE], { taskTokens: tokens }).ctx, await currentWorkItem(f))).kind).toBe("approve");
    await openPr({ db: f.db.pool, forge: f.forge, target: TARGET, store: store() }, await currentWorkItem(f));
    expect((await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: tokens }, await currentWorkItem(f), "token-53")).kind).toBe("held");
    await deployToTest();

    expect(await currentWorkItem(f)).toMatchObject({ state: "qa" });
    expect((await qaAttempts(f.db.pool, item.id)).map((row) => [row.storePrefix, row.outcome])).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => [qaAttemptPrefix(CHANGE_ID, n), n % 2 === 0 ? "succeeded" : "failed"]),
      [qaAttemptPrefix(CHANGE_ID, 6), null],
    ]);
    const input = QaInput.parse(JSON.parse(await store().get(qaInputKey(CHANGE_ID, 6))));
    expect(input.progress.checks.map((check) => [check.scenario, check.settled, check.status])).toEqual(SCENARIOS.flatMap((title) => [[title, false, null], [title, false, null]]));
    expect(input.progress.sessions).toEqual([]);

    // The new run's end is routed like any other: the old labels count for nothing.
    await leave(6, REPORT);
    expect(await runCheckQa([classified("bug", "Fixable in 1.2.")])).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { qaRounds: 1 } });
  });

  it("builds a task an older format's report reopened, with nothing of that report", async () => {
    executions = new FakeExecutions();
    await inQa();
    expect((await runCheckQa([classified("bug", "Fixable in 1.2.")])).kind).toBe("fix-round");
    await f.db.pool.query("UPDATE attempts SET result = $1 WHERE role = 'qa-explorer'", [JSON.stringify({ verdict: "issues", ...REPORT })]);
    const h = builds.create([codeFor(BOOKS.files[0] ?? "")], [], { taskTokens: tokens });
    expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
    expect(h.build.calls[0]?.input.qaFindings).toEqual({ scenarios: [], findings: [] });
  });
});
