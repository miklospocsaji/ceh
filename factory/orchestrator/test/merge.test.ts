/**
 * Merge (add-acceptance-release task 6.2): the factory merges the archived change once the
 * target's named checks succeeded on the archive commit; it waits for them (exit 24) for up to 60
 * minutes, and escalates on a failed check, an owner push or a refused merge.
 */
import { environmentStatus } from "@ceh/factory-ledger";
import { ForgeError, type CommitCheck } from "@ceh/factory-forge";
import { describe, expect, it, vi } from "vitest";
import { archive } from "../src/archive.ts";
import { MERGE_WAIT_LIMIT_MS, merge, type MergeContext } from "../src/merge.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { adopt } from "../src/intake.ts";
import { changeIdOf, pushChange, pushDefault, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { acceptedWorkItem, current, freshClone, overlongOnceArchived, OVERLONG_REQUIREMENT, remoteHead } from "./release-fixture.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("merge");
const CHANGE = changeIdOf(40);
const RUN_URL = "https://github.com/miklospocsaji/vocab/actions/runs/1/job/2";
let clones = 0;

function handlerContext(now = Date.now()) {
  clones += 1;
  return { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, repo: freshClone(f, `clone-${String(clones)}`), home: `${f.home}-${String(clones)}`, committer: BOT, now: () => now };
}
const context = (now?: number): MergeContext => handlerContext(now);

const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);
const check = (state: CommitCheck["state"]): CommitCheck => ({ name: "check", source: "check-run", state, url: RUN_URL });

/** #40 accepted and archived: returns the archive commit and its time. */
async function archived(): Promise<{ pr: number; commit: string; at: number; accepted: string }> {
  const { workItem, pr, head: accepted } = await acceptedWorkItem(f, 40);
  const transition = await archive(handlerContext(), workItem);
  if (transition.kind !== "advance") throw new Error(`archive did not advance: ${JSON.stringify(transition)}`);
  const commit = remoteHead(f, CHANGE);
  const at = Number(git(f.remote, "log", "-1", "--format=%ct", commit)) * 1000;
  return { pr, commit, at, accepted };
}

/** The commands that reset the change branch, as a comment gives them. */
const resetLines = (accepted: string, head: string, fix: string) =>
  ["```", `git fetch origin && git switch -C ${CHANGE} ${accepted}`, fix, `git push --force-with-lease=${CHANGE}:${head} origin ${CHANGE}`, "```"].join("\n");
const FIX = "# make the fix and commit it";

describe("merge (task 6.2)", { timeout: 60_000 }, () => {
  it("Scenario: Merge waits for the target's checks", async () => {
    const { pr, commit, at } = await archived();
    f.forge.setChecks(commit, [check("pending")]);

    expect(await merge(context(at + 60_000), await current(f, 40))).toMatchObject({ kind: "wait" });
    expect(f.forge.merges).toEqual([]);

    f.forge.setChecks(commit, [check("success"), check("pending")]);
    const outcome = await merge(context(at + 180_000), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "merged" });
    expect(f.forge.merges).toEqual([{ number: pr, sha: expect.any(String) as unknown, byHand: false }]);
    const merged = f.forge.merges[0]?.sha ?? "";
    expect(git(f.remote, "rev-parse", "refs/heads/master")).toBe(merged);
    // A merge commit: the default branch's old head and the archive commit are its parents.
    expect(git(f.remote, "log", "-1", "--format=%P", merged).split(" ")).toHaveLength(2);
    expect(git(f.remote, "log", "-1", "--format=%P", merged).split(" ")).toContain(commit);
    expect((await f.forge.getPullRequest(pr)).merged).toBe(true);
    expect(await current(f, 40)).toMatchObject({ state: "releasing" });
    expect((await status()).holder?.issueNumber).toBe(40);
  });

  it("waits for a check that has not started, as for a pending one", async () => {
    const { at } = await archived();

    expect(await merge(context(at + 1_000), await current(f, 40))).toMatchObject({ kind: "wait" });
    expect(f.forge.merges).toEqual([]);
  });

  it("escalates once the checks are still pending 60 minutes after the archive commit", async () => {
    const { commit, at } = await archived();
    f.forge.setChecks(commit, [check("pending")]);

    const outcome = await merge(context(at + MERGE_WAIT_LIMIT_MS + 1_000), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(f.forge.merges).toEqual([]);
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment).toContain("`check`");
    expect(comment).toMatch(/60 minutes/);
    expect(comment).toContain(RUN_URL);
  });

  it("Scenario: Failed check after the archive escalates", async () => {
    const { commit, at } = await archived();
    await acceptedWorkItem(f, 41);
    f.forge.setChecks(commit, [check("failure")]);

    const outcome = await merge(context(at + 60_000), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(f.forge.merges).toEqual([]);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    expect((await status()).holder?.issueNumber).toBe(41);
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("`check`");
    expect(comments[0]).toContain(RUN_URL);
  });

  it("Scenario: Failed check names both ways on", async () => {
    const { commit, at, accepted } = await archived();
    f.forge.setChecks(commit, [check("failure")]);

    await merge(context(at + 60_000), await current(f, 40));

    const [comment] = commentsOn(40);
    expect(comment).toMatch(/run the check again on GitHub.*once it has succeeded, reply `\/resume`/);
    expect(comment).toContain(resetLines(accepted, commit, FIX));
    expect(comment).toMatch(/merge the pull request by hand/);
  });

  it("Scenario: Push on the archive commit gets the reset commands", async () => {
    const { at, accepted } = await archived();
    const pushed = pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");

    await merge(context(at + 60_000), await current(f, 40));

    const [comment] = commentsOn(40);
    expect(comment).toContain(resetLines(accepted, pushed, FIX));
    expect(comment).not.toMatch(/`\/resume`, which reviews the new head/);
    // `/resume` comes only after the commands.
    expect(comment?.indexOf("/resume")).toBeGreaterThan(comment?.indexOf("git push") ?? Infinity);
  });

  it("Scenario: Refused merge gets the reset commands", async () => {
    const { commit, at, accepted } = await archived();
    f.forge.setChecks(commit, [check("success")]);
    vi.spyOn(f.forge, "mergePullRequest").mockRejectedValueOnce(new ForgeError("Pull Request is not mergeable", "failed", 405));

    await merge(context(at + 60_000), await current(f, 40));

    const [comment] = commentsOn(40);
    expect(comment).toContain("Pull Request is not mergeable");
    expect(comment).toMatch(/nothing on the branch has to change.*`\/resume`/);
    expect(comment).toContain(resetLines(accepted, commit, `git merge origin/${TARGET.defaultBranch} # resolve the conflict and commit`));
  });

  it("Scenario: Owner push after the archive escalates", async () => {
    const { at } = await archived();
    const pushed = pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");
    f.forge.setChecks(pushed, [check("success")]);

    const outcome = await merge(context(at + 60_000), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(f.forge.merges).toEqual([]);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    const [comment] = commentsOn(40);
    expect(comment).toContain(pushed.slice(0, 7));
    expect(comment).toMatch(/merge .*by hand/);
    expect(comment).toMatch(/releases/);
  });

  it("escalates with the forge's message when it refuses the merge", async () => {
    const { commit, at } = await archived();
    f.forge.setChecks(commit, [check("success")]);
    vi.spyOn(f.forge, "mergePullRequest").mockRejectedValueOnce(new ForgeError("merging pull request #100 failed: Required status check \"lint\" is expected.", "failed", 405));

    const outcome = await merge(context(at + 60_000), await current(f, 40));

    expect(outcome).toMatchObject({ kind: "escalate" });
    expect(commentsOn(40)[0]).toContain('Required status check "lint" is expected.');
    expect((await status()).holder).toBeUndefined();
  });

  it("goes on, merging nothing again, when the pull request is merged already", async () => {
    const { commit, at } = await archived();
    f.forge.setChecks(commit, [check("success")]);
    expect(await merge(context(at + 60_000), await current(f, 40))).toMatchObject({ kind: "merged" });

    expect(await merge(context(at + 120_000), await current(f, 40))).toMatchObject({ kind: "merged" });

    expect(f.forge.merges).toHaveLength(1);
    expect(commentsOn(40)).toEqual([]);
  });
});

describe("a merge by hand's follow-up (task 6.3)", { timeout: 60_000 }, () => {
  const FOLLOW_UP = `archive-${CHANGE}`;
  const followUps = () => f.forge.pullRequests.filter((pr) => pr.head === FOLLOW_UP);

  it("Scenario: Hand merge gets an archive pull request", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    const handMerge = (await f.forge.mergeByHand(pr)).sha;

    expect(await archive(handlerContext(), workItem)).toMatchObject({ kind: "advance" });

    expect(followUps()).toHaveLength(1);
    const [followUp] = followUps();
    expect(followUp).toMatchObject({ base: "master", title: `Archive \`${CHANGE}\`` });
    expect(followUp?.body).toContain("Refs #40");
    expect(followUp?.body).toContain(`#${String(pr)}`);
    const archived = remoteHead(f, FOLLOW_UP);
    expect(git(f.remote, "rev-parse", `${archived}^`)).toBe(handMerge);
    expect(git(f.remote, "log", "-1", "--format=%s", archived)).toBe(`chore(${CHANGE}): archive the change`);
    expect(git(f.remote, "ls-tree", "-r", "--name-only", archived).split("\n").filter((path) => path.startsWith(`openspec/changes/${CHANGE}/`))).toEqual([]);

    // A repeated Archive reuses the open follow-up.
    expect(await archive(handlerContext(), await current(f, 40))).toMatchObject({ kind: "advance" });
    expect(followUps()).toHaveLength(1);
    expect(remoteHead(f, FOLLOW_UP)).toBe(archived);

    // Merge waits for the target's checks on the follow-up, then merges it.
    const at = Number(git(f.remote, "log", "-1", "--format=%ct", archived)) * 1000;
    expect(await merge(context(at + 1_000), await current(f, 40))).toMatchObject({ kind: "wait" });
    f.forge.setChecks(archived, [check("success")]);
    const merged = await merge(context(at + 60_000), await current(f, 40));

    expect(merged).toMatchObject({ kind: "merged" });
    expect(f.forge.merges.map((entry) => ({ number: entry.number, byHand: entry.byHand }))).toEqual([
      { number: pr, byHand: true },
      { number: followUp?.number, byHand: false },
    ]);
    expect(merged.kind === "merged" ? merged.commit : "").toBe(git(f.remote, "rev-parse", "refs/heads/master"));
    // Repeated, Merge finds the follow-up merged and goes on.
    expect(await merge(context(at + 120_000), await current(f, 40))).toMatchObject({ kind: "merged" });
    expect(f.forge.merges).toHaveLength(2);
  });

  it("Scenario: Follow-up archive that fails the strict check opens no pull request", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40, { files: overlongOnceArchived(CHANGE) });
    await f.forge.mergeByHand(pr);

    expect(await archive(handlerContext(), workItem)).toMatchObject({ kind: "escalate" });

    expect(await f.forge.branchExists(FOLLOW_UP)).toBe(false);
    expect(followUps()).toEqual([]);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    expect(commentsOn(40)[0]).toContain(`"${OVERLONG_REQUIREMENT}" has 512 characters`);
  });

  it("Scenario: Stopped follow-up is fixed on the default branch", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    await f.forge.mergeByHand(pr);
    await archive(handlerContext(), workItem);
    const stopped = followUps()[0]?.number ?? 0;
    f.forge.setChecks(remoteHead(f, FOLLOW_UP), [check("failure")]);
    expect(await merge(context(), await current(f, 40))).toMatchObject({ kind: "escalate" });

    const [comment] = commentsOn(40);
    expect(comment).toContain(`fix it on \`${TARGET.defaultBranch}\`, close pull request #${String(stopped)} without merging it, then reply \`/resume\``);
    expect(comment).not.toContain("git switch");

    const fixed = pushDefault(f, "app/domain/src/fix.ts", "export const fixed = true;\n");
    f.forge.closePullRequest(stopped);
    const executionArn = "arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-40-resume-77";
    expect(await adopt({ db: f.db.pool, forge: f.forge, target: TARGET }, { issueNumber: 40, executionArn })).toMatchObject({ entry: "release" });
    await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, await current(f, 40), "release-token");
    expect(await archive(handlerContext(), await current(f, 40))).toMatchObject({ kind: "advance" });

    expect(followUps()).toHaveLength(2);
    const again = remoteHead(f, FOLLOW_UP);
    expect(git(f.remote, "rev-parse", `${again}^`)).toBe(fixed);
    f.forge.setChecks(again, [check("success")]);
    expect(await merge(context(), await current(f, 40))).toMatchObject({ kind: "merged" });
  });

  it("Scenario: Change archived by hand needs no follow-up", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    await f.forge.mergeByHand(pr);
    // The owner archived the change on the default branch by hand.
    const clone = freshClone(f, "owner");
    git(clone, "checkout", "--quiet", "master");
    git(clone, "mv", `openspec/changes/${CHANGE}`, `openspec/changes/archive-by-hand-${CHANGE}`);
    git(clone, "commit", "--quiet", "-m", "archive by hand");
    git(clone, "push", "--quiet", "origin", "master");
    const head = git(clone, "rev-parse", "HEAD");

    expect(await archive(handlerContext(), workItem)).toMatchObject({ kind: "advance" });
    expect(await merge(context(), await current(f, 40))).toMatchObject({ kind: "merged" });

    expect(followUps()).toEqual([]);
    expect(await f.forge.branchExists(FOLLOW_UP)).toBe(false);
    expect(f.forge.merges).toHaveLength(1);
    expect(git(f.remote, "rev-parse", "refs/heads/master")).toBe(head);
  });

  it("goes on after the factory's own merge, archiving nothing again", async () => {
    const { commit, at, pr } = await archived();
    f.forge.setChecks(commit, [check("success")]);
    await merge(context(at + 60_000), await current(f, 40));

    expect(await archive(handlerContext(), await current(f, 40))).toMatchObject({ kind: "advance" });

    expect(followUps()).toEqual([]);
    expect(f.forge.merges.map((entry) => entry.number)).toEqual([pr]);
  });
});
