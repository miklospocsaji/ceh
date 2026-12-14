/**
 * add-qa-explorer task 5.5: the QA fix round. A small change planned with PLAN3 is built and
 * approved by Review, its pull request is open and it holds `test`, while #13 waits for it. Then
 * QA's report fails a scenario of task 1.2, which CheckQA reopens, and Step and Review run the
 * fix round, with fake build and role runners, the real local ledger and a temp remote.
 */
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createWorkItem, environmentStatus, LedgerRecorder, listAttempts, listComments, listTasks, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { QaInput, type QaReport } from "@ceh/factory-artifacts";
import { FsStore } from "../../worker/src/store.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser } from "../src/approval.ts";
import { checkQa, QA_TRAILER, qaReopener } from "../src/check-qa.ts";
import { handleCommand, type CommandContext, type CommandOutcome } from "../src/commands/handle.ts";
import { adopt, type Adoption } from "../src/intake.ts";
import { openPr } from "../src/open-pr.ts";
import { qaMessagesKey, qaOutcomeKey, qaReportKey } from "../src/qa-io.ts";
import { openQaAttempt, qaAttempts } from "../src/qa-run.ts";
import { review, reviewReopener } from "../src/review.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { buildTask, classified, codeFor, currentWorkItem, useBuildHarness } from "./build-harness.ts";
import { FakeTaskTokens } from "./deploy-fixture.ts";
import { EXECUTION, FakeEcsTasks, FakeExecutions, NEW_EXECUTION } from "./fake-executions.ts";
import { createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { APPROVE, builtWorkItem, PLAN3 } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, git, ISSUE, PLAN, remoteHead, useWorkItemFixture } from "./work-item-fixture.ts";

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
  verdict: "issues",
  scenarios: SCENARIOS.flatMap((scenario) =>
    (["desktop", "mobile"] as const).map((viewport) => {
      const failed = scenario === BOOKS_SCENARIO && viewport === "mobile";
      return { scenario, viewport, status: failed ? ("fail" as const) : ("pass" as const), skipReason: null, steps: ["open the import page"], screenshots: [], note: failed ? "The book list is empty on mobile." : "" };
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
  const deployed = await setWorkItemState(f.db.pool, item.id, "qa", { from: "awaiting-test" });
  const base = {
    target: TARGET.name,
    changeId: CHANGE_ID,
    commit: remoteHead(f),
    web: TARGET.environments.test.web,
    issue: { number: ISSUE.number, title: ISSUE.title, body: ISSUE.body },
    proposal: "# Proposal\n",
    specs: [{ capability: "import", content: SCENARIOS.map((title) => `#### Scenario: ${title}\n`).join("\n") }],
    scenarios: SCENARIOS,
  };
  await openQaAttempt({ db: f.db.pool, store: store() }, deployed, base);
  await store().put(qaMessagesKey(CHANGE_ID, 1), "");
  await store().put(qaReportKey(CHANGE_ID, 1), JSON.stringify(REPORT));
  await store().put(qaOutcomeKey(CHANGE_ID, 1), JSON.stringify({ passed: true }));
  return currentWorkItem(f);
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

  /** Two QA reports labelled bug before the current one, as two QA fix rounds leave them. */
  async function twoEarlierRounds(item: WorkItemRow): Promise<void> {
    const [first] = await qaAttempts(f.db.pool, item.id);
    await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'succeeded', result = $2, classification = $3 WHERE id = $1", [
      first?.id,
      JSON.stringify(REPORT),
      JSON.stringify({ kind: "bug", evidence: "round 1" }),
    ]);
    const input = QaInput.parse(JSON.parse(await store().get(`qa/${CHANGE_ID}/1/input.json`)));
    const base = { target: input.target, changeId: input.changeId, commit: input.commit, web: input.web, issue: input.issue, proposal: input.proposal, specs: input.specs, scenarios: input.scenarios };
    for (const n of [2, 3]) {
      const opened = await openQaAttempt({ db: f.db.pool, store: store() }, item, base);
      if (n === 2) {
        await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'succeeded', result = $2, classification = $3 WHERE id = $1", [
          opened.id,
          JSON.stringify(REPORT),
          JSON.stringify({ kind: "bug", evidence: "round 2" }),
        ]);
      }
    }
    await f.db.pool.query("UPDATE work_items SET qa_rounds = 2 WHERE id = $1", [item.id]);
    await store().put(qaMessagesKey(CHANGE_ID, 3), "");
    await store().put(qaReportKey(CHANGE_ID, 3), JSON.stringify(REPORT));
    await store().put(qaOutcomeKey(CHANGE_ID, 3), JSON.stringify({ passed: true }));
  }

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
});
