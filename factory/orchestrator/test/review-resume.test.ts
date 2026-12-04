/**
 * add-reviewer task 4.9: owner commands while a work item is reviewing, `/status` with review
 * rounds and limits, and resuming in and after Review. On the work-item fixture (a temp remote, a
 * FakeForge, the real ledger), with the command handler against fake Step Functions and ECS clients.
 */
import { listAttempts, listComments, listTasks, markTaskDone, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole, type Role } from "@ceh/factory-roles";
import { yamlLimits } from "@ceh/factory-roles/testing";
import { testTarget } from "@ceh/factory-target/testing";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cloudApprover, cloudReviser, NotApplicable, type TaskTokens } from "../src/approval.ts";
import { handleCommand, type CommandContext, type CommandOutcome } from "../src/commands/handle.ts";
import { adopt, type Adoption } from "../src/intake.ts";
import { openPr } from "../src/open-pr.ts";
import { review, reviewReopener } from "../src/review.ts";
import { buildTask, classified, codeFor, currentWorkItem, useBuildHarness } from "./build-harness.ts";
import { EXECUTION, FakeEcsTasks, FakeExecutions, NEW_EXECUTION } from "./fake-executions.ts";
import type { FakeStep } from "./fake-role-runner.ts";
import { APPROVE, builtWorkItem as builtFixture, finding, ownerPush, reviewed } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, git, ISSUE, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const f = useWorkItemFixture("review_resume");
const builds = useBuildHarness(f);
const SHA = "0123456789abcdef0123456789abcdef01234567";
const GUIDANCE = "keep the old error message";

class NoTaskTokens implements TaskTokens {
  succeed(): Promise<void> {
    return Promise.reject(new Error("no task token in these tests"));
  }
  fail(): Promise<void> {
    return Promise.resolve();
  }
}

let executions: FakeExecutions;
let roles: { proposalAuthor: Role; architect: Role };

beforeAll(async () => {
  roles = { proposalAuthor: await loadRole("proposal-author", TARGET), architect: await loadRole("architect", TARGET) };
});

beforeEach(() => {
  executions = new FakeExecutions();
});

const base = () => ({ db: f.db.pool, forge: f.forge, target: TARGET });

function commandContext(): CommandContext {
  const taskTokens = new NoTaskTokens();
  return {
    ...base(),
    approve: cloudApprover({ ...base(), taskTokens }),
    revise: cloudReviser({ ...base(), taskTokens }),
    question: { runRole: () => Promise.reject(new Error("no session")), proposalAuthor: roles.proposalAuthor, architect: roles.architect },
    executions,
    ecsTasks: new FakeEcsTasks(),
  };
}

async function owner(body: string): Promise<CommandOutcome & { commentId: number }> {
  const { id } = f.forge.addComment({ issueNumber: ISSUE.number, author: TARGET.owner, body });
  return { ...(await handleCommand(commandContext(), ISSUE.number, id)), commentId: id };
}

/** Built through PLAN3, as a cloud execution's work item. */
async function builtInTheCloud(): Promise<WorkItemRow> {
  const workItem = await builtFixture(f, builds);
  await f.db.pool.query("UPDATE work_items SET execution_arn = $2 WHERE id = $1", [workItem.id, EXECUTION]);
  executions.statuses.set(EXECUTION, "RUNNING");
  return currentWorkItem(f);
}

async function runReview(steps: FakeStep[]) {
  const r = builds.review(steps);
  return { outcome: await review(r.ctx, await currentWorkItem(f)), calls: r.calls };
}

const adoptContext = () => ({ ...base(), reopenReview: reviewReopener({ repo: f.repo, home: f.home, committer: BOT }) });

/** `/resume` once the execution has ended, then Adopt in the new execution. */
async function resume(text = ""): Promise<Adoption> {
  executions.statuses.set(EXECUTION, "FAILED");
  const outcome = await owner(`/resume ${text}`.trim());
  expect(outcome.outcome).toBe("applied");
  return adopt(adoptContext(), { issueNumber: ISSUE.number, executionArn: NEW_EXECUTION });
}

function entered(adoption: Adoption): Extract<Adoption, { kind: "entered" }> {
  if (adoption.kind !== "entered") throw new Error(`not adopted: ${adoption.reason}`);
  return adoption;
}

const replies = (): string[] => f.forge.comments.filter((c) => c.issueNumber === ISSUE.number).map((c) => c.body);

async function rebuilt(tasks: readonly string[]): Promise<void> {
  const workItem = await currentWorkItem(f);
  for (const task of tasks) await markTaskDone(f.db.pool, workItem.id, task, SHA);
}

describe("commands while reviewing", { timeout: 120_000 }, () => {
  it("Scenario: Command while reviewing gets the busy reply", async () => {
    await builtInTheCloud();
    let busy: CommandOutcome | undefined;
    const during: FakeStep = {
      ...APPROVE,
      during: async () => {
        busy = await owner("/revise use a cookie");
      },
    };

    const { outcome } = await runReview([during]);

    expect(busy?.outcome).toBe("busy");
    expect(replies().at(-1)).toContain("`reviewing` is running, so your `/revise` was not applied and is not kept");
    expect(replies().at(-1)).toContain("/revise use a cookie");
    // The review goes on unchanged.
    expect(outcome.kind).toBe("approve");
    expect((await currentWorkItem(f)).state).toBe("reviewing");
  });

  it("Scenario: Status during review", async () => {
    await builtInTheCloud();
    await runReview([reviewed("changes-requested", [finding("major", "1.2")]), classified("bug", "Fixable.")]);
    await rebuilt(["1.2"]);
    let status: string | undefined;
    const during: FakeStep = {
      ...APPROVE,
      during: async () => {
        await owner("/status");
        status = replies().at(-1);
      },
    };

    await runReview([during]);

    expect(status).toContain("`reviewing`");
    expect(status).toContain("1 of 2 review rounds");
    expect(status).toContain("Nothing waits for you");
  });

  it("Scenario: Status names the limit of the last failure", async () => {
    await builtInTheCloud();
    await runReview([{ fail: new AttemptFailed("budget", "error_max_budget_usd") }]);
    expect((await currentWorkItem(f)).state).toBe("escalated");

    await owner("/status");

    const status = replies().at(-1) ?? "";
    const { maxBudgetUsd } = yamlLimits("reviewer.yaml");
    for (const text of ["`reviewer`", "`maxBudgetUsd`", `$${maxBudgetUsd.toFixed(2)}`]) expect(status, text).toContain(text);
  });
});

describe("resuming in and after Review", { timeout: 120_000 }, () => {
  it("Scenario: Resume after a review escalation needs guidance", async () => {
    await builtInTheCloud();
    await runReview([reviewed("changes-requested", [finding("major", "2.1")]), classified("spec-ambiguity", "Is a book without lookups reported?")]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing" });
    executions.statuses.set(EXECUTION, "FAILED");

    const outcome = await owner("/resume");

    expect(outcome.outcome).toBe("refused");
    expect(executions.starts).toEqual([]);
    const reply = replies().at(-1) ?? "";
    expect(reply).toContain("Re: `/resume`");
    expect(reply).toContain("`/resume <what they should change>`");
  });

  it("Scenario: Resume during review runs the reviewer again", async () => {
    await builtInTheCloud();
    const abortDuring: FakeStep = {
      ...APPROVE,
      during: async () => {
        expect((await owner("/abort")).outcome).toBe("applied");
      },
    };
    await expect(runReview([abortDuring])).rejects.toThrow();
    expect(await currentWorkItem(f)).toMatchObject({ state: "aborted", stoppedIn: "reviewing" });

    const adoption = entered(await resume());

    expect(adoption).toMatchObject({ entry: "review", tasks: [], workItem: { state: "reviewing" } });
    const again = await runReview([APPROVE]);
    expect(again.outcome.kind).toBe("approve");
    expect(again.calls.map((call) => call.role)).toEqual(["reviewer"]);
    const reviewers = (await listAttempts(f.db.pool, adoption.workItem.id)).filter((attempt) => attempt.role === "reviewer");
    expect(reviewers.map((attempt) => attempt.outcome)).toEqual(["aborted", "succeeded"]);
    expect((await listTasks(f.db.pool, adoption.workItem.id)).every((task) => task.status === "done")).toBe(true);
  });

  it("Scenario: Review of an older head is not reused", async () => {
    await builtInTheCloud();
    // The review approves; the owner aborts before the pull request opens, and pushes a commit.
    expect((await runReview([APPROVE])).outcome.kind).toBe("approve");
    expect((await owner("/abort")).outcome).toBe("applied");
    const head = ownerPush(f);

    const adoption = entered(await resume());

    expect(adoption).toMatchObject({ entry: "review", workItem: { state: "reviewing" } });
    // The old approval opens no pull request.
    await expect(openPr({ ...base(), store: builds.store() }, await currentWorkItem(f))).rejects.toBeInstanceOf(NotApplicable);
    // The reviewer runs again, on the new head, and its approval opens the pull request.
    const again = await runReview([APPROVE]);
    expect(again.outcome.kind).toBe("approve");
    expect(again.calls.map((call) => call.role)).toEqual(["reviewer"]);
    expect(again.calls[0]?.item.prompt).toContain(head);
    expect(await openPr({ ...base(), store: builds.store() }, await currentWorkItem(f))).toMatchObject({ kind: "advance", workItem: { state: "pr-open" } });
    expect(f.forge.pullRequests).toHaveLength(1);
    expect(f.forge.pullRequests[0]?.body).toContain("Review approved in round 1.");
  });

  it("Scenario: Resume after a review escalation starts a fix round", async () => {
    await builtInTheCloud();
    const bug = classified("bug", "Fixable.");
    await runReview([reviewed("changes-requested", [finding("major", "1.2")]), bug]);
    await rebuilt(["1.2"]);
    await runReview([reviewed("changes-requested", [finding("major", "1.1")]), bug]);
    await rebuilt(["1.1"]);
    const third = finding("major", "2.1", "code", "The report changed the old error message.");
    await runReview([reviewed("changes-requested", [third])]);
    expect(await currentWorkItem(f)).toMatchObject({ state: "escalated", stoppedIn: "reviewing", reviewRounds: 3 });

    const adoption = entered(await resume(GUIDANCE));

    expect(adoption).toMatchObject({ entry: "build", tasks: ["2.1"], workItem: { state: "build", reviewRounds: 0 } });
    expect(git(f.remote, "show", `refs/heads/${CHANGE_ID}:${CHANGE}/tasks.md`)).toContain("- [ ] 2.1 Report the import");
    // The first build role for 2.1 gets the guidance and the findings.
    const h = builds.create([codeFor("app/domain/src/report.ts")]);
    expect((await buildTask(f, h, "2.1")).at(-1)?.kind).toBe("done");
    expect(h.build.calls.map((call) => call.next.role)).toEqual(["implementer"]);
    expect(h.build.calls[0]?.input.ownerGuidance).toBe(GUIDANCE);
    expect(h.build.calls[0]?.input.reviewFindings).toEqual([third]);
    const resumeComment = (await listComments(f.db.pool, adoption.workItem.id)).find((comment) => comment.verb === "resume");
    expect((await listAttempts(f.db.pool, adoption.workItem.id)).filter((attempt) => attempt.role === "implementer").at(-1)?.commentIds).toEqual([resumeComment?.id]);
    // Review runs once 2.1 is done, as round 1 again.
    const again = await runReview([reviewed("changes-requested", [finding("major", "2.1")]), bug]);
    expect(again.outcome).toMatchObject({ kind: "fix-round", workItem: { reviewRounds: 1 } });
  });
});
