/**
 * PrepareTest (add-test-deploy design, "PrepareTest"): the holder of the target's `test`
 * environment gets `test` set to the default branch plus its reviewed head.
 *
 * 1. Accept `awaiting-test` (it becomes `deploying-test`) or `deploying-test` (a retry), and only
 *    the work item that holds `test`; otherwise NotApplicable.
 * 2. The change branch's head must be the commit the latest approving review read (`commit.txt`).
 *    The owner may push while the work item waits, and the target relies on a review before every
 *    test deploy. Otherwise it escalates, and `/resume` has the new head reviewed.
 * 3. In a detached worktree at the default branch's head, `git merge --no-ff` the reviewed commit
 *    as the App's bot. A conflict names the unmerged paths, aborts the merge and escalates.
 * 4. Open the deploy attempt, or reuse the open one after a crash; write its `input.json`, then
 *    `next.json`; check once more that the work item holds `test`, then force-push the merge
 *    commit to `test`. A retried deploy makes a new merge commit.
 *
 * Every escalation here pushes nothing and frees `test`.
 */
import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { CodeReviewResult, type DeployInput } from "@ceh/factory-artifacts";
import { heldEnvironment, latestReview, listAttempts, openAttempt, setWorkItemState, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import type { ArtifactStore } from "./build-io.ts";
import { deployInputKey, deployNextKey, deployNumberOf, deployPrefix } from "./deploy-io.ts";
import { escalateWith } from "./escalation.ts";
import { FACTORY_GIT_IDENTITY, type GitIdentity } from "./git.ts";
import type { HandlerContext, Transition } from "./handler.ts";
import { reviewedHead } from "./review.ts";
import { freeTest, TEST_ENVIRONMENT } from "./test-environment.ts";

const run = promisify(execFile);

export const DEPLOYING_TEST = "deploying-test";
/** The role of a deploy attempt: one per deploy, whichever step fails. */
export const DEPLOY_ROLE = "deploy";
const AWAITING_TEST = "awaiting-test";

export interface PrepareTestContext extends HandlerContext {
  store: ArtifactStore;
  /** For freeing `test` when the work item escalates. */
  taskTokens: TaskTokens;
  /** A fresh clone of the target's repository, whose `origin` is the forge. */
  repo: string;
  /** The task's home, where the merge's worktree goes. */
  home: string;
  /** The merge commit's author and committer: the App's bot. */
  committer?: GitIdentity;
  /** What the synth task clones, with no token. */
  cloneUrl: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

/** Throws NotApplicable unless the work item holds `test`. */
export async function requireHolder(ctx: HandlerContext, item: WorkItemRow): Promise<void> {
  const held = await heldEnvironment(ctx.db, item.id);
  if (held?.name !== TEST_ENVIRONMENT || held.repository !== ctx.target.repository) {
    throw new NotApplicable(`work item ${item.changeId} does not hold the test environment, so nothing is pushed to ${ctx.target.environments.test.branch}`);
  }
}

export async function prepareTest(ctx: PrepareTestContext, item: WorkItemRow): Promise<Transition> {
  if (item.state !== AWAITING_TEST && item.state !== DEPLOYING_TEST) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not waiting for or deploying to test`);
  await requireHolder(ctx, item);
  const workItem = item.state === AWAITING_TEST ? await setWorkItemState(ctx.db, item.id, DEPLOYING_TEST, { from: AWAITING_TEST }) : item;
  const { defaultBranch } = ctx.target;
  const testBranch = ctx.target.environments.test.branch;

  for (const branch of [defaultBranch, workItem.branch]) await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  const head = await git(ctx.repo, "rev-parse", `refs/remotes/origin/${workItem.branch}`);
  const reviewed = await approvedHead(ctx, workItem);
  if (reviewed !== head) {
    return escalate(
      ctx,
      workItem,
      [
        `The factory did not deploy \`${workItem.changeId}\` to \`test\`: the head of \`${workItem.branch}\`, ${head.slice(0, 7)}, is not reviewed. ${reviewed === undefined ? "No approving review recorded the commit it read" : `Review approved ${reviewed.slice(0, 7)}`}, and only a reviewed head is deployed.`,
        `Nothing was pushed or deployed, and \`test\` is free for the next work item. Reply \`/resume\` to have the new head reviewed; the work item then waits for \`test\` again.`,
      ].join("\n\n"),
      `the head ${head.slice(0, 7)} is not the reviewed one`,
    );
  }

  const worktree = join(ctx.home, "test-deploy");
  await rm(worktree, { recursive: true, force: true });
  await git(ctx.repo, "worktree", "prune");
  await mkdir(ctx.home, { recursive: true });
  await git(ctx.repo, "worktree", "add", "--detach", worktree, `refs/remotes/origin/${defaultBranch}`);
  const identity = ctx.committer ?? FACTORY_GIT_IDENTITY;
  const message = `Deploy ${workItem.changeId} (#${String(workItem.issueNumber)}) to ${testBranch}\n\nThe reviewed head ${reviewed} on ${defaultBranch}.`;
  try {
    await git(worktree, "-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "merge", "--no-ff", "--no-edit", "--message", message, reviewed);
  } catch (error) {
    const conflicts = (await git(worktree, "diff", "--name-only", "--diff-filter=U")).split("\n").filter((path) => path !== "");
    if (conflicts.length === 0) throw error;
    await git(worktree, "merge", "--abort");
    return escalate(
      ctx,
      workItem,
      [
        `The factory did not deploy \`${workItem.changeId}\` to \`test\`: its reviewed head ${reviewed.slice(0, 7)} does not merge into \`${defaultBranch}\`. The conflicting paths:`,
        conflicts.map((path) => `- \`${path}\``).join("\n"),
        `Nothing was pushed or deployed, and \`test\` is free. Resolve the conflict on \`${workItem.branch}\` (merge \`${defaultBranch}\` into it), then reply \`/resume\`: the new head is reviewed, and the work item waits for \`test\` again.`,
      ].join("\n\n"),
      `the change does not merge into ${defaultBranch}: ${conflicts.join(", ")}`,
    );
  }
  const commit = await git(worktree, "rev-parse", "HEAD");

  const attempt = await openDeployAttempt(ctx, workItem);
  const deploy = deployNumberOf(attempt);
  const input: DeployInput = { target: ctx.target.name, changeId: workItem.changeId, deploy, environment: "test", branch: testBranch, commit, cloneUrl: ctx.cloneUrl };
  await ctx.store.put(deployInputKey(workItem.changeId, deploy), `${JSON.stringify(input, null, 2)}\n`);
  await ctx.store.put(deployNextKey(workItem.changeId), `${JSON.stringify({ deploy })}\n`);
  // A stopped worker may still write for a while (ADR 0016); the next holder may be starting.
  await requireHolder(ctx, workItem);
  await ctx.forge.pushCommit({ worktree, commit, branch: testBranch });
  return { kind: "advance", workItem };
}

/** The head the work item's latest review approved; undefined if it did not approve, or recorded none. */
export async function approvedHead(ctx: Pick<PrepareTestContext, "db" | "store">, item: WorkItemRow): Promise<string | undefined> {
  const review = await latestReview(ctx.db, item.id);
  if (review === undefined) return undefined;
  const verdict = CodeReviewResult.safeParse(review.result);
  if (!verdict.success || verdict.data.verdict !== "approve") return undefined;
  return reviewedHead(ctx.store, review);
}

/**
 * The work item's open deploy attempt in `state`, or a new one. Test and production deploys share
 * `deploys/<change-id>/<n>/` (add-acceptance-release, decision 14), so `n` follows every deploy
 * of the change, whatever its state.
 */
export async function openDeployAttempt(ctx: Pick<HandlerContext, "db">, item: WorkItemRow, state = DEPLOYING_TEST): Promise<AttemptRow> {
  const attempts = await listAttempts(ctx.db, item.id);
  const deploys = attempts.filter((attempt) => attempt.role === DEPLOY_ROLE);
  const open = deploys.find((attempt) => attempt.state === state && attempt.endedAt === null);
  if (open !== undefined) return open;
  // The ledger's `n` for the state, as test deploys have always been numbered, unless an earlier
  // deploy of another state has that number or a later one.
  const next = attempts.filter((attempt) => attempt.state === state).reduce((max, attempt) => Math.max(max, attempt.n), 0) + 1;
  const n = Math.max(next, deploys.reduce((max, attempt) => Math.max(max, deployNumberOf(attempt)), 0) + 1);
  return openAttempt(ctx.db, { workItemId: item.id, state, role: DEPLOY_ROLE, storePrefix: deployPrefix(item.changeId, n) });
}

/** Comments, marks the work item escalated, then frees `test`. */
async function escalate(ctx: PrepareTestContext, item: WorkItemRow, body: string, reason: string): Promise<Transition> {
  const transition = await escalateWith(ctx, item, body, reason);
  await freeTest({ db: ctx.db, target: ctx.target, taskTokens: ctx.taskTokens }, item);
  return transition;
}
