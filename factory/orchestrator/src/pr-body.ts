/**
 * The pull request's body (add-acceptance-release, decision 19): one renderer, written from the
 * ledger by OpenPullRequest, at acceptance and once released, through `Forge.updatePullRequest`
 * for a pull request that exists.
 */
import { CodeReviewResult, type CodeReviewFinding } from "@ceh/factory-artifacts";
import { listAttemptUsage, listAttempts, listComments, listTasks, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { classificationOf } from "./design-flaw.ts";
import type { HandlerContext } from "./handler.ts";
import { QA, QA_ROLE } from "./qa-run.ts";
import { countedReviews } from "./review.ts";

/** Rewrites the body of the work item's open pull request, or, once released, of its merged one; nothing if it has neither. */
export async function writePullRequestBody(ctx: Pick<HandlerContext, "db" | "forge">, item: WorkItemRow, extras: PullRequestBodyExtras = {}): Promise<void> {
  const pr = (await ctx.forge.findPullRequest(item.branch)) ?? (extras.productionCommit === undefined ? undefined : await ctx.forge.findMergedPullRequest(item.branch));
  if (pr !== undefined) await ctx.forge.updatePullRequest(pr.number, { body: await renderPullRequestBody(ctx, item, extras) });
}

/** The last accepted QA report's verdict, as a sentence. */
function qaVerdict(attempts: readonly AttemptRow[]): string {
  const report = attempts.filter((attempt) => attempt.state === QA && attempt.role === QA_ROLE && attempt.outcome === "succeeded").at(-1)?.result as { verdict?: unknown } | null | undefined;
  return typeof report?.verdict === "string" ? `The last QA verdict: \`${report.verdict}\`.` : "No QA report yet.";
}

interface RoleCost {
  attempts: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  usd: number;
}

export interface PullRequestBodyExtras {
  /** Once released: the default branch's commit deployed to production. */
  productionCommit?: string;
}

/**
 * The pull request's body, from the ledger (add-acceptance-release, decision 19): the tasks, the
 * review rounds, the QA rounds and last verdict, the acceptance revisions, each role's tokens and
 * estimated cost, and, once released, the production commit. OpenPullRequest, AwaitAcceptance and
 * Released write it.
 */
export async function renderPullRequestBody(ctx: Pick<HandlerContext, "db">, item: WorkItemRow, extras: PullRequestBodyExtras = {}): Promise<string> {
  const tasks = await listTasks(ctx.db, item.id);
  const attempts = await listAttempts(ctx.db, item.id);
  const revisions = (await listComments(ctx.db, item.id)).filter((comment) => comment.verb === "revise" && comment.outcome === "applied" && comment.stateMet === "awaiting-acceptance").length;

  return [
    `Closes #${String(item.issueNumber)}.`,
    `Built by the factory from the change \`${item.changeId}\`, tests first, one commit per task.`,
    "## Tasks",
    tasks.map((task) => `- [x] ${task.taskId} ${task.title}${task.doneCommit === null ? "" : ` (${task.doneCommit.slice(0, 7)})`}`).join("\n"),
    "## Review",
    reviewSection(countedReviews(attempts, tasks)),
    "## QA",
    `QA rounds: ${String(item.qaRounds)}. ${qaVerdict(attempts)}`,
    "## Acceptance",
    `Acceptance revisions: ${String(revisions)}.`,
    ...(extras.productionCommit === undefined ? [] : ["## Release", `Released: the default branch was deployed to production at commit ${extras.productionCommit}.`]),
    "## Cost",
    await renderCostSection(ctx, item),
  ].join("\n\n");
}

/** Each role's attempts, tokens and estimated cost as a table, the total, and what the cost means; the release comment shows it too. */
export async function renderCostSection(ctx: Pick<HandlerContext, "db">, item: WorkItemRow): Promise<string> {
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
