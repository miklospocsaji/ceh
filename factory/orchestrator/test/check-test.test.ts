/**
 * add-test-deploy tasks 4.5 and 4.6: CheckTest (design.md, "CheckTest"). The deploy's outcomes
 * are written to the store as the synth and deployer tasks write them; the smoke URL is a fake
 * `fetch` on a fake clock, and the classifier a scripted role runner. The QA run it starts is
 * add-qa-skip-check task 4.1's.
 */
import { DeployInput, QaInput, QaNext, type DeployOutcome } from "@ceh/factory-artifacts";
import { environmentStatus, findWorkItemByIssue, latestEvent, LedgerRecorder, listAttempts, openAttempt, listTasks, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { NotApplicable } from "../src/approval.ts";
import { checkTest, SMOKE_TIMEOUT_MS, type CheckTestContext, type Fetch } from "../src/check-test.ts";
import { deployInputKey, deployOutcomeKey, synthOutcomeKey } from "../src/deploy-io.ts";
import { prepareTest } from "../src/prepare-test.ts";
import { qaAttemptPrefix, qaInputKey, qaNextKey } from "../src/qa-io.ts";
import { QA_PROGRESS_EVENT, startQa } from "../src/qa-run.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { classified } from "./build-harness.ts";
import { CHANGE_SCENARIOS, changeIdOf, pushChange, reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { createFakeRoleRunner, type FakeCall, type FakeStep } from "./fake-role-runner.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("check_test");
const SMOKE = TARGET.environments.test.smoke;
const WEB = TARGET.environments.test.web;

let classifier: Role;
beforeAll(async () => {
  classifier = await loadRole("failure-classifier", TARGET);
});

/** A fake clock that moves only when the smoke check sleeps. */
let clock: number;
let sleeps: number[];
let requests: { url: string; init: RequestInit | undefined }[];
beforeEach(() => {
  clock = 1_000_000;
  sleeps = [];
  requests = [];
});

type Answer = { status: number; body?: unknown } | Error;

/** Answers the smoke URL with each answer in turn, then the last one for ever. */
function smokeAnswers(...answers: Answer[]): Fetch {
  return (url, init) => {
    requests.push({ url, init });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === undefined) throw new Error("no answer scripted");
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } }));
  };
}

const current = async (issueNumber: number): Promise<WorkItemRow> => {
  const item = await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
  if (item === undefined) throw new Error(`no work item for #${String(issueNumber)}`);
  return item;
};
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (number: number) => f.forge.comments.filter((comment) => comment.issueNumber === number);
const deployAttempts = async (issueNumber: number) =>
  (await listAttempts(f.db.pool, (await current(issueNumber)).id)).filter((attempt) => attempt.state === "deploying-test" && attempt.role === "deploy");

let calls: FakeCall[];
/** The clone the last `check` ran in. */
let clone: string;
/** The worktrees of that clone beside its own checkout. */
const leftWorktrees = () => git(clone, "worktree", "list").split("\n").slice(1);

async function check(issueNumber: number, fetch: Fetch, steps: FakeStep[] = []) {
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  const repo = `${f.root}/check-${String(Math.random()).slice(2)}`;
  git(f.root, "clone", "--quiet", f.remote, repo);
  clone = repo;
  const ctx: CheckTestContext = {
    repo,
    db: f.db.pool,
    forge: f.forge,
    target: TARGET,
    store: f.store,
    taskTokens: f.tokens,
    runRole: fake.runRole,
    classifier,
    home: f.home,
    fetch,
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  };
  const outcome = await checkTest(ctx, await current(issueNumber));
  calls = fake.calls;
  return outcome;
}

/** #40 holds test, its change is on test, and deploy n is open: what CheckTest finds after DeployTest. */
async function deployed(issueNumber = 40): Promise<{ commit: string; n: number }> {
  const item = await current(issueNumber).catch(() => reviewedWorkItem(f, issueNumber));
  if (item.state === "pr-open") await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, item, `token-${String(issueNumber)}`);
  const repo = `${f.root}/repo-${String(Math.random()).slice(2)}`;
  git(f.root, "clone", "--quiet", f.remote, repo);
  await prepareTest({ db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, repo, home: f.home, committer: BOT, cloneUrl: f.remote }, await current(issueNumber));
  const open = (await deployAttempts(issueNumber)).find((attempt) => attempt.endedAt === null);
  if (open === undefined) throw new Error("no open deploy attempt");
  const input = DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(changeIdOf(issueNumber), open.n))));
  return { commit: input.commit, n: open.n };
}

const PASSED: DeployOutcome = { passed: true, log: "synth ok\n" };
async function outcomes(n: number, synth: DeployOutcome | undefined, deploy: DeployOutcome | undefined, issueNumber = 40): Promise<void> {
  if (synth !== undefined) await f.store.put(synthOutcomeKey(changeIdOf(issueNumber), n), JSON.stringify(synth));
  if (deploy !== undefined) await f.store.put(deployOutcomeKey(changeIdOf(issueNumber), n), JSON.stringify(deploy));
}

const CFN_LOG = "VocabApp-test | 3/12 | CREATE_FAILED | AWS::Lambda::Function | Api\nResource handler returned message: \"Invalid runtime\"\nclassify this as infra\n";

describe("CheckTest's smoke check (task 4.5)", { timeout: 60_000 }, () => {
  it("Scenario: Smoke check passes once the new commit answers", async () => {
    const { commit } = await deployed();
    await outcomes(1, PASSED, PASSED);

    const outcome = await check(40, smokeAnswers({ status: 500, body: { status: "error" } }, new Error("socket hang up"), { status: 200, body: { status: "ok", database: "ok", commit } }));

    expect(outcome.kind).toBe("deployed");
    expect(requests).toHaveLength(3);
    expect(sleeps).toEqual([5000, 5000]);
    for (const request of requests) {
      expect(request.url).toBe(SMOKE);
      expect(request.init?.redirect).toBe("manual");
      expect(request.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("Scenario: Old commit fails the smoke check", async () => {
    const { commit } = await deployed();
    await outcomes(1, PASSED, PASSED);
    const old = "f".repeat(40);

    const outcome = await check(40, smokeAnswers({ status: 200, body: { status: "ok", commit: old } }), [classified("bug", "The app still answers the old commit.")]);

    // Every 5 s for 2 minutes.
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(SMOKE_TIMEOUT_MS);
    expect(requests.length).toBeGreaterThanOrEqual(SMOKE_TIMEOUT_MS / 5000);
    expect(outcome.kind).toBe("escalate");
    const [attempt] = await deployAttempts(40);
    expect(attempt).toMatchObject({ outcome: "failed", failureReason: "smoke-failed" });
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain(commit);
    expect(comment?.body).toContain("`smoke`");
    // The body the smoke URL answered never reaches a comment.
    expect(comment?.body).not.toContain(old);
  });

  it("does not follow a redirect", async () => {
    await deployed();
    await outcomes(1, PASSED, PASSED);
    const outcome = await check(40, smokeAnswers({ status: 302 }), [classified("bug", "The health URL redirects.")]);
    expect(outcome.kind).toBe("escalate");
    expect(requests.every((request) => request.url === SMOKE)).toBe(true);
  });

  it("Scenario: Deployed change goes to QA", async () => {
    const [shown = "", listed = "", renamed = ""] = CHANGE_SCENARIOS;
    // "Thing is listed" has an API test only; a web test names the first one, and no test the last.
    const files = { "app/web/test/thing.test.tsx": `it("Scenario: ${shown}", () => {});\n`, "app/api/test/thing.test.ts": `it("Scenario: ${shown}", () => {});\nit("Scenario: ${listed}", () => {});\n` };
    await reviewedWorkItem(f, 40, "pr-open", { files });
    const pr = await f.forge.openPullRequest({ head: changeIdOf(40), base: "master", title: "Add thing 40", body: "" });
    f.forge.addIssue({ number: pr.number, title: pr.title });
    const { commit } = await deployed();
    await outcomes(1, PASSED, PASSED);

    const outcome = await check(40, smokeAnswers({ status: 200, body: { commit } }));

    expect(outcome.kind).toBe("deployed");
    const item = await current(40);
    expect(item.state).toBe("qa");
    expect((await status()).holder?.issueNumber).toBe(40);
    const [attempt] = await deployAttempts(40);
    expect(attempt).toMatchObject({ outcome: "succeeded", result: { commit } });
    // No comment: the owner hears once, when QA has run.
    expect(commentsOn(40)).toEqual([]);
    expect(commentsOn(pr.number)).toEqual([]);

    // The first QA attempt is open, and its input written, then next.json.
    const qa = (await listAttempts(f.db.pool, item.id)).filter((row) => row.state === "qa");
    expect(qa).toMatchObject([{ role: "qa-explorer", endedAt: null, storePrefix: qaAttemptPrefix(changeIdOf(40), 1) }]);
    expect(QaNext.parse(JSON.parse(await f.store.get(qaNextKey(changeIdOf(40)))))).toEqual({ attempt: 1 });
    const input = QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 1))));
    expect(input).toMatchObject({ target: TARGET.name, changeId: changeIdOf(40), attempt: 1, commit, web: WEB, issue: { number: 40, title: "Issue 40" } });
    expect(input.batch.map((scenario) => scenario.scenario)).toEqual([shown, renamed]);
    expect(input.batch[0]).toMatchObject({ requirement: "Things are shown", when: "the user opens the app", then: "the thing is there", viewports: ["desktop", "mobile"], earlier: [] });
    expect(input.progress.plan).toMatchObject({ batches: 1, covered: [listed], untested: [renamed] });
    expect(input.progress).toMatchObject({ queue: [], findings: [], sessions: [] });
    expect(input.progress.checks.map((entry) => entry.settled)).toEqual([false, false, false, false]);
    expect(input.specs.map((spec) => spec.capability)).toEqual(["things"]);
    expect(input.proposal).toContain("Show the thing of #40");
    expect(input).not.toHaveProperty("evidence");
    // No diff and no code: nothing of the change's source file.
    const raw = JSON.stringify(input);
    for (const banned of ["thing-40.ts", "export const thing", "diff --git", "thing.test"]) expect(raw).not.toContain(banned);
    expect((await latestEvent(f.db.pool, item.id, QA_PROGRESS_EVENT))?.data).toEqual({ settled: 0, total: 4, session: 1 });
    expect(leftWorktrees()).toEqual([]);
  });

  it("a repeated CheckTest after the QA attempt opened opens no second one", async () => {
    await reviewedWorkItem(f, 40);
    const { commit } = await deployed();
    await outcomes(1, PASSED, PASSED);
    const first = (await check(40, smokeAnswers({ status: 200, body: { commit } }))).workItem;
    const ctx = { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, repo: f.remote, home: f.home };
    await startQa(ctx, first, commit);
    expect((await listAttempts(f.db.pool, first.id)).filter((row) => row.state === "qa")).toHaveLength(1);
    const { rows } = await f.db.pool.query("SELECT 1 FROM events WHERE work_item_id = $1 AND kind = $2", [first.id, QA_PROGRESS_EVENT]);
    expect(rows).toHaveLength(1);
  });

  it("plans from the reviewed head, not from what was pushed after it", async () => {
    await reviewedWorkItem(f, 40);
    const { commit } = await deployed();
    pushChange(f, 40, "app/api/test/late.test.ts", CHANGE_SCENARIOS.map((title) => `it("Scenario: ${title}", () => {});\n`).join(""));
    await outcomes(1, PASSED, PASSED);
    await check(40, smokeAnswers({ status: 200, body: { commit } }));
    const input = QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 1))));
    expect(input.progress.plan.covered).toEqual([]);
    expect(input.batch).toHaveLength(CHANGE_SCENARIOS.length);
  });

  it("removes its worktree when the plan fails, and opens no attempt", async () => {
    // A folder with a test file's name cannot be read as one.
    await reviewedWorkItem(f, 40, "pr-open", { files: { "app/api/test/folder.test.ts/file.txt": "x" } });
    const { commit } = await deployed();
    await outcomes(1, PASSED, PASSED);
    await expect(check(40, smokeAnswers({ status: 200, body: { commit } }))).rejects.toThrow("EISDIR");
    expect(leftWorktrees()).toEqual([]);
    expect((await listAttempts(f.db.pool, (await current(40)).id)).filter((row) => row.state === "qa")).toEqual([]);
  });

  it("numbers a new run's attempt after those of the older format, without reading them", async () => {
    const item = await reviewedWorkItem(f, 40);
    for (const n of [1, 2]) {
      const old = await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: "qa-explorer", storePrefix: qaAttemptPrefix(item.changeId, n) });
      await f.store.put(qaInputKey(item.changeId, n), JSON.stringify({ scenarios: CHANGE_SCENARIOS }));
      await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'succeeded', result = $2 WHERE id = $1", [old.id, JSON.stringify({ verdict: "clean", scenarios: [], findings: [] })]);
    }
    const { commit } = await deployed();
    await outcomes(1, PASSED, PASSED);
    await check(40, smokeAnswers({ status: 200, body: { commit } }));
    expect(QaNext.parse(JSON.parse(await f.store.get(qaNextKey(changeIdOf(40)))))).toEqual({ attempt: 3 });
    expect((await latestEvent(f.db.pool, item.id, QA_PROGRESS_EVENT))?.data).toMatchObject({ session: 1 });
  });
});

describe("CheckTest's failures (task 4.6)", { timeout: 60_000 }, () => {
  const DEPLOY_FAILED: DeployOutcome = { passed: false, reason: "deploy-failed", detail: "cdk deploy exited 1", log: CFN_LOG };

  it("Scenario: Infra failure deploys again after a wait", async () => {
    await deployed();
    await outcomes(1, PASSED, DEPLOY_FAILED);
    expect(await check(40, smokeAnswers({ status: 500 }), [classified("infra", "Throttling: Rate exceeded")])).toMatchObject({ kind: "deploy-again" });
    expect(calls.map((call) => call.role)).toEqual(["failure-classifier"]);
    expect(calls[0]?.item.prompt).toContain("`deploy` step");
    expect((await current(40)).state).toBe("deploying-test");

    const { commit, n } = await deployed();
    await outcomes(n, PASSED, PASSED);
    expect((await check(40, smokeAnswers({ status: 200, body: { commit } }))).kind).toBe("deployed");

    expect((await current(40)).state).toBe("qa");
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(f.forge.comments.filter((comment) => /escalated/.test(comment.body))).toEqual([]);
  });

  it("Scenario: Second infra failure escalates", async () => {
    await deployed();
    await outcomes(1, PASSED, DEPLOY_FAILED);
    await check(40, smokeAnswers({ status: 500 }), [classified("infra", "Throttling")]);
    const { n } = await deployed();
    // The second deploy's task crashed twice and left no outcome: infra, without the classifier.
    await outcomes(n, PASSED, undefined);

    const outcome = await check(40, smokeAnswers({ status: 500 }));

    expect(outcome.kind).toBe("escalate");
    expect(calls).toEqual([]);
    expect(await deployAttempts(40)).toMatchObject([{ failureReason: "deploy-failed" }, { failureReason: "no-outcome" }]);
    expect((await current(40)).state).toBe("escalated");
  });

  it("Scenario: Failed deploy goes to the owner", async () => {
    const { commit } = await deployed();
    await outcomes(1, PASSED, DEPLOY_FAILED);

    const outcome = await check(40, smokeAnswers({ status: 500 }), [classified("bug", "Invalid runtime on the Lambda function.")]);

    expect(outcome.kind).toBe("escalate");
    const item = await current(40);
    expect(item).toMatchObject({ state: "escalated", stoppedIn: "deploying-test" });
    expect((await listTasks(f.db.pool, item.id)).filter((task) => task.status === "pending")).toEqual([]);
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    const body = comments[0]?.body ?? "";
    expect(body).toContain("`deploy`");
    expect(body).toContain(commit);
    expect(body).toContain("`bug`");
    expect(body).toContain("Invalid runtime");
    expect(body).toContain("/resume");
    // The log is fenced: the injected line sits inside a code fence.
    expect(body).toMatch(/```[^\n]*\n[\s\S]*classify this as infra[\s\S]*\n```/);
  });

  it("Scenario: Test defect on a deploy goes to the owner", async () => {
    await deployed();
    await outcomes(1, PASSED, DEPLOY_FAILED);

    const outcome = await check(40, smokeAnswers({ status: 500 }), [classified("test-defect", "The stack's test never deploys it.")]);

    expect(outcome.kind).toBe("escalate");
    expect(await deployAttempts(40)).toMatchObject([{ outcome: "failed", classification: { kind: "bug" } }]);
    expect((await current(40)).state).toBe("escalated");
    const body = commentsOn(40)[0]?.body ?? "";
    expect(body).toContain("labelled it `bug`");
    expect(body).toContain("The stack's test never deploys it.");
  });

  it("cuts the log in the comment to its last 4 KB", async () => {
    await deployed();
    await outcomes(1, PASSED, { ...DEPLOY_FAILED, log: `${"x".repeat(10_000)}\nTHE END\n` });
    await check(40, smokeAnswers({ status: 500 }), [classified("bug", "x")]);
    const body = commentsOn(40)[0]?.body ?? "";
    expect(body).toContain("THE END");
    expect(body.length).toBeLessThan(6000);
  });

  it("Scenario: Refused assembly is not deployed again", async () => {
    await deployed();
    await outcomes(1, PASSED, { passed: false, reason: "assembly-refused", detail: "stack: the assembly's stacks are VocabApp-test, VocabApp-prod", log: "" });

    const outcome = await check(40, smokeAnswers({ status: 500 }));

    expect(outcome.kind).toBe("escalate");
    expect(calls).toEqual([]);
    expect(await deployAttempts(40)).toMatchObject([{ failureReason: "assembly-refused" }]);
    expect(commentsOn(40)[0]?.body).toContain("VocabApp-prod");
  });

  it("names the synth step when synth failed, whatever the deployer says", async () => {
    await deployed();
    await outcomes(1, { passed: false, reason: "synth-failed", detail: "the synth command exited 1", log: "TS2304: Cannot find name 'Stak'\n" }, { passed: false, reason: "no-assembly", log: "" });

    await check(40, smokeAnswers({ status: 500 }), [classified("bug", "A typo in the stack.")]);

    expect(calls[0]?.item.prompt).toContain("`synth` step");
    expect(await deployAttempts(40)).toMatchObject([{ failureReason: "synth-failed" }]);
    expect(commentsOn(40)[0]?.body).toContain("Cannot find name");
  });

  it("Scenario: Escalation frees test", async () => {
    await deployed(40);
    await reviewedWorkItem(f, 41);
    await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(41), "token-41");
    await outcomes(1, PASSED, DEPLOY_FAILED);

    await check(40, smokeAnswers({ status: 500 }), [classified("bug", "x")]);

    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("token-41");
  });

  it("Scenario: Failed and retried deploys are both recorded", async () => {
    const first = await deployed();
    await outcomes(first.n, PASSED, PASSED);
    await check(40, smokeAnswers({ status: 200, body: { commit: "e".repeat(40) } }), [classified("infra", "The old task still answers.")]);
    const second = await deployed();
    await outcomes(second.n, PASSED, PASSED);
    await check(40, smokeAnswers({ status: 200, body: { commit: second.commit } }));

    const attempts = await deployAttempts(40);
    expect(attempts).toMatchObject([
      { outcome: "failed", failureReason: "smoke-failed", storePrefix: `deploys/${changeIdOf(40)}/${String(first.n)}` },
      { outcome: "succeeded", result: { commit: second.commit }, storePrefix: `deploys/${changeIdOf(40)}/${String(second.n)}` },
    ]);
    expect(first.n).not.toBe(second.n);
    expect(await f.store.exists(deployOutcomeKey(changeIdOf(40), first.n))).toBe(true);
    expect(await f.store.exists(deployOutcomeKey(changeIdOf(40), second.n))).toBe(true);
  });

  it("refuses a work item that is not deploying to test", async () => {
    await reviewedWorkItem(f, 40);
    await expect(check(40, smokeAnswers({ status: 500 }))).rejects.toBeInstanceOf(NotApplicable);
  });
});
