/**
 * Open PR (add-build-loop design, "Worker states"; add-reviewer, D1): once Review approved the
 * change as built, finds the change branch's open pull request or opens one into the target's
 * default branch, posts the approving review on it as one `COMMENT` review, comments its link on
 * the issue when it creates it, and sets `pr-open`. The body (`renderPullRequestBody`) is written
 * from the ledger, and rewritten when the open pull request is reused (add-acceptance-release,
 * decision 19). A repeated run reuses the open pull request and finds the review by its marker. A work item whose latest
 * review did not approve is refused, and so is an approval of another head than the branch's
 * (add-reviewer task 7.1a): one whose `commit.txt` is missing or names an older commit.
 */
import { CodeReviewResult, type CodeReviewFinding } from "@ceh/factory-artifacts";
import { latestReview, listTasks, setWorkItemState, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { renderFindings } from "@ceh/factory-roles";
import { NotApplicable } from "./approval.ts";
import { fence } from "./evidence.ts";
import type { ArtifactStore } from "./build-io.ts";
import type { HandlerContext, Transition } from "./handler.ts";
import { renderPullRequestBody } from "./pr-body.ts";
import { reviewedHead } from "./review.ts";

const PR_OPEN = "pr-open";
const REVIEWING = "reviewing";

/** The marker that ties a posted review to the reviewer attempt, so a repeated run posts it once. */
export const reviewMarker = (attemptId: string): string => `<!-- factory-review: ${attemptId} -->`;

export interface OpenPrContext extends HandlerContext {
  /** The artifact store, where each review's `commit.txt` names the head it read. */
  store: ArtifactStore;
}

export async function openPr(ctx: OpenPrContext, item: WorkItemRow): Promise<Transition> {
  if (item.state === PR_OPEN) return { kind: "advance", workItem: item };
  if (item.state !== REVIEWING) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not approved by Review`);
  const approval = await latestReview(ctx.db, item.id);
  const verdict = approval === undefined ? undefined : CodeReviewResult.safeParse(approval.result);
  if (approval === undefined || verdict?.success !== true || verdict.data.verdict !== "approve") {
    throw new NotApplicable(`work item ${item.changeId}: its latest review did not approve, so no pull request opens`);
  }
  const read = await reviewedHead(ctx.store, approval);
  const head = await ctx.forge.branchHead(item.branch);
  if (read === undefined || read !== head) {
    const what = read === undefined ? "has no record of the commit it read" : `read ${read.slice(0, 7)}, an older head than ${head?.slice(0, 7) ?? "none"}`;
    throw new NotApplicable(`work item ${item.changeId}: its approving review (attempt ${approval.id}) ${what}, so no pull request opens; Review runs again on the head`);
  }
  const tasks = await listTasks(ctx.db, item.id);
  const pending = tasks.filter((task) => task.status !== "done");
  if (tasks.length === 0 || pending.length > 0) {
    throw new NotApplicable(`work item ${item.changeId} has unfinished tasks: ${pending.map((task) => task.taskId).join(", ") || "no plan"}`);
  }

  const issue = await ctx.forge.getIssue(item.issueNumber);
  const existing = await ctx.forge.findPullRequest(item.branch);
  const body = await renderPullRequestBody(ctx, item);
  const pr = existing ?? (await ctx.forge.openPullRequest({ head: item.branch, base: ctx.target.defaultBranch, title: `${item.changeId}: ${issue.title}`, body }));
  // A reused pull request's body follows the work item (add-acceptance-release, decision 19).
  if (existing !== undefined) await ctx.forge.updatePullRequest(existing.number, { body });
  const marker = reviewMarker(approval.id);
  if (!(await ctx.forge.listReviews(pr.number)).some((posted) => posted.body.includes(marker))) {
    await ctx.forge.createReview({ number: pr.number, body: reviewBody(item, approval, verdict.data.findings, marker), event: "COMMENT" });
  }
  // Announced only when it is created: a fix round's or a resumed work item's pass reuses it.
  if (existing === undefined) await ctx.forge.comment(item.issueNumber, `The factory opened a pull request for \`${item.changeId}\`: ${pr.url}`);
  return { kind: "advance", workItem: await setWorkItemState(ctx.db, item.id, PR_OPEN, { from: item.state }) };
}

/** The approving review, as posted on the pull request: its findings fenced, since they quote agent-written code, and the marker. */
function reviewBody(item: WorkItemRow, review: AttemptRow, findings: readonly CodeReviewFinding[], marker: string): string {
  return [
    `The factory's reviewer approved \`${item.changeId}\` as built (review attempt ${review.id}). It is a comment, not an approval: the owner reviews and merges.`,
    ...(findings.length === 0 ? ["The reviewer approved with no findings."] : ["Its findings (severity, kind, task, location: summary):", fence(renderFindings(findings))]),
    marker,
  ].join("\n\n");
}
