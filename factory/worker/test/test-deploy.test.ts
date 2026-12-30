/**
 * The test deploy's worker states (add-test-deploy tasks 4.1, 4.3, 4.5 and 4.6): `runWorker` for
 * `acquire-test`, `prepare-test` and `check-test`, and `check-qa` (add-qa-explorer task 7.1), on
 * the deploy fixture's bare remote, ledger, store and fake Step Functions client.
 */
import { DeployInput } from "@ceh/factory-artifacts";
import { environmentStatus, findOpenApproval, findWorkItemByIssue, LedgerRecorder } from "@ceh/factory-ledger";
import { ACQUIRED_OUTPUT, deployInputKey, deployOutcomeKey, qaMessagesKey, qaOutcomeKey, qaReportKey, synthOutcomeKey, TEST_ENVIRONMENT } from "@ceh/factory-orchestrator";
import { loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, describe, expect, it } from "vitest";
import { createFakeRoleRunner, type FakeStep } from "../../orchestrator/test/fake-role-runner.ts";
import { BOT, git } from "../../orchestrator/test/work-item-fixture.ts";
import { classified } from "../../orchestrator/test/build-harness.ts";
import { changeIdOf, pushChange, reviewedWorkItem, TARGET, useDeployFixture } from "../../orchestrator/test/deploy-fixture.ts";
import { FakeExecutions } from "../../orchestrator/test/fake-executions.ts";
import { acceptedWorkItem } from "../../orchestrator/test/release-fixture.ts";
import { ACQUIRE_TEST_FAILURE, AWAIT_ACCEPTANCE_FAILURE, CHECK_QA_FAILURE, TRIAGE_FAILURE, runWorker, WORKER_EXIT, type WorkerDeps, type WorkerRoles } from "../src/worker.ts";

const f = useDeployFixture("worker_test_deploy");

let role: Role;
let roles: WorkerRoles;

beforeAll(async () => {
  const names = ["proposal-author", "architect", "design-reviewer", "planner", "test-author", "implementer", "failure-classifier", "reviewer", "qa-explorer"] as const;
  const [proposalAuthor, architect, designReviewer, planner, testAuthor, implementer, classifier, reviewer, qaExplorer] = await Promise.all(names.map((name) => loadRole(name, TARGET)));
  if (!proposalAuthor || !architect || !designReviewer || !planner || !testAuthor || !implementer || !classifier || !reviewer || !qaExplorer) throw new Error("a role config is missing");
  role = proposalAuthor;
  roles = { architect, designReviewer, planner, testAuthor, implementer, classifier, reviewer, qaExplorer };
});

async function run(argv: string[], overrides: Partial<WorkerDeps> = {}, steps: FakeStep[] = []): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  const code = await runWorker(argv, {
    db: f.db.pool,
    forge: f.forge,
    target: TARGET,
    runRole: fake.runRole,
    role,
    roles,
    store: f.store,
    cloneUrl: f.remote,
    home: f.home,
    committer: BOT,
    taskTokens: f.tokens,
    out: (text) => (out += text),
    err: (text) => (err += text),
    ...overrides,
  });
  return { code, out, err };
}

const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const stateOf = async (issueNumber: number) => (await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber))?.state;

describe("factory-worker acquire-test", () => {
  it("takes a free test, answering its token, and exits 0", async () => {
    await reviewedWorkItem(f, 40);

    const { code, out } = await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("holds test");
    expect(f.tokens.successes).toEqual([{ taskToken: "token-40", output: ACQUIRED_OUTPUT }]);
    expect(f.tokens.failures).toEqual([]);
  });

  it("leaves the token of a work item that waits unanswered, and exits 0", async () => {
    await reviewedWorkItem(f, 40);
    await reviewedWorkItem(f, 41);
    await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });

    const { code, out } = await run(["acquire-test", "--issue", "41"], { taskToken: "token-41" });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("held by #40");
    expect(f.tokens.successes.map((success) => success.taskToken)).toEqual(["token-40"]);
    expect(f.tokens.failures).toEqual([]);
    expect(await stateOf(41)).toBe("awaiting-test");
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([41]);
  });

  it("refuses to run without its task token", async () => {
    await reviewedWorkItem(f, 40);
    const { code, err } = await run(["acquire-test", "--issue", "40"]);
    expect(code).toBe(WORKER_EXIT.invalid);
    expect(err).toContain("FACTORY_TASK_TOKEN");
  });

  it("fails the task with a fixed cause for a work item that is not waiting for test", async () => {
    await reviewedWorkItem(f, 40, "reviewing");
    const { code } = await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });
    expect(code).toBe(WORKER_EXIT.invalid);
    expect(f.tokens.failures).toEqual([{ taskToken: "token-40", ...ACQUIRE_TEST_FAILURE }]);
  });
});

describe("factory-worker prepare-test", { timeout: 60_000 }, () => {
  it("pushes test for the holder from a fresh clone, and exits 0", async () => {
    await reviewedWorkItem(f, 40);
    await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });

    const { code } = await run(["prepare-test", "--issue", "40"]);

    expect(code).toBe(WORKER_EXIT.ok);
    expect(await stateOf(40)).toBe("deploying-test");
    expect(f.forge.forcedPushes.map((push) => push.branch)).toEqual([TARGET.environments.test.branch]);
  });

  it("exits 3 when the head is not the reviewed one, and 2 for a work item without test", async () => {
    await reviewedWorkItem(f, 40);
    await reviewedWorkItem(f, 41);
    await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });
    await run(["acquire-test", "--issue", "41"], { taskToken: "token-41" });

    expect((await run(["prepare-test", "--issue", "41"])).code).toBe(WORKER_EXIT.invalid);

    pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");
    expect((await run(["prepare-test", "--issue", "40"])).code).toBe(WORKER_EXIT.escalated);
    // Escalating freed test, which went to #41.
    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.forge.forcedPushes).toEqual([]);
  });
});

describe("factory-worker check-test", { timeout: 60_000 }, () => {
  const PASSED = JSON.stringify({ passed: true, log: "" });
  const FAILED = JSON.stringify({ passed: false, reason: "deploy-failed", detail: "cdk deploy exited 1", log: "Rate exceeded\n" });

  async function deployedTo(n = 1): Promise<string> {
    if ((await stateOf(40)) === undefined) {
      await reviewedWorkItem(f, 40);
      await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });
    }
    await run(["prepare-test", "--issue", "40"]);
    return DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(changeIdOf(40), n)))).commit;
  }

  const clock = () => {
    let now = 0;
    return { now: () => now, sleep: (ms: number) => ((now += ms), Promise.resolve()) };
  };

  it("exits 0 once the smoke URL answers the deployed commit", async () => {
    const commit = await deployedTo();
    await f.store.put(synthOutcomeKey(changeIdOf(40), 1), PASSED);
    await f.store.put(deployOutcomeKey(changeIdOf(40), 1), PASSED);
    const fetch = () => Promise.resolve(Response.json({ commit }));

    const { code } = await run(["check-test", "--issue", "40"], { fetch, ...clock() });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(await stateOf(40)).toBe("qa");
  });

  it("exits 22 on a first infra failure, and 3 on the second", async () => {
    await deployedTo();
    await f.store.put(synthOutcomeKey(changeIdOf(40), 1), PASSED);
    await f.store.put(deployOutcomeKey(changeIdOf(40), 1), FAILED);
    const fetch = () => Promise.resolve(new Response(null, { status: 500 }));

    expect((await run(["check-test", "--issue", "40"], { fetch, ...clock() }, [classified("infra", "Rate exceeded")])).code).toBe(WORKER_EXIT.deployAfterWait);

    await deployedTo(3);
    await f.store.put(synthOutcomeKey(changeIdOf(40), 3), PASSED);
    await f.store.put(deployOutcomeKey(changeIdOf(40), 3), FAILED);
    expect((await run(["check-test", "--issue", "40"], { fetch, ...clock() }, [classified("infra", "Rate exceeded")])).code).toBe(WORKER_EXIT.escalated);
    expect((await status()).holder).toBeUndefined();
  });
});

describe("factory-worker check-test on a refused template (add-release-checks task 1.5)", { timeout: 60_000 }, () => {
  it("Scenario: Refused template deploys nothing", async () => {
    await reviewedWorkItem(f, 40);
    await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });
    await run(["prepare-test", "--issue", "40"]);
    const detail = "resource-type: VocabApp-test: resource `Intruder` has the type `AWS::IAM::User`, which the target does not list";
    await f.store.put(synthOutcomeKey(changeIdOf(40), 1), JSON.stringify({ passed: true, log: "" }));
    // What factory-deploy writes for it (deploy.test.ts, the same scenario).
    await f.store.put(deployOutcomeKey(changeIdOf(40), 1), JSON.stringify({ passed: false, reason: "assembly-refused", detail, log: "" }));

    // No classifier step is scripted, so a session would fail the test.
    const { code } = await run(["check-test", "--issue", "40"], { fetch: () => Promise.reject(new Error("no smoke check")) }, []);

    expect(code).toBe(WORKER_EXIT.escalated);
    expect(await stateOf(40)).toBe("escalated");
    const comment = f.forge.comments.filter((entry) => entry.issueNumber === 40).at(-1)?.body;
    expect(comment).toContain("resource-type");
    expect(comment).toContain("Intruder");
  });
});

describe("factory-worker escalate frees test", { timeout: 60_000 }, () => {
  it("Scenario: Escalation frees test", async () => {
    await reviewedWorkItem(f, 40);
    await reviewedWorkItem(f, 41);
    await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });
    await run(["acquire-test", "--issue", "41"], { taskToken: "token-41" });
    await run(["prepare-test", "--issue", "40"]);

    // The deployer task crashed and its retries are used up.
    const { code } = await run(["escalate", "--issue", "40", "--reason", "worker-failed"]);

    expect(code).toBe(WORKER_EXIT.ok);
    expect(await stateOf(40)).toBe("escalated");
    expect((await status()).holder?.issueNumber).toBe(41);
    expect(f.tokens.successes.map((success) => success.taskToken)).toEqual(["token-40", "token-41"]);
  });
});

describe("factory-worker check-qa", { timeout: 60_000 }, () => {
  const PASSED = JSON.stringify({ passed: true, log: "" });
  const EVIDENCE = { qaEvidenceUrl: "https://d1234abcd.cloudfront.net" };
  const CLEAN = {
    scenarios: ["Thing is shown", "Thing is listed", "Thing is renamed on mobile"].flatMap((scenario) =>
      ["desktop", "mobile"].map((viewport) => ({ scenario, viewport, status: "pass", skipReason: null, steps: ["open"], screenshots: [], note: "Seen" })),
    ),
    findings: [],
  };

  /** #40 deployed and smoke-checked: in `qa`, QA attempt 1 open. */
  async function inQa(): Promise<void> {
    await reviewedWorkItem(f, 40);
    await run(["acquire-test", "--issue", "40"], { taskToken: "token-40" });
    await run(["prepare-test", "--issue", "40"]);
    const { commit } = DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(changeIdOf(40), 1))));
    await f.store.put(synthOutcomeKey(changeIdOf(40), 1), PASSED);
    await f.store.put(deployOutcomeKey(changeIdOf(40), 1), PASSED);
    let now = 0;
    const smoke = { fetch: () => Promise.resolve(Response.json({ commit })), now: () => now, sleep: (ms: number) => ((now += ms), Promise.resolve()) };
    expect((await run(["check-test", "--issue", "40"], smoke)).code).toBe(WORKER_EXIT.ok);
    expect(await stateOf(40)).toBe("qa");
  }

  it("answers its token with exit 0 and no tasks on a clean report, and exits 0", async () => {
    await inQa();
    await f.store.put(qaMessagesKey(changeIdOf(40), 1), "");
    await f.store.put(qaReportKey(changeIdOf(40), 1), JSON.stringify(CLEAN));
    await f.store.put(qaOutcomeKey(changeIdOf(40), 1), JSON.stringify({ passed: true }));

    const { code, out } = await run(["check-qa", "--issue", "40"], { taskToken: "token-qa", ...EVIDENCE });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("clean");
    expect(f.tokens.successes.at(-1)).toEqual({ taskToken: "token-qa", output: JSON.stringify({ exitCode: 0, tasks: [] }) });
    expect(await stateOf(40)).toBe("awaiting-acceptance");
  });

  it("await-acceptance stores its token as an acceptance approval, comments, and leaves the task paused (add-acceptance-release task 4.1)", async () => {
    await inQa();
    await f.store.put(qaMessagesKey(changeIdOf(40), 1), "");
    await f.store.put(qaReportKey(changeIdOf(40), 1), JSON.stringify(CLEAN));
    await f.store.put(qaOutcomeKey(changeIdOf(40), 1), JSON.stringify({ passed: true }));
    await run(["check-qa", "--issue", "40"], { taskToken: "token-qa", ...EVIDENCE });
    const before = f.tokens.successes.length;

    const { code, out } = await run(["await-acceptance", "--issue", "40"], { taskToken: "token-acceptance" });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("awaits the owner's acceptance");
    const workItem = await findWorkItemByIssue(f.db.pool, TARGET.repository, 40);
    expect(await findOpenApproval(f.db.pool, workItem?.id ?? "")).toMatchObject({ kind: "acceptance", taskToken: "token-acceptance" });
    expect(f.tokens.successes).toHaveLength(before);
    expect(f.tokens.failures).toEqual([]);
    expect(f.forge.comments.filter((comment) => comment.issueNumber === 40).at(-1)?.body).toContain("Ready for acceptance");

    // Without a token it refuses; when it fails, the task fails with a fixed cause.
    expect((await run(["await-acceptance", "--issue", "40"])).code).toBe(WORKER_EXIT.invalid);
    const failed = await run(["await-acceptance", "--issue", "41"], { taskToken: "token-x" });
    expect(failed.code).not.toBe(WORKER_EXIT.ok);
    expect(f.tokens.failures).toEqual([{ taskToken: "token-x", ...AWAIT_ACCEPTANCE_FAILURE }]);
  });

  it("answers 23 for a retry, with no tasks", async () => {
    await inQa();
    await f.store.put(qaOutcomeKey(changeIdOf(40), 1), JSON.stringify({ passed: false, reason: "error", detail: "the session failed" }));

    const { code } = await run(["check-qa", "--issue", "40"], { taskToken: "token-qa", ...EVIDENCE });

    expect(code).toBe(WORKER_EXIT.qaRetry);
    expect(f.tokens.successes.at(-1)).toEqual({ taskToken: "token-qa", output: JSON.stringify({ exitCode: 23, tasks: [] }) });
  });

  it("answers 23 again for a session whose token was never answered, and takes no outcome as a failure after that (add-qa-skip-check task 4.2)", async () => {
    await inQa();
    await f.store.put(qaOutcomeKey(changeIdOf(40), 1), JSON.stringify({ passed: false, reason: "error", detail: "the session failed" }));
    const attempts = async () => (await f.db.pool.query<{ outcome: string | null }>("SELECT outcome FROM attempts WHERE role = 'qa-explorer' ORDER BY id")).rows.map((row) => row.outcome);
    const succeed = f.tokens.succeed.bind(f.tokens);
    f.tokens.succeed = () => Promise.reject(new Error("Step Functions is down"));
    expect((await run(["check-qa", "--issue", "40"], { taskToken: "token-1", ...EVIDENCE })).code).toBe(WORKER_EXIT.error);
    f.tokens.succeed = succeed;

    expect((await run(["check-qa", "--issue", "40"], { taskToken: "token-2", ...EVIDENCE })).code).toBe(WORKER_EXIT.qaRetry);
    expect(await attempts()).toEqual(["failed", null]);

    expect((await run(["check-qa", "--issue", "40"], { taskToken: "token-3", ...EVIDENCE })).code).toBe(WORKER_EXIT.qaRetry);
    expect(await attempts()).toEqual(["failed", "failed", null]);
  });

  it("refuses to run without its task token, and fails the task with a fixed cause without the evidence URL", async () => {
    await inQa();
    const missing = await run(["check-qa", "--issue", "40"], EVIDENCE);
    expect(missing.code).toBe(WORKER_EXIT.invalid);
    expect(missing.err).toContain("FACTORY_TASK_TOKEN");

    const unset = await run(["check-qa", "--issue", "40"], { taskToken: "token-qa" });
    expect(unset.code).toBe(WORKER_EXIT.error);
    expect(unset.err).toContain("FACTORY_QA_EVIDENCE_URL");
    expect(f.tokens.failures).toEqual([{ taskToken: "token-qa", ...CHECK_QA_FAILURE }]);
    expect(await stateOf(40)).toBe("qa");
  });
});

describe("factory-worker triage (add-acceptance-release task 4.3)", { timeout: 60_000 }, () => {
  it("needs its task token, and fails the task with a fixed cause on a work item that was not revised", async () => {
    await reviewedWorkItem(f, 40);
    expect((await run(["triage", "--issue", "40"])).code).toBe(WORKER_EXIT.invalid);

    const { code, err } = await run(["triage", "--issue", "40"], { taskToken: "token-triage" });

    expect(code).toBe(WORKER_EXIT.invalid);
    expect(err).toContain("not revised at acceptance");
    expect(f.tokens.failures).toEqual([{ taskToken: "token-triage", ...TRIAGE_FAILURE }]);
  });
});

describe("factory-worker command --pull-request (add-acceptance-release task 5.1)", { timeout: 60_000 }, () => {
  it("reads the closed pull request from the forge, and ignores one of no work item with exit 0", async () => {
    git(f.remote, "branch", "someone-elses-branch", "master");
    const pr = await f.forge.openPullRequest({ head: "someone-elses-branch", base: "master", title: "x", body: "" });
    f.forge.closePullRequest(pr.number);

    const { code, out } = await run(["command", "--pull-request", String(pr.number)]);

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain(`pull request #${String(pr.number)}`);
    expect(out).toContain("ignored");
    expect(f.forge.comments).toEqual([]);
  });
});

describe("factory-worker archive (add-acceptance-release task 6.1)", { timeout: 60_000 }, () => {
  it("archives the accepted change on its branch from a fresh clone, and exits 0", async () => {
    const { workItem, head } = await acceptedWorkItem(f, 40);

    const { code } = await run(["archive", "--issue", "40"]);

    expect(code).toBe(WORKER_EXIT.ok);
    const archived = git(f.remote, "rev-parse", `refs/heads/${workItem.branch}`);
    expect(git(f.remote, "rev-parse", `${archived}^`)).toBe(head);
    expect(await stateOf(40)).toBe("releasing");
  });

  it("exits 3 when the branch moved after acceptance, and 2 for a work item that is not releasing", async () => {
    await acceptedWorkItem(f, 40);
    await reviewedWorkItem(f, 41);

    expect((await run(["archive", "--issue", "41"])).code).toBe(WORKER_EXIT.invalid);
    pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");
    expect((await run(["archive", "--issue", "40"])).code).toBe(WORKER_EXIT.escalated);
    expect(await stateOf(40)).toBe("escalated");
  });
});

describe("factory-worker command /resume in releasing (fix-spec-length-at-release task 3.3)", { timeout: 60_000 }, () => {
  it("refuses it from a fresh clone when the archived branch was changed, and starts nothing", async () => {
    const { workItem, head } = await acceptedWorkItem(f, 40);
    expect((await run(["archive", "--issue", "40"])).code).toBe(WORKER_EXIT.ok);
    pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");
    expect((await run(["merge", "--issue", "40"])).code).toBe(WORKER_EXIT.escalated);
    f.forge.comments.length = 0;
    const executions = new FakeExecutions();
    executions.statuses.set(workItem.executionArn ?? "", "SUCCEEDED");
    const { id } = f.forge.addComment({ issueNumber: 40, author: TARGET.owner, body: "/resume" });

    const { code, out } = await run(["command", "--issue", "40", "--comment", String(id)], { executions });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("/resume refused");
    expect(executions.starts).toEqual([]);
    expect(f.forge.comments.map((comment) => comment.body)).toEqual([expect.stringContaining(`git switch -C ${workItem.branch} ${head}`)]);
  });
});

describe("factory-worker merge (add-acceptance-release task 6.2)", { timeout: 60_000 }, () => {
  it("exits 24 while the target's check is pending, then 0 once it merged", async () => {
    const { workItem, pr } = await acceptedWorkItem(f, 40);
    expect((await run(["archive", "--issue", "40"])).code).toBe(WORKER_EXIT.ok);
    const archived = git(f.remote, "rev-parse", `refs/heads/${workItem.branch}`);
    f.forge.setChecks(archived, [{ name: "check", source: "check-run", state: "pending", url: undefined }]);

    expect((await run(["merge", "--issue", "40"])).code).toBe(WORKER_EXIT.mergeAfterWait);
    f.forge.setChecks(archived, [{ name: "check", source: "check-run", state: "success", url: undefined }]);
    const { code, out } = await run(["merge", "--issue", "40"]);

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("is merged");
    expect(f.forge.merges.map((merged) => merged.number)).toEqual([pr]);
  });

  it("exits 3 when a check failed", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await run(["archive", "--issue", "40"]);
    f.forge.setChecks(git(f.remote, "rev-parse", `refs/heads/${workItem.branch}`), [{ name: "check", source: "check-run", state: "failure", url: undefined }]);

    expect((await run(["merge", "--issue", "40"])).code).toBe(WORKER_EXIT.escalated);
    expect(await stateOf(40)).toBe("escalated");
  });
});

describe("factory-worker prepare-prod and check-prod (add-acceptance-release task 6.4)", { timeout: 60_000 }, () => {
  it("deploys the default branch's head to production, and exits 0 once released, freeing test", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await run(["archive", "--issue", "40"]);
    f.forge.setChecks(git(f.remote, "rev-parse", `refs/heads/${workItem.branch}`), [{ name: "check", source: "check-run", state: "success", url: undefined }]);
    expect((await run(["merge", "--issue", "40"])).code).toBe(WORKER_EXIT.ok);

    expect((await run(["prepare-prod", "--issue", "40"])).code).toBe(WORKER_EXIT.ok);
    const { deploy } = JSON.parse(await f.store.get(`deploys/${workItem.changeId}/next.json`)) as { deploy: number };
    const input = DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(workItem.changeId, deploy))));
    expect(input).toMatchObject({ environment: "prod", branch: "master", commit: git(f.remote, "rev-parse", "refs/heads/master") });
    for (const key of [synthOutcomeKey(workItem.changeId, deploy), deployOutcomeKey(workItem.changeId, deploy)]) await f.store.put(key, JSON.stringify({ passed: true, log: "" }));
    const fetch = (url: string) => Promise.resolve(new Response(JSON.stringify({ commit: url === TARGET.environments.prod.smoke ? input.commit : "" }), { status: 200 }));

    const { code, out } = await run(["check-prod", "--issue", "40"], { fetch, sleep: () => Promise.resolve() });

    expect(code).toBe(WORKER_EXIT.ok);
    expect(out).toContain("is released");
    expect(await stateOf(40)).toBe("released");
    expect((await status()).holder).toBeUndefined();
  });
});
