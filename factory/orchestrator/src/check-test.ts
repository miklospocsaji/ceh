/**
 * CheckTest (add-test-deploy design, "CheckTest"): after SynthTest and DeployTest, it reads both
 * outcomes, runs the smoke check, and decides.
 *
 * - **Deployed:** the smoke URL answered 200 with the commit pushed to `test`. The deploy attempt
 *   closes with `{ commit }`, the work item is `pr-open` again and keeps `test`, and the issue and
 *   the pull request each get one comment.
 * - **Deploy again** (exit 22): an `infra` failure, or a task that left no outcome, when no earlier
 *   deploy since the work item took `test` failed that way.
 * - **Escalate** (exit 3): any other failure, and a second infra one. A refused assembly escalates
 *   without the classifier. The comment names the step, the commit, the label and the end of the
 *   log; no task is reopened, and `test` is freed.
 *
 * One attempt per deploy, role `deploy`, opened by PrepareTest; its failure reason names the step.
 */
import { mkdir } from "node:fs/promises";
import { ClassificationResult, DeployOutcome, DeployInput } from "@ceh/factory-artifacts";
import {
  closeAttempt,
  heldEnvironment,
  listAttempts,
  openAttempt,
  setAttemptClassification,
  setWorkItemState,
  type AttemptRow,
  type FailureReason,
  type WorkItemRow,
} from "@ceh/factory-ledger";
import { AttemptFailed, renderClassifierPrompt, type DeployStep, type Role, type RunRole } from "@ceh/factory-roles";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import type { ArtifactStore } from "./build-io.ts";
import { classificationOf } from "./design-flaw.ts";
import { deployInputKey, deployOutcomeKey, synthOutcomeKey } from "./deploy-io.ts";
import { escalateWith } from "./escalation.ts";
import { fence } from "./evidence.ts";
import type { HandlerContext } from "./handler.ts";
import { DEPLOY_ROLE, DEPLOYING_TEST } from "./prepare-test.ts";
import { freeTest, TEST_ENVIRONMENT } from "./test-environment.ts";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The smoke check asks every 5 s for 2 minutes, each request with a 10 s timeout. */
export const SMOKE_INTERVAL_MS = 5_000;
export const SMOKE_TIMEOUT_MS = 120_000;
export const SMOKE_REQUEST_TIMEOUT_MS = 10_000;
/** How much of a step's log an escalation comment quotes: its end. */
export const COMMENT_LOG_LIMIT = 4 * 1024;

const PR_OPEN = "pr-open";

export interface CheckTestContext extends HandlerContext {
  store: ArtifactStore;
  /** For freeing `test` when the work item escalates. */
  taskTokens: TaskTokens;
  runRole: RunRole;
  classifier: Role;
  /** The task's home; the classifier, which has no tools, gets a folder under it. */
  home: string;
  fetch: Fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export type CheckTestOutcome =
  | { kind: "deployed"; workItem: WorkItemRow; commit: string }
  | { kind: "deploy-again"; workItem: WorkItemRow }
  | { kind: "escalate"; workItem: WorkItemRow; reason: string };

type DeployFailureReason = Extract<FailureReason, "synth-failed" | "assembly-refused" | "deploy-failed" | "smoke-failed" | "no-outcome">;

/** A failed deploy: the step, why, and the end of the step's log. */
interface Failure {
  step: DeployStep;
  reason: DeployFailureReason;
  detail: string;
  log: string;
}

export async function checkTest(ctx: CheckTestContext, item: WorkItemRow): Promise<CheckTestOutcome> {
  if (item.state !== DEPLOYING_TEST) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not deploying to test`);
  const held = await heldEnvironment(ctx.db, item.id);
  if (held?.name !== TEST_ENVIRONMENT || held.heldSince === null) throw new NotApplicable(`work item ${item.changeId} does not hold the test environment`);
  const deploys = (await listAttempts(ctx.db, item.id)).filter((attempt) => attempt.state === DEPLOYING_TEST && attempt.role === DEPLOY_ROLE);
  const attempt = deploys.find((candidate) => candidate.endedAt === null);
  if (attempt === undefined) throw new NotApplicable(`work item ${item.changeId} has no deploy running; PrepareTest opens one`);
  const input = DeployInput.parse(JSON.parse(await ctx.store.get(deployInputKey(item.changeId, attempt.n))));

  const failure = (await readFailure(ctx, item, attempt.n)) ?? (await smokeCheck(ctx, ctx.target.environments.test.smoke, input.commit));
  if (failure === undefined) return deployedOutcome(ctx, item, attempt, input.commit);

  await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: failure.reason });
  if (failure.reason === "assembly-refused") return escalate(ctx, item, input.commit, attempt.n, failure, undefined);

  const label = failure.reason === "no-outcome" ? { kind: "infra", evidence: failure.detail } : await classify(ctx, item, attempt, input.commit, failure);
  await setAttemptClassification(ctx.db, attempt.id, label);
  if (label.kind === "infra") {
    const heldSince = held.heldSince;
    const earlier = deploys.filter((other) => other.id !== attempt.id && other.startedAt >= heldSince && other.outcome === "failed" && classificationOf(other)?.kind === "infra");
    if (earlier.length === 0) return { kind: "deploy-again", workItem: item };
  }
  return escalate(ctx, item, input.commit, attempt.n, failure, label);
}

/** The deploy's failure from its two outcomes; undefined when both passed. Synth's decides first. */
async function readFailure(ctx: CheckTestContext, item: WorkItemRow, n: number): Promise<Failure | undefined> {
  for (const [step, key] of [
    ["synth", synthOutcomeKey(item.changeId, n)],
    ["deploy", deployOutcomeKey(item.changeId, n)],
  ] as const) {
    if (!(await ctx.store.exists(key))) {
      return { step, reason: "no-outcome", detail: `the ${step} task left no outcome after its retries`, log: "" };
    }
    const outcome = DeployOutcome.parse(JSON.parse(await ctx.store.get(key)));
    if (outcome.passed) continue;
    const reason = step === "synth" ? "synth-failed" : outcome.reason === "assembly-refused" ? "assembly-refused" : "deploy-failed";
    return { step, reason, detail: outcome.detail ?? outcome.reason ?? `the ${step} step failed`, log: outcome.log };
  }
  return undefined;
}

/**
 * Asks the smoke URL until it answers 200 with a JSON body whose `commit` is the deployed one,
 * for up to 2 minutes. No redirect is followed, and only the status and `commit` are read: the
 * body never reaches a comment. Undefined when it passed.
 */
async function smokeCheck(ctx: Pick<CheckTestContext, "fetch" | "now" | "sleep">, url: string, commit: string): Promise<Failure | undefined> {
  const start = ctx.now();
  let last: string;
  for (;;) {
    try {
      const response = await ctx.fetch(url, { redirect: "manual", signal: AbortSignal.timeout(SMOKE_REQUEST_TIMEOUT_MS), headers: { accept: "application/json" } });
      if (response.status === 200) {
        const body: unknown = await response.json().catch(() => undefined);
        const answered = typeof body === "object" && body !== null && "commit" in body ? body.commit : undefined;
        if (answered === commit) return undefined;
        last = typeof answered === "string" ? "200 with another commit" : "200 with no commit";
      } else {
        await response.body?.cancel();
        last = `status ${String(response.status)}`;
      }
    } catch (error) {
      last = `no answer (${error instanceof Error ? error.name : "error"})`;
    }
    if (ctx.now() - start + SMOKE_INTERVAL_MS > SMOKE_TIMEOUT_MS) break;
    await ctx.sleep(SMOKE_INTERVAL_MS);
  }
  const detail = `${url} did not answer 200 with the commit ${commit} within ${String(SMOKE_TIMEOUT_MS / 60_000)} minutes; its last answer: ${last}`;
  return { step: "smoke", reason: "smoke-failed", detail, log: `${detail}\n` };
}

async function deployedOutcome(ctx: CheckTestContext, item: WorkItemRow, attempt: AttemptRow, commit: string): Promise<CheckTestOutcome> {
  const { web } = ctx.target.environments.test;
  const body = [
    `Deployed \`${item.changeId}\` to \`test\`: ${web} runs commit ${commit}, the default branch with this change merged in.`,
    `\`test\` stays with this work item until issue #${String(item.issueNumber)} closes, as merging its pull request does, or until it is stopped with \`/abort\`. Other work items wait for it until then.`,
  ].join("\n\n");
  await ctx.forge.comment(item.issueNumber, body);
  const pullRequest = await ctx.forge.findPullRequest(item.branch);
  if (pullRequest !== undefined) await ctx.forge.comment(pullRequest.number, body);
  await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result: { commit } });
  const workItem = await setWorkItemState(ctx.db, item.id, PR_OPEN, { from: DEPLOYING_TEST });
  return { kind: "deployed", workItem, commit };
}

/** Runs the failure classifier on the failed step; a failed classifier counts as `bug`, which escalates. */
async function classify(ctx: CheckTestContext, item: WorkItemRow, deploy: AttemptRow, commit: string, failure: Failure): Promise<{ kind: string; evidence: string }> {
  const worktree = `${ctx.home}/classify-deploy`;
  await mkdir(worktree, { recursive: true });
  const attempt = await openAttempt(ctx.db, { workItemId: item.id, state: DEPLOYING_TEST, role: ctx.classifier.name });
  const prompt = renderClassifierPrompt({ changeId: item.changeId, deploy: { step: failure.step, n: deploy.n, commit, log: failure.log.trim() === "" ? failure.detail : failure.log } });
  try {
    const label = ClassificationResult.parse(
      await ctx.runRole(ctx.classifier, { id: item.id, changeId: item.changeId, worktree, issue: { title: "", body: "" }, changeFiles: [], specs: [], prompt, attemptId: attempt.id }),
    );
    await closeAttempt(ctx.db, attempt.id, { outcome: "succeeded", result: label });
    return label;
  } catch (error) {
    const reason: FailureReason = error instanceof AttemptFailed ? error.reason : "error";
    await closeAttempt(ctx.db, attempt.id, { outcome: "failed", failureReason: reason });
    if (!(error instanceof AttemptFailed)) throw error;
    return { kind: "bug", evidence: `The failure classifier failed with \`${reason}\`, so the failure goes to the owner.` };
  }
}

/** The end of a log, cut at a line where it can be. */
function logTail(log: string): string {
  if (log.length <= COMMENT_LOG_LIMIT) return log;
  const tail = log.slice(-COMMENT_LOG_LIMIT);
  const newline = tail.indexOf("\n");
  return newline >= 0 && newline < tail.length - 1 ? tail.slice(newline + 1) : tail;
}

async function escalate(ctx: CheckTestContext, item: WorkItemRow, commit: string, n: number, failure: Failure, label: { kind: string; evidence: string } | undefined): Promise<CheckTestOutcome> {
  const labelText =
    failure.reason === "assembly-refused"
      ? "The deployer refused the assembly, so it was not classified and is not deployed again."
      : label?.kind === "infra"
        ? `The failure was labelled \`infra\` again after a deploy that failed the same way, so it is not deployed a third time. ${label.evidence}`
        : `The failure classifier labelled it \`${label?.kind ?? "bug"}\`: ${label?.evidence ?? ""}`;
  const log = logTail(failure.log);
  const body = [
    `The factory escalated \`${item.changeId}\` to the owner: deploy ${String(n)} to \`test\`, of commit ${commit}, failed at the \`${failure.step}\` step. ${failure.step === "smoke" ? "" : `${failure.detail}.`}`.trim(),
    labelText.trim(),
    log.trim() === "" ? `The \`${failure.step}\` step left no log.` : `The end of the \`${failure.step}\` step's log:\n\n${fence(log)}`,
    `No task was reopened, and \`test\` is free for the next work item. Push a fix to \`${item.branch}\` and reply \`/resume\`: the new head is reviewed, then deployed again.`,
  ].join("\n\n");
  const transition = await escalateWith(ctx, item, body, `deploy ${String(n)} failed at ${failure.step}: ${failure.reason}${label === undefined ? "" : `, labelled ${label.kind}`}`);
  await freeTest({ db: ctx.db, target: ctx.target, taskTokens: ctx.taskTokens }, item);
  if (transition.kind !== "escalate") throw new Error("escalateWith did not escalate");
  return { kind: "escalate", workItem: transition.workItem, reason: transition.reason };
}
