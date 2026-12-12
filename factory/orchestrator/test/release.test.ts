/**
 * PrepareProd and CheckProd (add-acceptance-release task 6.4): the default branch's head, which
 * contains the merge, deployed to production through the synth and deployer tasks; the smoke
 * check against `prod`; an escalation with no classifier or second deploy; the release reported;
 * and `test` held until the work item is `released`.
 */
import { DeployInput } from "@ceh/factory-artifacts";
import { environmentStatus, listAttempts } from "@ceh/factory-ledger";
import { beforeEach, describe, expect, it } from "vitest";
import { archive } from "../src/archive.ts";
import { checkProd, type CheckProdContext } from "../src/check-prod.ts";
import { handleIssueClosed } from "../src/commands/handle.ts";
import { handlePullRequestClosed } from "../src/commands/pull-request.ts";
import { deployInputKey, deployNextKey, deployOutcomeKey, synthOutcomeKey } from "../src/deploy-io.ts";
import { merge } from "../src/merge.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { prepareProd } from "../src/prepare-prod.ts";
import { DEPLOY_ROLE } from "../src/prepare-test.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { changeIdOf, pushDefault, TARGET, TEST_BRANCH, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions } from "./fake-executions.ts";
import { acceptedWorkItem, current, freshClone, remoteHead } from "./release-fixture.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("release");
const CHANGE = changeIdOf(40);
const PROD = TARGET.environments.prod;
const PASSED = JSON.stringify({ passed: true, log: "" });
let clones = 0;
let executions: FakeExecutions;
let ecsTasks: FakeEcsTasks;
let answered: string;
let asked: string[];

beforeEach(() => {
  executions = new FakeExecutions();
  ecsTasks = new FakeEcsTasks();
  asked = [];
  answered = "";
});

function base() {
  clones += 1;
  return { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, repo: freshClone(f, `clone-${String(clones)}`), home: `${f.home}-${String(clones)}`, committer: BOT, cloneUrl: f.remote };
}

let clock = 0;
function checkContext(): CheckProdContext {
  return {
    db: f.db.pool,
    forge: f.forge,
    target: TARGET,
    store: f.store,
    taskTokens: f.tokens,
    fetch: (url) => {
      asked.push(url);
      return Promise.resolve(new Response(JSON.stringify({ status: "ok", commit: answered }), { status: 200, headers: { "content-type": "application/json" } }));
    },
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  };
}

const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);
const closed = () => ({ db: f.db.pool, forge: f.forge, target: TARGET });

/** #40 accepted, archived and merged by the factory: returns its pull request and the merge commit. */
async function merged(): Promise<{ pr: number; mergeCommit: string }> {
  const { workItem, pr } = await acceptedWorkItem(f, 40);
  await archive(base(), workItem);
  f.forge.setChecks(remoteHead(f, CHANGE), [{ name: "check", source: "check-run", state: "success", url: undefined }]);
  const outcome = await merge({ ...base(), now: Date.now }, await current(f, 40));
  if (outcome.kind !== "merged") throw new Error(`merge did not merge: ${JSON.stringify(outcome)}`);
  f.forge.comments.length = 0;
  return { pr, mergeCommit: outcome.commit };
}

/** PrepareProd, and the synth and deployer tasks' outcomes; returns the deploy's input. */
async function deployed(outcomes: { synth?: string; deploy?: string } = {}): Promise<DeployInput> {
  const transition = await prepareProd(base(), await current(f, 40));
  if (transition.kind !== "advance") throw new Error(`prepare-prod did not advance: ${JSON.stringify(transition)}`);
  const { deploy } = JSON.parse(await f.store.get(deployNextKey(CHANGE))) as { deploy: number };
  const input = DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(CHANGE, deploy))));
  await f.store.put(synthOutcomeKey(CHANGE, deploy), outcomes.synth ?? PASSED);
  await f.store.put(deployOutcomeKey(CHANGE, deploy), outcomes.deploy ?? PASSED);
  return input;
}

const prodDeploys = async () => (await listAttempts(f.db.pool, (await current(f, 40)).id)).filter((attempt) => attempt.role === DEPLOY_ROLE && attempt.state === "releasing");

describe("PrepareProd and CheckProd (task 6.4)", { timeout: 60_000 }, () => {
  it("Scenario: Merged change is deployed to production", async () => {
    const { mergeCommit } = await merged();

    const input = await deployed();

    expect(input).toMatchObject({ target: TARGET.name, changeId: CHANGE, environment: "prod", branch: "master", commit: mergeCommit, cloneUrl: f.remote });
    expect(git(f.remote, "rev-parse", "refs/heads/master")).toBe(mergeCommit);
    answered = mergeCommit;
    const outcome = await checkProd(checkContext(), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "released", commit: mergeCommit });
    expect(asked).toEqual([PROD.smoke]);
    expect(await prodDeploys()).toMatchObject([{ outcome: "succeeded", result: { commit: mergeCommit } }]);
    // The deploy's number follows the test deploys' under `deploys/<change-id>/`.
    expect((await prodDeploys())[0]?.storePrefix).toBe(`deploys/${CHANGE}/${String(input.deploy)}`);
  });

  it("numbers a production deploy after the change's test deploys", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("INSERT INTO attempts (work_item_id, state, role, n, outcome, ended_at) VALUES ($1, 'deploying-test', 'deploy', 1, 'succeeded', now()), ($1, 'deploying-test', 'deploy', 2, 'succeeded', now())", [workItem.id]);
    await archive(base(), workItem);
    f.forge.setChecks(remoteHead(f, CHANGE), [{ name: "check", source: "check-run", state: "success", url: undefined }]);
    await merge({ ...base(), now: Date.now }, await current(f, 40));

    const input = await deployed();

    // The ledger's attempt is the first in `releasing`; its files are deploy 3's.
    expect(input.deploy).toBe(3);
    expect(await prodDeploys()).toMatchObject([{ n: 1, storePrefix: `deploys/${CHANGE}/3` }]);
  });

  it("Scenario: Production deploy carries a later merge", async () => {
    const { mergeCommit } = await merged();
    const later = pushDefault(f, "app/domain/src/other.ts", "export const other = 1;\n");

    const input = await deployed();

    expect(input.commit).toBe(later);
    expect(git(f.remote, "merge-base", "--is-ancestor", mergeCommit, later)).toBe("");
    answered = mergeCommit;
    // The smoke check expects the head: an answer with the merge commit alone is not the deploy.
    const failed = await checkProd(checkContext(), await current(f, 40));
    expect(failed).toMatchObject({ kind: "escalate" });
  });

  it("Scenario: Failed production deploy escalates", async () => {
    await merged();
    await acceptedWorkItem(f, 41);
    const input = await deployed({ deploy: JSON.stringify({ passed: false, reason: "deploy-failed", detail: "cdk deploy exited 1", log: "VocabApp-prod | UPDATE_FAILED | the end of the log\n" }) });

    const outcome = await checkProd(checkContext(), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(asked).toEqual([]);
    expect(await prodDeploys()).toMatchObject([{ outcome: "failed", failureReason: "deploy-failed" }]);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    expect((await status()).holder?.issueNumber).toBe(41);
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("`deploy`");
    expect(comments[0]).toContain(input.commit);
    expect(comments[0]).toContain("the end of the log");
    expect(comments[0]).toMatch(/`\/resume` deploys/);
    // No classifier ran: the work item's only attempts are its reviews and the deploy.
    const roles = (await listAttempts(f.db.pool, (await current(f, 40)).id)).map((attempt) => attempt.role);
    expect(roles.filter((role) => role !== "reviewer" && role !== DEPLOY_ROLE)).toEqual([]);
  });

  it("escalates a production deploy whose task left no outcome", async () => {
    await merged();
    const transition = await prepareProd(base(), await current(f, 40));
    expect(transition.kind).toBe("advance");

    const outcome = await checkProd(checkContext(), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(await prodDeploys()).toMatchObject([{ outcome: "failed", failureReason: "no-outcome" }]);
    expect(commentsOn(40)[0]).toContain("`synth`");
  });

  it("Scenario: Release is reported", async () => {
    const { pr, mergeCommit } = await merged();
    await acceptedWorkItem(f, 41);
    await deployed();
    answered = mergeCommit;

    const outcome = await checkProd(checkContext(), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "released" });
    expect(await current(f, 40)).toMatchObject({ state: "released" });
    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("token-41");
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(PROD.web);
    expect(comments[0]).toContain(mergeCommit);
    expect(comments[0]).toContain("| Role |");
    expect(comments[0]).toContain("| reviewer |");
    const body = (await f.forge.getPullRequest(pr)).body;
    expect(body).toContain("## Release");
    expect(body).toContain(mergeCommit);
  });

  it("reports the release once when CheckProd is repeated", async () => {
    const { mergeCommit } = await merged();
    await deployed();
    answered = mergeCommit;

    await checkProd(checkContext(), await current(f, 40));
    const again = await checkProd(checkContext(), await current(f, 40));

    expect(again).toMatchObject({ kind: "released", commit: mergeCommit });
    expect(commentsOn(40)).toHaveLength(1);
  });

  it("Scenario: Factory merge keeps test until released", async () => {
    const { pr } = await merged();
    // The merge closes the issue and the pull request; the execution runs on.
    const ctx = { ...closed(), executions, ecsTasks, taskTokens: f.tokens };

    expect((await handleIssueClosed(ctx, 40)).outcome).toBe("nothing");
    expect(await handlePullRequestClosed(ctx, pr)).toMatchObject({ outcome: "ignored" });

    expect((await status()).holder?.issueNumber).toBe(40);
    expect(await current(f, 40)).toMatchObject({ state: "releasing" });
    expect(executions.stops).toEqual([]);
    expect(commentsOn(40)).toEqual([]);
  });

  it("Scenario: Merged pull request frees test", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'pr-open' WHERE id = $1", [workItem.id]);
    executions.statuses.set(workItem.executionArn ?? "", "SUCCEEDED");
    const ctx = { ...closed(), executions, ecsTasks, taskTokens: f.tokens };
    await f.forge.mergeByHand(pr);

    expect(await handlePullRequestClosed(ctx, pr)).toMatchObject({ outcome: "released" });
    expect((await handleIssueClosed(ctx, 40)).outcome).toBe("nothing");
    expect((await status()).holder?.issueNumber).toBe(40);

    // The new execution releases it: the follow-up archive, its merge, and production.
    await archive(base(), await current(f, 40));
    const followUp = f.forge.pullRequests.find((candidate) => candidate.head === `archive-${CHANGE}`);
    f.forge.setChecks(remoteHead(f, `archive-${CHANGE}`), [{ name: "check", source: "check-run", state: "success", url: undefined }]);
    const done = await merge({ ...base(), now: Date.now }, await current(f, 40));
    expect(done).toMatchObject({ kind: "merged" });
    expect(f.forge.merges.map((entry) => entry.number)).toEqual([pr, followUp?.number]);
    const input = await deployed();
    answered = input.commit;
    expect(await checkProd(checkContext(), await current(f, 40))).toMatchObject({ kind: "released" });

    expect((await status()).holder).toBeUndefined();
    expect(f.forge.forcedPushes.filter((push) => push.branch === TEST_BRANCH)).toEqual([]);
  });

  it("Scenario: Second release waits for the first", async () => {
    const { mergeCommit } = await merged();
    await deployed();
    // #42, reviewed and on its way to test, is merged by hand while #40's production deploy runs.
    const { workItem: second, pr } = await acceptedWorkItem(f, 42, { holdTest: false });
    await f.db.pool.query("UPDATE work_items SET state = 'pr-open' WHERE id = $1", [second.id]);
    executions.statuses.set(second.executionArn ?? "", "SUCCEEDED");
    await f.forge.mergeByHand(pr);
    expect(await handlePullRequestClosed({ ...closed(), executions, ecsTasks, taskTokens: f.tokens }, pr)).toMatchObject({ outcome: "released" });
    expect(executions.starts.map((start) => start.name)).toEqual([`issue-42-release-${String(pr)}`]);

    // Its execution's AcquireRelease waits behind #40, which holds test.
    const waiting = await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(f, 42), "release-42");
    expect(waiting).toMatchObject({ kind: "waiting", holder: { issueNumber: 40 } });
    expect(f.tokens.successes.map((success) => success.taskToken)).not.toContain("release-42");
    expect(await current(f, 42)).toMatchObject({ state: "releasing" });

    // #40 is released, which frees test: #42's release goes on.
    answered = mergeCommit;
    expect(await checkProd(checkContext(), await current(f, 40))).toMatchObject({ kind: "released" });
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("release-42");
    expect((await status()).holder?.issueNumber).toBe(42);
    expect(f.forge.forcedPushes.filter((push) => push.branch === TEST_BRANCH)).toEqual([]);
  });
});
