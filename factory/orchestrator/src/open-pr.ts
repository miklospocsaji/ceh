/**
 * Open PR (add-build-loop design, "Worker states"; add-reviewer, D1): once Review approved the
 * change as built, finds the change branch's open pull request or opens one into the target's
 * default branch, posts the approving review on it as one `COMMENT` review, comments its link on
 * the issue, and sets `pr-open`. The body lists the tasks, the review rounds, each role's tokens
 * and estimated cost from the ledger, and the issue. A repeated run reuses the open pull request,
 * finds the review by its marker and, once `pr-open`, comments no more. A work item whose latest
 * review did not approve is refused, and so is an approval of another head than the branch's
 * (add-reviewer task 7.1a): one whose `commit.txt` is missing or names an older commit.
 */
import { CodeReviewResult, type CodeReviewFinding } from "@ceh/factory-artifacts";
import { latestReview, listAttemptUsage, listAttempts, listTasks, setWorkItemState, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { renderFindings } from "@ceh/factory-roles";
import { NotApplicable } from "./approval.ts";
import { classificationOf } from "./design-flaw.ts";
import { fence } from "./evidence.ts";
import type { ArtifactStore } from "./build-io.ts";
import type { HandlerContext, Transition } from "./handler.ts";
import { countedReviews, reviewedHead } from "./review.ts";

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
  const pr =
    existing ??
    (await ctx.forge.openPullRequest({
      head: item.branch,
      base: ctx.target.defaultBranch,
      title: `${item.changeId}: ${issue.title}`,
      body: await renderBody(ctx, item, tasks),
    }));
  const marker = reviewMarker(approval.id);
  if (!(await ctx.forge.listReviews(pr.number)).some((posted) => posted.body.includes(marker))) {
    await ctx.forge.createReview({ number: pr.number, body: reviewBody(item, approval, verdict.data.findings, marker), event: "COMMENT" });
  }
  await ctx.forge.comment(item.issueNumber, `The factory opened a pull request for \`${item.changeId}\`: ${pr.url}`);
  return { kind: "advance", workItem: await setWorkItemState(ctx.db, item.id, PR_OPEN, { from: item.state }) };
}

interface RoleCost {
  attempts: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  usd: number;
}

async function renderBody(ctx: HandlerContext, item: WorkItemRow, tasks: Awaited<ReturnType<typeof listTasks>>): Promise<string> {
  const usage = new Map((await listAttemptUsage(ctx.db, item.id)).map((row) => [row.attemptId, row]));
  const roles = new Map<string, RoleCost>();
  const attempts = await listAttempts(ctx.db, item.id);
  const modes = new Set(attempts.flatMap((attempt) => (attempt.authMode === null ? [] : [attempt.authMode])));
  for (const attempt of attempts) {
    const cost = roles.get(attempt.role) ?? { attempts: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, usd: 0 };
    const tokens = usage.get(attempt.id);
    cost.attempts += 1;
    cost.input += tokens?.inputTokens ?? 0;
    cost.output += tokens?.outputTokens ?? 0;
    cost.cacheRead += tokens?.cacheReadTokens ?? 0;
    cost.cacheCreation += tokens?.cacheCreationTokens ?? 0;
    cost.usd += attempt.costUsdEstimate ?? 0;
    roles.set(attempt.role, cost);
  }
  const total = [...roles.values()].reduce((sum, cost) => sum + cost.usd, 0);
  const n = (value: number) => value.toLocaleString("en-US");

  return [
    `Closes #${String(item.issueNumber)}.`,
    `Built by the factory from the change \`${item.changeId}\`, tests first, one commit per task.`,
    "## Tasks",
    tasks.map((task) => `- [x] ${task.taskId} ${task.title}${task.doneCommit === null ? "" : ` (${task.doneCommit.slice(0, 7)})`}`).join("\n"),
    "## Review",
    reviewSection(countedReviews(attempts, tasks)),
    "## Cost",
    [
      "| Role | Attempts | Input tokens | Output tokens | Cache read tokens | Cache write tokens | Estimated cost |",
      "|---|---:|---:|---:|---:|---:|---:|",
      ...[...roles.entries()].map(
        ([role, cost]) => `| ${role} | ${String(cost.attempts)} | ${n(cost.input)} | ${n(cost.output)} | ${n(cost.cacheRead)} | ${n(cost.cacheCreation)} | $${cost.usd.toFixed(2)} |`,
      ),
      `| **Total** | | | | | | **$${total.toFixed(2)}** |`,
    ].join("\n"),
    costNote(modes),
  ].join("\n\n");
}

/** One line per review, in order: round, verdict, findings by severity, and a `changes-requested` round's label. */
function reviewSection(reviews: readonly AttemptRow[]): string {
  const lines = reviews.map((review, index) => {
    const parsed = CodeReviewResult.safeParse(review.result);
    if (!parsed.success) return `- Round ${String(index + 1)}: an unreadable review`;
    const label = parsed.data.verdict === "changes-requested" ? classificationOf(review)?.kind : undefined;
    return `- Round ${String(index + 1)}: \`${parsed.data.verdict}\`, ${countFindings(parsed.data.findings)}${label === undefined ? "" : `, labelled \`${label}\``}`;
  });
  return [`Review approved in round ${String(reviews.length)}.`, "", ...lines].join("\n");
}

/** `3 findings (1 blocker, 1 major, 1 minor)`, or `no findings`. */
function countFindings(findings: readonly CodeReviewFinding[]): string {
  if (findings.length === 0) return "no findings";
  const by = (["blocker", "major", "minor"] as const).flatMap((severity) => {
    const n = findings.filter((finding) => finding.severity === severity).length;
    return n === 0 ? [] : [`${String(n)} ${severity}`];
  });
  return `${String(findings.length)} ${findings.length === 1 ? "finding" : "findings"} (${by.join(", ")})`;
}

/** The approving review, as posted on the pull request: its findings fenced, since they quote agent-written code, and the marker. */
function reviewBody(item: WorkItemRow, review: AttemptRow, findings: readonly CodeReviewFinding[], marker: string): string {
  return [
    `The factory's reviewer approved \`${item.changeId}\` as built (review attempt ${review.id}). It is a comment, not an approval: the owner reviews and merges.`,
    ...(findings.length === 0 ? ["The reviewer approved with no findings."] : ["Its findings (severity, kind, task, location: summary):", fence(renderFindings(findings))]),
    marker,
  ].join("\n\n");
}

/**
 * What the estimated cost means, by the auth modes the attempts ran in (add-build-loop, "Commits
 * and pull requests say what they hold"): in api-key mode it was charged, on the subscription not.
 */
function costNote(modes: ReadonlySet<string>): string {
  const apiKey = modes.has("api-key");
  const subscription = modes.has("subscription");
  if (apiKey && subscription) {
    return "The cost is the SDK's estimate. Attempts in `api-key` mode were charged to the factory's API key; those in `subscription` mode were not charged per token.";
  }
  if (apiKey) return "The cost is the SDK's estimate. Every attempt ran in `api-key` mode, so it was charged to the factory's API key.";
  if (subscription) return "The cost is the SDK's estimate. Every attempt ran in `subscription` mode, so no money was charged per token.";
  return "The cost is the SDK's estimate; no attempt recorded its auth mode.";
}
