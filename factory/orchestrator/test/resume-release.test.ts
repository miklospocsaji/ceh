/**
 * Resuming at acceptance and in Release (add-acceptance-release task 7.2): Adopt's entries
 * `acceptance` (to Review) and `release` (to AcquireRelease), each Release step skipping what is
 * done, a merged pull request entering Release from any state, an owner push in `releasing`
 * entering Review, and `/resume`'s answers.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { environmentStatus, listAttempts, openApproval } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acquireTestState } from "../src/acquire-test.ts";
import { cloudApprover, cloudReviser } from "../src/approval.ts";
import { archive } from "../src/archive.ts";
import { handleCommand, type CommandContext } from "../src/commands/handle.ts";
import { adopt, type AdoptContext } from "../src/intake.ts";
import { merge } from "../src/merge.ts";
import { prepareProd } from "../src/prepare-prod.ts";
import { DEPLOY_ROLE } from "../src/prepare-test.ts";
import { changedAfterArchive, ownerPushedAfterAcceptance } from "../src/release-pull-request.ts";
import { freeTest, TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { changeIdOf, pushChange, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { FakeEcsTasks, FakeExecutions } from "./fake-executions.ts";
import { acceptedWorkItem, current, freshClone, remoteHead } from "./release-fixture.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("resume_release");
const CHANGE = changeIdOf(40);
const NEW_EXECUTION = "arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-40-resume-77";
let clones = 0;
let executions: FakeExecutions;
let ecsTasks: FakeEcsTasks;
let roles: { proposalAuthor: Role; architect: Role; reviewer: Role };

beforeAll(async () => {
  const [proposalAuthor, architect, reviewer] = await Promise.all([loadRole("proposal-author", TARGET), loadRole("architect", TARGET), loadRole("reviewer", TARGET)]);
  roles = { proposalAuthor, architect, reviewer };
});

beforeEach(() => {
  executions = new FakeExecutions();
  ecsTasks = new FakeEcsTasks();
});

function base() {
  clones += 1;
  return { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, repo: freshClone(f, `clone-${String(clones)}`), home: `${f.home}-${String(clones)}`, committer: BOT, cloneUrl: f.remote };
}

function adoptContext(): AdoptContext {
  return { db: f.db.pool, forge: f.forge, target: TARGET, pushedAfterAcceptance: (ctx, item) => ownerPushedAfterAcceptance({ ...ctx, store: f.store, repo: base().repo }, item) };
}

function commandContext(): CommandContext {
  const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
  return {
    ...ctx,
    approve: cloudApprover({ ...ctx, taskTokens: f.tokens }),
    revise: cloudReviser({ ...ctx, taskTokens: f.tokens }),
    question: { runRole: () => Promise.reject(new Error("no session in these tests")), ...roles },
    executions,
    ecsTasks,
    taskTokens: f.tokens,
    changedAfterArchive: (item) => changedAfterArchive({ ...ctx, store: f.store, repo: base().repo }, item),
  };
}

async function command(body: string, issueNumber = 40) {
  const { id } = f.forge.addComment({ issueNumber, author: TARGET.owner, body });
  return handleCommand(commandContext(), issueNumber, id);
}

const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);
const check = { name: "check", source: "check-run" as const, state: "success" as const, url: undefined };

/** #40 accepted, archived and merged by the factory, then escalated in `releasing`, which freed `test`. */
async function escalatedAfterMerge(): Promise<{ pr: number; archived: string; master: string }> {
  const { workItem, pr } = await acceptedWorkItem(f, 40);
  await archive(base(), workItem);
  const archived = remoteHead(f, CHANGE);
  f.forge.setChecks(archived, [check]);
  await merge({ ...base(), now: Date.now }, await current(f, 40));
  await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'releasing' WHERE id = $1", [workItem.id]);
  await freeTest({ db: f.db.pool, target: TARGET, taskTokens: f.tokens }, workItem);
  f.forge.comments.length = 0;
  return { pr, archived, master: git(f.remote, "rev-parse", "refs/heads/master") };
}

/** #40 accepted and archived, and its merge stopped by a failed check: the escalation's comment, and both commits. */
async function stoppedByCheck(): Promise<{ comment: string; accepted: string; archived: string }> {
  const { workItem, head: accepted } = await acceptedWorkItem(f, 40);
  await archive(base(), workItem);
  const archived = remoteHead(f, CHANGE);
  f.forge.setChecks(archived, [{ ...check, state: "failure" }]);
  expect(await merge({ ...base(), now: Date.now }, await current(f, 40))).toMatchObject({ kind: "escalate" });
  executions.statuses.set(workItem.executionArn ?? "", "SUCCEEDED");
  return { comment: commentsOn(40)[0] ?? "", accepted, archived };
}

/** Runs the commands a comment gives in a clone, with a commit of `file` where they say to make the fix. */
function runCommands(comment: string, clone: string, file: string, content: string): void {
  const lines = (/```\n([\s\S]*?)\n```/.exec(comment)?.[1] ?? "").split("\n");
  expect(lines.filter((line) => line.startsWith("#"))).toHaveLength(1);
  for (const line of lines) {
    if (line.startsWith("#")) {
      mkdirSync(dirname(join(clone, file)), { recursive: true });
      writeFileSync(join(clone, file), content);
      git(clone, "add", "-A");
      git(clone, "commit", "--quiet", "-m", "fix");
    } else execFileSync("bash", ["-c", line], { cwd: clone, stdio: "pipe" });
  }
}

describe("going on after a merge stopped (fix-spec-length-at-release)", { timeout: 60_000 }, () => {
  it("Scenario: Resume after a repeated check goes on with the release", async () => {
    const { archived } = await stoppedByCheck();
    // The newest run comes first.
    f.forge.setChecks(archived, [check, { ...check, state: "failure" }]);

    expect((await command("/resume")).outcome).toBe("applied");
    expect(await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION })).toMatchObject({ kind: "entered", entry: "release" });
    await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(f, 40), "release-token");
    expect(await archive(base(), await current(f, 40))).toMatchObject({ kind: "advance" });
    expect(await merge({ ...base(), now: Date.now }, await current(f, 40))).toMatchObject({ kind: "merged" });

    expect(remoteHead(f, CHANGE)).toBe(archived);
    const attempts = await listAttempts(f.db.pool, (await current(f, 40)).id);
    expect(attempts.filter((attempt) => attempt.role === "reviewer")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.role === DEPLOY_ROLE)).toEqual([]);
    expect(f.forge.forcedPushes).toEqual([]);
  });

  it("Scenario: Fix without the archive commit is reviewed", async () => {
    const { comment, accepted } = await stoppedByCheck();
    const clone = freshClone(f, "owner");
    runCommands(comment, clone, `openspec/changes/${CHANGE}/note.md`, "Shorter.\n");
    const fixed = remoteHead(f, CHANGE);
    expect(git(f.remote, "rev-parse", `${fixed}^`)).toBe(accepted);

    expect((await command("/resume")).outcome).toBe("applied");
    const adoption = await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION });

    expect(adoption).toMatchObject({ kind: "entered", entry: "review", workItem: { state: "reviewing" } });
    expect(remoteHead(f, CHANGE)).toBe(fixed);
    expect(git(f.remote, "ls-tree", "--name-only", fixed, `openspec/changes/${CHANGE}/`)).toContain("proposal.md");
  });

  it("refuses /resume after a push on the archive commit, and takes it once the reply's commands were run", async () => {
    const { accepted } = await stoppedByCheck();
    const pushed = pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");
    f.forge.comments.length = 0;

    expect((await command("/resume")).outcome).toBe("refused");
    expect(executions.starts).toEqual([]);
    expect(await current(f, 40)).toMatchObject({ state: "escalated" });
    const [reply] = commentsOn(40);
    expect(reply).toContain(accepted);
    expect(reply).toContain(pushed);

    runCommands(reply ?? "", freshClone(f, "owner"), "app/domain/src/late.ts", "export const late = true;\n");
    expect((await command("/resume")).outcome).toBe("applied");
  });
});

describe("resuming at acceptance and in Release (task 7.2)", { timeout: 60_000 }, () => {
  it("Scenario: Resume after an abort at acceptance deploys and asks again", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'aborted', stopped_in = 'awaiting-acceptance' WHERE id = $1", [workItem.id]);
    await openApproval(f.db.pool, { workItemId: workItem.id, taskToken: "dead-token", kind: "acceptance" });
    await freeTest({ db: f.db.pool, target: TARGET, taskTokens: f.tokens }, workItem);

    const adoption = await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION });

    // Review runs again (and reuses the approval of the unchanged head), then the deploy, QA and AwaitAcceptance.
    expect(adoption).toMatchObject({ kind: "entered", entry: "acceptance", workItem: { state: "reviewing", executionArn: NEW_EXECUTION, stoppedIn: null } });
    const { rows } = await f.db.pool.query<{ state: string; outcome: string }>("SELECT state, outcome FROM approvals WHERE work_item_id = $1", [workItem.id]);
    expect(rows).toEqual([{ state: "closed", outcome: "aborted" }]);
  });

  it("Scenario: Resume in release skips what is done", async () => {
    const { archived, master } = await escalatedAfterMerge();

    const adoption = await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION });
    expect(adoption).toMatchObject({ kind: "entered", entry: "release", workItem: { state: "releasing" } });

    // AcquireRelease: `test` is free, so it holds it at once, deploying nothing to it.
    const acquired = await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(f, 40), "release-token");
    expect(acquired.kind).toBe("held");
    expect(await current(f, 40)).toMatchObject({ state: "releasing" });
    expect(await archive(base(), await current(f, 40))).toMatchObject({ kind: "advance" });
    expect(await merge({ ...base(), now: Date.now }, await current(f, 40))).toMatchObject({ kind: "merged" });
    expect(await prepareProd(base(), await current(f, 40))).toMatchObject({ kind: "advance" });

    expect(remoteHead(f, CHANGE)).toBe(archived);
    expect(git(f.remote, "rev-parse", "refs/heads/master")).toBe(master);
    expect(f.forge.merges).toHaveLength(1);
    expect((await listAttempts(f.db.pool, (await current(f, 40)).id)).filter((attempt) => attempt.role === DEPLOY_ROLE && attempt.state === "releasing")).toHaveLength(1);
    expect(f.forge.forcedPushes).toEqual([]);
  });

  it("Scenario: Resume after a failed production deploy deploys again", async () => {
    const { master } = await escalatedAfterMerge();
    const deployed = await prepareProd(base(), { ...(await current(f, 40)), state: "releasing" }).catch((error: unknown) => error);
    expect(deployed).toBeInstanceOf(Error);
    // #42 took `test` meanwhile.
    await acceptedWorkItem(f, 42);
    await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION });

    const waiting = await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(f, 40), "release-token");

    expect(waiting).toMatchObject({ kind: "waiting", holder: { issueNumber: 42 } });
    expect(commentsOn(40)).toEqual([expect.stringMatching(/#42 holds/)]);
    await freeTest({ db: f.db.pool, target: TARGET, taskTokens: f.tokens }, await current(f, 42));
    expect(f.tokens.successes.map((success) => success.taskToken)).toContain("release-token");
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(await prepareProd(base(), await current(f, 40))).toMatchObject({ kind: "advance" });
    const deploys = (await listAttempts(f.db.pool, (await current(f, 40)).id)).filter((attempt) => attempt.role === DEPLOY_ROLE && attempt.state === "releasing");
    expect(deploys).toHaveLength(1);
    expect(f.forge.merges).toHaveLength(1);
    expect(git(f.remote, "rev-parse", "refs/heads/master")).toBe(master);
  });

  it("enters Release for a merged pull request, whatever state the work item stopped in", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'aborted', stopped_in = 'qa' WHERE id = $1", [workItem.id]);
    await f.forge.mergeByHand(pr);

    const adoption = await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION });

    expect(adoption).toMatchObject({ kind: "entered", entry: "release", workItem: { state: "releasing" } });
  });

  it("enters Review for an owner push in releasing, and Release for the accepted head or its archive commit", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'releasing' WHERE id = $1", [workItem.id]);
    expect(await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION })).toMatchObject({ entry: "release" });

    await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'releasing' WHERE id = $1", [workItem.id]);
    pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");
    const adoption = await adopt(adoptContext(), { issueNumber: 40, executionArn: `${NEW_EXECUTION}-2` });

    expect(adoption).toMatchObject({ kind: "entered", entry: "review", workItem: { state: "reviewing" } });
  });

  it("has no entry for a released or rejected work item", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    await f.forge.mergeByHand(pr);
    for (const state of ["released", "rejected"]) {
      await f.db.pool.query("UPDATE work_items SET state = $2 WHERE id = $1", [workItem.id, state]);
      expect(await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION })).toMatchObject({ kind: "ended" });
    }
  });

  it("Scenario: Resume of a merged escalated release starts it", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'escalated', stopped_in = 'releasing' WHERE id = $1", [workItem.id]);
    executions.statuses.set(workItem.executionArn ?? "", "FAILED");
    await f.forge.mergeByHand((await f.forge.findPullRequest(CHANGE))?.number ?? 0);
    f.forge.addIssue({ number: 40, title: "Issue 40", state: "closed" });

    const outcome = await command("/resume");

    expect(outcome.outcome).toBe("applied");
    expect(executions.starts).toHaveLength(1);
    expect(executions.starts[0]?.name).toMatch(/^issue-40-resume-/);
    expect(await adopt(adoptContext(), { issueNumber: 40, executionArn: NEW_EXECUTION })).toMatchObject({ entry: "release" });
  });

  it("refuses /resume on a closed issue whose pull request is not merged", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'aborted', stopped_in = 'awaiting-acceptance' WHERE id = $1", [workItem.id]);
    executions.statuses.set(workItem.executionArn ?? "", "ABORTED");
    f.forge.addIssue({ number: 40, title: "Issue 40", state: "closed" });

    expect((await command("/resume")).outcome).toBe("refused");
    expect(executions.starts).toEqual([]);
    expect(commentsOn(40)[0]).toMatch(/reopen/i);
  });

  it("Scenario: Resume after release is answered", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await f.db.pool.query("UPDATE work_items SET state = 'released' WHERE id = $1", [workItem.id]);
    executions.statuses.set(workItem.executionArn ?? "", "SUCCEEDED");

    const outcome = await command("/resume");

    expect(outcome.outcome).toBe("refused");
    expect(executions.starts).toEqual([]);
    const [reply] = commentsOn(40);
    expect(reply).toMatch(/is released/);
    expect(reply).toMatch(/new issue/);
  });
});
