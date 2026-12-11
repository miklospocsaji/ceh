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
import { changeIdOf, pushChange, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { acceptedWorkItem, current, freshClone, remoteHead } from "./release-fixture.ts";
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
async function archived(): Promise<{ pr: number; commit: string; at: number }> {
  const { workItem, pr } = await acceptedWorkItem(f, 40);
  const transition = await archive(handlerContext(), workItem);
  if (transition.kind !== "advance") throw new Error(`archive did not advance: ${JSON.stringify(transition)}`);
  const commit = remoteHead(f, CHANGE);
  const at = Number(git(f.remote, "log", "-1", "--format=%ct", commit)) * 1000;
  return { pr, commit, at };
}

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
