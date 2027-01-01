/**
 * AwaitAcceptance (add-acceptance-release, decisions 7 and 8): after a clean QA run, the
 * execution pauses with a task token until the owner accepts the change as built on `test`.
 *
 * `await-acceptance --issue <n>`, a waitForTaskToken worker task, stores the token as an open
 * approval of kind `acceptance` before it comments, so the owner cannot answer a comment whose
 * token does not exist yet. A retried task brings a new token, which replaces the open approval's:
 * the acceptance round stays the same approval. Then the pull request's body is rewritten, and the
 * issue and the pull request each get the acceptance comment once, found again by a marker with
 * the approval's id. It says what QA covered and what it could not check (add-qa-skip-check), and
 * warns of the scenarios QA had no tool for (add-qa-swipes).
 */
import { CodeReviewResult } from "@ceh/factory-artifacts";
import { findOpenApproval, latestReview, listAttempts, openApproval, replaceApprovalToken, type ApprovalRow, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import type { PullRequest } from "@ceh/factory-forge";
import { NotApplicable, stateCost } from "./approval.ts";
import type { HandlerContext } from "./handler.ts";
import { coverage, missingToolWarning, qaMarker, uncheckedScenariosBlock } from "./qa-comment.ts";
import { renderPullRequestBody } from "./pr-body.ts";
import { isTestDeploy, lastQaRun } from "./qa-run.ts";
import { costLine } from "./summary.ts";

export const AWAITING_ACCEPTANCE = "awaiting-acceptance";

/** The marker that ties an acceptance comment to its approval, so a repeated task posts it once. */
export const acceptanceMarker = (approvalId: string): string => `<!-- factory-acceptance: ${approvalId} -->`;

/** The last paragraph of the acceptance comment: what to try, and how to answer. */
export const acceptanceInstruction = (web: string): string =>
  `Try it on ${web}. Reply \`/approve\` to release it, \`/revise\` with what to change, \`/question\` to ask about it, or close the pull request to reject it.`;

export async function awaitAcceptance(ctx: HandlerContext, item: WorkItemRow, taskToken: string): Promise<WorkItemRow> {
  if (item.state !== AWAITING_ACCEPTANCE) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not ${AWAITING_ACCEPTANCE}`);
  const approval = await storeToken(ctx, item, taskToken);
  const pr = await ctx.forge.findPullRequest(item.branch);
  const marker = acceptanceMarker(approval.id);
  const body = await acceptanceComment(ctx, item, pr, marker);
  // The pull request's body follows the work item (decision 19).
  if (pr !== undefined) await ctx.forge.updatePullRequest(pr.number, { body: await renderPullRequestBody(ctx, item) });
  for (const number of [item.issueNumber, ...(pr === undefined ? [] : [pr.number])]) {
    if (!(await ctx.forge.listComments(number)).some((comment) => comment.body.includes(marker))) await ctx.forge.comment(number, body);
  }
  return item;
}

/** The open acceptance approval with this token: opened, or, for a retried task, given the new token. */
async function storeToken(ctx: HandlerContext, item: WorkItemRow, taskToken: string): Promise<ApprovalRow> {
  const open = await findOpenApproval(ctx.db, item.id);
  if (open === undefined) return openApproval(ctx.db, { workItemId: item.id, taskToken, kind: "acceptance" });
  if (open.kind !== "acceptance") throw new NotApplicable(`work item ${item.changeId} has an open ${open.kind} approval`);
  if (open.taskToken === taskToken) return open;
  const replaced = await replaceApprovalToken(ctx.db, open.id, taskToken);
  if (replaced === undefined) throw new NotApplicable(`the acceptance approval of ${item.changeId} was closed meanwhile`);
  return replaced;
}

async function acceptanceComment(ctx: HandlerContext, item: WorkItemRow, pr: PullRequest | undefined, marker: string): Promise<string> {
  const { web } = ctx.target.environments.test;
  const attempts = await listAttempts(ctx.db, item.id);
  const commit = deployedCommit(attempts);
  if (commit === undefined) throw new NotApplicable(`work item ${item.changeId} has no deploy to test that passed`);
  // None when the run on this deploy has a report of an older format, which is ignored.
  const last = lastQaRun(attempts);
  const qa = last?.current === true ? last : undefined;
  const review = await latestReview(ctx.db, item.id);
  const verdict = review === undefined ? undefined : CodeReviewResult.safeParse(review.result);
  const qaComment = pr === undefined || qa === undefined ? undefined : (await ctx.forge.listComments(pr.number)).find((comment) => comment.body.includes(qaMarker(qa.attempt.id)));
  const link = pr === undefined || qa === undefined ? "" : qaComment === undefined ? ` The QA report is on the pull request: ${pr.url}.` : ` The QA report: ${pr.url}#issuecomment-${String(qaComment.id)}.`;
  return [
    `## Ready for acceptance: \`${item.changeId}\``,
    `\`${item.changeId}\` is built, reviewed and deployed to \`test\`: ${web} runs commit ${commit}, the default branch with this change merged in.`,
    [
      `- Review rounds: ${String(item.reviewRounds)}; the last review: \`${verdict?.success === true ? verdict.data.verdict : "unknown"}\``,
      ...(qa === undefined
        ? [`- QA rounds: ${String(item.qaRounds)}; the last QA report has an older format, so this comment cannot say what QA covered.`]
        : [`- QA rounds: ${String(item.qaRounds)}; the last QA verdict: \`${qa.verdict}\`.${link}`, `- ${coverage(qa.report)}`]),
      `- Cost so far: ${costLine(await stateCost(ctx, item))}`,
    ].join("\n"),
    ...(qa === undefined ? [] : uncheckedScenariosBlock(qa.report)),
    `This work item keeps \`test\` until it is released, rejected or stopped; other work items wait for it.`,
    ...(qa === undefined ? [] : missingToolWarning(qa.report)),
    acceptanceInstruction(web),
    marker,
  ].join("\n\n");
}

/** The commit `test` runs: the one the last deploy that passed its smoke check deployed. */
function deployedCommit(attempts: readonly AttemptRow[]): string | undefined {
  const deploy = attempts.findLast((attempt) => isTestDeploy(attempt) && attempt.outcome === "succeeded")?.result as { commit?: unknown } | null | undefined;
  return typeof deploy?.commit === "string" ? deploy.commit : undefined;
}
