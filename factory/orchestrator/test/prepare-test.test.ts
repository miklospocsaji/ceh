/**
 * add-test-deploy task 4.3: PrepareTest (design.md, "PrepareTest"), on the fixture's bare remote.
 * The holder of `test` gets the default branch plus its reviewed head, merged by the App's bot and
 * force-pushed to `test`, after the deploy's input and next.json are written. A head Review did
 * not read and a merge conflict escalate, push nothing and free `test`.
 */
import { DeployInput, DeployNext } from "@ceh/factory-artifacts";
import { environmentStatus, findWorkItemByIssue, listAttempts, type WorkItemRow } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { NotApplicable } from "../src/approval.ts";
import { deployInputKey, deployNextKey } from "../src/deploy-io.ts";
import { prepareTest } from "../src/prepare-test.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { approveHead, changeIdOf, pushChange, pushDefault, reviewedWorkItem, TARGET, TEST_BRANCH, useDeployFixture } from "./deploy-fixture.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("prepare_test");

const CLONE_URL = "https://github.com/miklospocsaji/vocab.git";
const current = async (issueNumber: number): Promise<WorkItemRow> => {
  const item = await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
  if (item === undefined) throw new Error(`no work item for #${String(issueNumber)}`);
  return item;
};
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const testHead = () => f.forge.branchSha(TEST_BRANCH);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber);

/** A fresh clone of the remote, as the worker makes one for each task. */
function freshRepo(): string {
  const repo = `${f.root}/repo-${String(Date.now())}-${String(Math.random()).slice(2)}`;
  git(f.root, "clone", "--quiet", f.remote, repo);
  return repo;
}

const prepare = async (issueNumber: number) =>
  prepareTest(
    { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, repo: freshRepo(), home: f.home, committer: BOT, cloneUrl: CLONE_URL },
    await current(issueNumber),
  );

/** A reviewed work item that takes `test` (or queues for it). */
async function acquired(issueNumber: number): Promise<WorkItemRow> {
  const item = await reviewedWorkItem(f, issueNumber);
  await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, item, `token-${String(issueNumber)}`);
  return current(issueNumber);
}

const parents = (commit: string) => git(f.remote, "rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
const isAncestor = (ancestor: string, commit: string) => {
  try {
    git(f.remote, "merge-base", "--is-ancestor", ancestor, commit);
    return true;
  } catch {
    return false;
  }
};

describe("PrepareTest", { timeout: 60_000 }, () => {
  it("merges the reviewed head into the default branch, writes the deploy's input and next.json, then pushes test", async () => {
    await acquired(40);
    const head = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`);
    const master = git(f.remote, "rev-parse", "refs/heads/master");

    const transition = await prepare(40);

    expect(transition).toMatchObject({ kind: "advance", workItem: { state: "deploying-test" } });
    const pushed = testHead();
    expect(pushed).toBeDefined();
    expect(parents(pushed ?? "")).toEqual([master, head]);
    expect(git(f.remote, "log", "-1", "--format=%an|%ae|%cn|%ce", pushed ?? "")).toBe(`${BOT.name}|${BOT.email}|${BOT.name}|${BOT.email}`);
    expect(f.forge.forcedPushes).toEqual([{ branch: TEST_BRANCH, commit: pushed }]);

    // One open deploy attempt, whose input names the pushed commit.
    const attempts = (await listAttempts(f.db.pool, (await current(40)).id)).filter((attempt) => attempt.state === "deploying-test");
    expect(attempts).toMatchObject([{ role: "deploy", n: 1, endedAt: null, storePrefix: `deploys/${changeIdOf(40)}/1` }]);
    expect(DeployNext.parse(JSON.parse(await f.store.get(deployNextKey(changeIdOf(40)))))).toEqual({ deploy: 1 });
    expect(DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(changeIdOf(40), 1))))).toEqual({
      target: TARGET.name,
      changeId: changeIdOf(40),
      deploy: 1,
      environment: "test",
      branch: TEST_BRANCH,
      commit: pushed,
      cloneUrl: CLONE_URL,
    });
  });

  it("Scenario: Test branch holds only the change", async () => {
    await acquired(40);
    await prepare(40);
    const forty = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`);
    await acquired(41);
    // #40 frees test without merging, as an abort does; #41 gets it.
    const { freeTest } = await import("../src/test-environment.ts");
    await freeTest({ db: f.db.pool, target: TARGET, taskTokens: f.tokens }, await current(40));
    expect((await status()).holder?.issueNumber).toBe(41);
    const fortyOne = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(41)}`);
    const master = git(f.remote, "rev-parse", "refs/heads/master");

    expect((await prepare(41)).kind).toBe("advance");

    const head = testHead() ?? "";
    expect(parents(head)).toEqual([master, fortyOne]);
    expect(isAncestor(forty, head)).toBe(false);
  });

  it("Scenario: Work item without test pushes nothing", async () => {
    await acquired(40);
    await prepare(40);
    const before = testHead();
    await acquired(41);

    await expect(prepare(41)).rejects.toBeInstanceOf(NotApplicable);

    expect(testHead()).toBe(before);
    expect((await current(41)).state).toBe("awaiting-test");
  });

  it("Scenario: Head pushed while waiting is not deployed", async () => {
    await acquired(40);
    // The owner pushes to the branch after Review approved its head.
    pushChange(f, 40, "app/domain/src/owner.ts", "export const owner = true;\n");

    const transition = await prepare(40);

    expect(transition.kind).toBe("escalate");
    expect(testHead()).toBeUndefined();
    expect(f.forge.forcedPushes).toEqual([]);
    expect((await status()).holder).toBeUndefined();
    expect((await current(40))).toMatchObject({ state: "escalated", stoppedIn: "deploying-test" });
    const [comment] = commentsOn(40);
    expect(comment?.body).toMatch(/not reviewed/);
    expect(comment?.body).toContain("/resume");
  });

  it("Scenario: Conflicting paths are named", async () => {
    const file = "infra/src/app-stack.ts";
    pushDefault(f, file, "export const stack = 'base';\n");
    const item = await reviewedWorkItem(f, 40);
    // The change and the default branch both change the same line after the change branched off.
    await approveHead(f, item, pushChange(f, 40, file, "export const stack = 'change';\n"));
    pushDefault(f, file, "export const stack = 'master';\n");
    await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(40), "token-40");

    const transition = await prepare(40);

    expect(transition.kind).toBe("escalate");
    expect(testHead()).toBeUndefined();
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain(file);
    expect(comment?.body).toContain("/resume");
  });

  it("repeats after a crash with the same deploy attempt, and pushes again", async () => {
    await acquired(40);
    await prepare(40);

    const again = await prepare(40);

    expect(again).toMatchObject({ kind: "advance", workItem: { state: "deploying-test" } });
    const attempts = (await listAttempts(f.db.pool, (await current(40)).id)).filter((attempt) => attempt.state === "deploying-test");
    expect(attempts).toHaveLength(1);
    expect(f.forge.forcedPushes).toHaveLength(2);
    const input = DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(changeIdOf(40), 1))));
    expect(input.commit).toBe(testHead());
  });

  it("refuses a work item that is not waiting for or deploying to test", async () => {
    await reviewedWorkItem(f, 40, "reviewing");
    await expect(prepare(40)).rejects.toBeInstanceOf(NotApplicable);
  });
});
