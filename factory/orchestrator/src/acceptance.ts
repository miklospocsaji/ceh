/**
 * AwaitAcceptance (add-acceptance-release, decisions 7 and 8): after a clean QA run, the
 * execution pauses with a task token until the owner accepts the change as built on `test`.
 *
 * `await-acceptance --issue <n>`, a waitForTaskToken worker task, stores the token as an open
 * approval of kind `acceptance` before it comments, so the owner cannot answer a comment whose
 * token does not exist yet. A retried task brings a new token, which replaces the open approval's:
 * the acceptance round stays the same approval. Then the pull request's body is rewritten, and the
 * issue and the pull request each get the acceptance comment once, found again by a marker with
 * the approval's id.
 */
import { CodeReviewResult, QaReport } from "@ceh/factory-artifacts";
import { findOpenApproval, latestReview, openApproval, replaceApprovalToken, type ApprovalRow, type WorkItemRow } from "@ceh/factory-ledger";
import type { PullRequest } from "@ceh/factory-forge";
import { NotApplicable, stateCost } from "./approval.ts";
import type { ArtifactStore } from "./build-io.ts";
import type { HandlerContext } from "./handler.ts";
import { qaMarker } from "./check-qa.ts";
import { renderPullRequestBody } from "./pr-body.ts";
import { checkedScenarios, qaAttempts, readQaInput } from "./qa-run.ts";
import { costLine } from "./summary.ts";

export const AWAITING_ACCEPTANCE = "awaiting-acceptance";

export interface AwaitAcceptanceContext extends HandlerContext {
  /** The artifact store, where the QA attempts' inputs name the deployed commit. */
  store: ArtifactStore;
}

/** The marker that ties an acceptance comment to its approval, so a repeated task posts it once. */
export const acceptanceMarker = (approvalId: string): string => `<!-- factory-acceptance: ${approvalId} -->`;

/** The last paragraph of the acceptance comment: what to try, and how to answer. */
export const acceptanceInstruction = (web: string): string =>
  `Try it on ${web}. Reply \`/approve\` to release it, \`/revise\` with what to change, \`/question\` to ask about it, or close the pull request to reject it.`;

export async function awaitAcceptance(ctx: AwaitAcceptanceContext, item: WorkItemRow, taskToken: string): Promise<WorkItemRow> {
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
async function storeToken(ctx: AwaitAcceptanceContext, item: WorkItemRow, taskToken: string): Promise<ApprovalRow> {
  const open = await findOpenApproval(ctx.db, item.id);
  if (open === undefined) return openApproval(ctx.db, { workItemId: item.id, taskToken, kind: "acceptance" });
  if (open.kind !== "acceptance") throw new NotApplicable(`work item ${item.changeId} has an open ${open.kind} approval`);
  if (open.taskToken === taskToken) return open;
  const replaced = await replaceApprovalToken(ctx.db, open.id, taskToken);
  if (replaced === undefined) throw new NotApplicable(`the acceptance approval of ${item.changeId} was closed meanwhile`);
  return replaced;
}

async function acceptanceComment(ctx: AwaitAcceptanceContext, item: WorkItemRow, pr: PullRequest | undefined, marker: string): Promise<string> {
  const { web } = ctx.target.environments.test;
  const qa = (await qaAttempts(ctx.db, item.id)).filter((attempt) => attempt.outcome === "succeeded").at(-1);
  if (qa === undefined) throw new NotApplicable(`work item ${item.changeId} has no accepted QA report`);
  const { commit, scenarios } = await readQaInput(ctx.store, qa, item.changeId);
  const report = QaReport.safeParse(qa.result);
  const review = await latestReview(ctx.db, item.id);
  const verdict = review === undefined ? undefined : CodeReviewResult.safeParse(review.result);
  const qaComment = pr === undefined ? undefined : (await ctx.forge.listComments(pr.number)).find((comment) => comment.body.includes(qaMarker(qa.id)));
  const link = pr === undefined ? "" : qaComment === undefined ? ` The QA report is on the pull request: ${pr.url}.` : ` The QA report: ${pr.url}#issuecomment-${String(qaComment.id)}.`;
  return [
    `## Ready for acceptance: \`${item.changeId}\``,
    `\`${item.changeId}\` is built, reviewed and deployed to \`test\`: ${web} runs commit ${commit}, the default branch with this change merged in.`,
    [
      `- Review rounds: ${String(item.reviewRounds)}; the last review: \`${verdict?.success === true ? verdict.data.verdict : "unknown"}\``,
      `- QA rounds: ${String(item.qaRounds)}; the last QA verdict: \`${report.success ? report.data.verdict : "unknown"}\`.${link}`,
      ...(report.success ? [`- QA checked ${String(checkedScenarios(report.data).size)} of ${String(scenarios.length)} scenarios on at least one viewport; the report says why it skipped the others.`] : []),
      `- Cost so far: ${costLine(await stateCost(ctx, item))}`,
    ].join("\n"),
    `This work item keeps \`test\` until it is released, rejected or stopped; other work items wait for it.`,
    acceptanceInstruction(web),
    marker,
  ].join("\n\n");
}
