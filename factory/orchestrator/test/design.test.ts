// Complexity routing, Design and the owner's design approval (add-build-loop task 3.5).
import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { closeApproval, closeAttempt, findOpenApproval, findWorkItemByIssue, latestEvent, LedgerRecorder, listAttempts, openAttempt, recordComment, reopenTask, setWorkItemState, storePlan, markTaskDone, type AttemptEnd, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole, renderPrompt, type Role } from "@ceh/factory-roles";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { approved, awaitApproval } from "../src/approval.ts";
import { design, MAX_DESIGN_ATTEMPTS, type DesignContext } from "../src/design.ts";
import { changeFileReader } from "../src/git.ts";
import type { ArtifactStore } from "../src/build-io.ts";
import { designCheckDue } from "../src/design-check.ts";
import { DESIGN_APPROVAL_INSTRUCTION } from "../src/summary.ts";
import { currentWorkItem, designWithChecks } from "./build-harness.ts";
import { createFakeBuildRunner, type FakeBuildStep } from "./fake-build-runner.ts";
import { createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { BOT, CHANGE, CHANGE_ID, changedFiles, git, identityOf, ISSUE, proposedWorkItem, remoteHead, SPEC, useWorkItemFixture } from "./work-item-fixture.ts";
import { testTarget } from "@ceh/factory-target/testing";

const REPOSITORY = "miklospocsaji/vocab";

const TARGET = testTarget();

const f = useWorkItemFixture("design");

const TOKEN = "AQB8AAAAKgAAAAMAAAAAAAAAAeDesignToken";

const DESIGN_MD = ["# Design", "", "## Overview", "", "Read vocab.db with node:sqlite and map each lookup to a word.", ""].join("\n");
const DESIGN_MD_2 = ["# Design", "", "## Overview", "", "Read vocab.db with node:sqlite; merge duplicate lookups by word and book.", ""].join("\n");
const DESIGN_RESULT = {
  summary: "Read vocab.db with node:sqlite and map each lookup to a word.",
  contracts: [],
  adrNeeded: ["0013: node:sqlite for reading vocab.db"],
  openQuestions: [],
};

const architectStep = (content = DESIGN_MD): FakeStep => ({ files: { "design.md": content }, result: DESIGN_RESULT });
const LOOKUP = "app/contracts/src/lookup.ts";
/** An architect that also writes a contract; its result names none, since git says which changed. */
const contractStep = (content = DESIGN_MD, contract = "export interface Lookup {\n  id: string;\n}\n"): FakeStep => ({
  // The fake writes relative to the change folder; the contracts live at the repository's root.
  files: { "design.md": content, [`../../../${LOOKUP}`]: contract },
  result: DESIGN_RESULT,
});
const TYPE_ERROR = "app/web/test/Lookup.test.tsx(3,7): error TS2741: Property 'book' is missing.";
/** A design check whose typecheck fails. */
const FAILED_CHECK: FakeBuildStep = { outcome: "failed", output: TYPE_ERROR };
const APPROVE: FakeStep = { result: { verdict: "approve", findings: [] } };
const finding = (summary: string) => ({ severity: "blocker", location: "design.md#Overview", summary });
const changesRequested = (summary: string): FakeStep => ({ result: { verdict: "changes-requested", findings: [finding(summary)] } });

const BLOCKER = "The design never says how duplicate lookups are merged.";

let architect: Role;
let designReviewer: Role;

beforeAll(async () => {
  architect = await loadRole("architect", TARGET);
  designReviewer = await loadRole("design-reviewer", TARGET);
});

function approvedContext() {
  return { db: f.db.pool, forge: f.forge, target: TARGET, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) };
}

function designContext(steps: FakeStep[]): { ctx: DesignContext; calls: ReturnType<typeof createFakeRoleRunner>["calls"] } {
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  return {
    ctx: { db: f.db.pool, forge: f.forge, target: TARGET, runRole: fake.runRole, architect, designReviewer, store: f.store, cloneUrl: f.remote, repo: f.repo, home: f.home, committer: BOT },
    calls: fake.calls,
  };
}

/** A proposal of the given complexity, approved by the owner and through Approved. */
async function approvedWorkItem(complexity: string): Promise<WorkItemRow> {
  const transition = await approved(approvedContext(), await proposedWorkItem(f, complexity));
  if (transition.kind !== "advance") throw new Error(`approved did not advance: ${JSON.stringify(transition)}`);
  return transition.workItem;
}

describe("Approved routes on x-complexity", { timeout: 30_000 }, () => {
  it("Scenario: Small change skips Design", async () => {
    const workItem = await proposedWorkItem(f, "small");
    const comments = f.forge.comments.length;

    const transition = await approved(approvedContext(), workItem);

    // Approved goes straight to Plan: no architect or design reviewer could have run.
    expect(transition).toMatchObject({ kind: "advance", route: "plan", workItem: { state: "proposal-approved" } });
    expect(f.forge.comments).toHaveLength(comments + 1);
    expect(f.forge.comments.at(-1)?.body).toContain("proposal-approved");

    // Design refuses a small change, so the route cannot pass through it.
    const { ctx, calls } = designContext([architectStep()]);
    await expect(design(ctx, (await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number)) as WorkItemRow)).rejects.toThrow(/small/);
    expect(calls).toEqual([]);
    expect((await listAttempts(f.db.pool, workItem.id)).map((attempt) => attempt.role)).toEqual(["proposal-author"]);
  });

  it("routes medium and large changes to Design, and a retry of Approved gives the same route without a second comment", async () => {
    const workItem = await proposedWorkItem(f, "large");

    const first = await approved(approvedContext(), workItem);
    const comments = f.forge.comments.length;
    const again = await approved(approvedContext(), (await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number)) as WorkItemRow);

    expect(first).toMatchObject({ kind: "advance", route: "design", workItem: { state: "proposal-approved" } });
    expect(again).toMatchObject({ kind: "advance", route: "design", workItem: { state: "proposal-approved" } });
    expect(f.forge.comments).toHaveLength(comments);
  });

  it("escalates an unknown x-complexity", async () => {
    const workItem = await proposedWorkItem(f, "huge");

    const transition = await approved(approvedContext(), workItem);

    const stored = await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number);
    expect(stored?.state).toBe("escalated");
    expect(transition).toEqual({ kind: "escalate", workItem: stored, reason: expect.stringContaining("x-complexity") as unknown });
    expect(f.forge.comments.at(-1)?.body).toContain("x-complexity");
    expect(f.forge.comments.at(-1)?.body).toContain("huge");
  });
});

describe("design", { timeout: 30_000 }, () => {
  it("Scenario: Medium change gets the agent review", async () => {
    const workItem = await approvedWorkItem("medium");
    const before = remoteHead(f);
    const { ctx, calls } = designContext([architectStep(), APPROVE]);

    const transition = await design(ctx, workItem);

    const stored = await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number);
    expect(stored?.state).toBe("plan");
    expect(transition).toMatchObject({ kind: "advance", route: "plan", workItem: { state: "plan" } });

    // The reviewer runs after the architect, in a session of its own, on the design just written.
    expect(calls.map((call) => call.role)).toEqual(["architect", "design-reviewer"]);
    expect(calls[1]?.evidence).toBeUndefined();
    expect(calls[1]?.item.prompt).toBeUndefined();
    expect(calls[1]?.item.changeFiles).toContainEqual({ path: `${CHANGE}/design.md`, content: DESIGN_MD });

    const attempts = await listAttempts(f.db.pool, workItem.id);
    expect(attempts.filter((attempt) => attempt.role !== "proposal-author")).toEqual([
      expect.objectContaining({ state: "design", role: "architect", n: 1, outcome: "succeeded", result: DESIGN_RESULT }),
      expect.objectContaining({ state: "design-review", role: "design-reviewer", n: 1, outcome: "succeeded", result: { verdict: "approve", findings: [] } }),
    ]);

    // The accepted design is one commit by the bot, pushed to the branch.
    const head = remoteHead(f);
    expect(head).not.toBe(before);
    expect(changedFiles(f, head)).toEqual([`${CHANGE}/design.md`]);
    expect(identityOf(f, head)).toBe(`${BOT.name}|${BOT.email}|${BOT.name}|${BOT.email}`);
  });

  it("Scenario: Design that adds contracts is committed as a feature", async () => {
    const { ctx } = designContext([contractStep(), APPROVE]);

    await designWithChecks(f, ctx, await approvedWorkItem("medium"), [{}]);

    const head = remoteHead(f);
    expect([...changedFiles(f, head)].sort()).toEqual([LOOKUP, `${CHANGE}/design.md`].sort());
    expect(git(f.remote, "log", "-1", "--format=%s", head)).toBe(`feat(${CHANGE_ID}): design the change and its contracts`);
  });

  it("takes the contracts path from the target, not from vocab's layout", async () => {
    const target = testTarget({ contracts: "packages/api/contracts", writable: { "test-author": ["packages/*/tests/**"], implementer: ["packages/*/lib/**"] } });
    const contract = "packages/api/contracts/lookup.ts";
    // A file where vocab keeps its contracts is no contract of this target's: the commit leaves it out.
    const elsewhere = "app/contracts/src/lookup.ts";
    const step: FakeStep = {
      files: { "design.md": DESIGN_MD, [`../../../${contract}`]: "export interface Lookup {\n  id: string;\n}\n", [`../../../${elsewhere}`]: "export {};\n" },
      result: DESIGN_RESULT,
    };
    const { ctx } = designContext([step, APPROVE]);

    await designWithChecks(f, { ...ctx, target }, await approvedWorkItem("medium"), [{}]);

    const head = remoteHead(f);
    expect([...changedFiles(f, head)].sort()).toEqual([contract, `${CHANGE}/design.md`].sort());
    expect(git(f.remote, "log", "-1", "--format=%s", head)).toBe(`feat(${CHANGE_ID}): design the change and its contracts`);
  });

  it("commits a design without contracts as docs", async () => {
    const { ctx } = designContext([architectStep(), APPROVE]);

    await design(ctx, await approvedWorkItem("medium"));

    expect(git(f.remote, "log", "-1", "--format=%s", remoteHead(f))).toBe(`docs(${CHANGE_ID}): design the change`);
  });

  it("Scenario: Large design waits for the owner", async () => {
    const workItem = await approvedWorkItem("large");
    const { ctx, calls } = designContext([contractStep()]);

    const { transition } = await designWithChecks(f, ctx, workItem, [{}]);

    expect(calls.map((call) => call.role)).toEqual(["architect"]);
    expect(transition).toMatchObject({ kind: "advance", route: "owner-review", workItem: { state: "awaiting-design-approval" } });
    expect(changedFiles(f, remoteHead(f))).toEqual([LOOKUP, `${CHANGE}/design.md`]);
    if (transition.kind !== "advance") throw new Error("design did not advance");

    // AwaitApproval for the design: the open approval, then the summary with the instruction.
    const comments = f.forge.comments.length;
    await awaitApproval({ db: f.db.pool, forge: f.forge, target: TARGET }, transition.workItem, TOKEN, "design");

    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "design", taskToken: TOKEN, state: "open" });
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain(DESIGN_RESULT.summary);
    expect(body).toContain("app/contracts/src/lookup.ts");
    expect(body).toContain("0013: node:sqlite for reading vocab.db");
    // One architect attempt at the fake's $0.25.
    expect(body).toContain("$0.25");
    expect(body.trim().split("\n\n").at(-1)).toBe(DESIGN_APPROVAL_INSTRUCTION);
    for (const verb of ["`/approve`", "`/revise`", "`/question`"]) expect(DESIGN_APPROVAL_INSTRUCTION).toContain(verb);
    expect((await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number))?.state).toBe("awaiting-design-approval");
  });

  it("Scenario: Requested changes reach the architect", async () => {
    const workItem = await approvedWorkItem("medium");
    const { ctx, calls } = designContext([architectStep(), changesRequested(BLOCKER), architectStep(DESIGN_MD_2), APPROVE]);

    const transition = await design(ctx, workItem);

    expect(transition).toMatchObject({ kind: "advance", route: "plan", workItem: { state: "plan" } });
    expect(calls.map((call) => call.role)).toEqual(["architect", "design-reviewer", "architect", "design-reviewer"]);

    // The architect's second attempt has the blocker in its prompt.
    const evidence = calls[2]?.evidence;
    expect(evidence?.reason).toBe("changes-requested");
    expect(evidence?.evidence).toContain(BLOCKER);
    expect(evidence?.evidence).toContain("design.md#Overview");
    const item = calls[2]?.item;
    if (item === undefined || evidence === undefined) throw new Error("no second architect attempt");
    expect(renderPrompt({ ...item, evidence })).toContain(BLOCKER);

    // The reviewer runs again, on the new design, with no evidence of its own.
    expect(calls[3]?.evidence).toBeUndefined();
    expect(calls[3]?.item.changeFiles).toContainEqual({ path: `${CHANGE}/design.md`, content: DESIGN_MD_2 });
    expect(designOnBranch()).toBe(DESIGN_MD_2.trimEnd());
  });

  it("Scenario: Three rejected designs escalate", async () => {
    const workItem = await approvedWorkItem("medium");
    const findings = ["First blocker: no merge rule.", "Second blocker: no book mapping.", "Third blocker: contracts missing."];
    const { ctx, calls } = designContext(findings.flatMap((summary) => [architectStep(), changesRequested(summary)]));
    const comments = f.forge.comments.length;

    const transition = await design(ctx, workItem);

    const stored = await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number);
    expect(stored?.state).toBe("escalated");
    expect(transition).toEqual({ kind: "escalate", workItem: stored, reason: expect.stringContaining("design") as unknown });
    expect(MAX_DESIGN_ATTEMPTS).toBe(3);
    expect(calls.map((call) => call.role)).toEqual(["architect", "design-reviewer", "architect", "design-reviewer", "architect", "design-reviewer"]);

    // One comment, with the last findings and not the earlier ones.
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain("Third blocker: contracts missing.");
    expect(body).not.toContain("First blocker");
  });

  it("retries an architect attempt that fails, with its evidence, within the three", async () => {
    const workItem = await approvedWorkItem("large");
    // A requirement without a scenario fails strict validation, as a broken change would.
    const broken: FakeStep = { files: { "design.md": DESIGN_MD, "specs/vocab-import/spec.md": "## ADDED Requirements\n\n### Requirement: Broken\nThe importer SHALL break.\n" } };
    const repaired: FakeStep = { ...architectStep(), files: { "design.md": DESIGN_MD, "specs/vocab-import/spec.md": SPEC } };
    const { ctx, calls } = designContext([broken, repaired]);

    const transition = await design(ctx, workItem);

    expect(transition).toMatchObject({ kind: "advance", route: "owner-review" });
    expect(calls[1]?.evidence?.reason).toBe("invalid-change");
    const attempts = (await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === "architect");
    expect(attempts.map((attempt) => [attempt.n, attempt.outcome, attempt.failureReason])).toEqual([
      [1, "failed", "invalid-change"],
      [2, "succeeded", null],
    ]);
  });

  it("does nothing for a work item past Design", async () => {
    const workItem = await approvedWorkItem("medium");
    await design(designContext([architectStep(), APPROVE]).ctx, workItem);
    const head = remoteHead(f);
    const { ctx, calls } = designContext([]);

    const transition = await design(ctx, (await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number)) as WorkItemRow);

    expect(transition).toMatchObject({ kind: "advance", workItem: { state: "plan" } });
    expect(calls).toEqual([]);
    expect(remoteHead(f)).toBe(head);
  });
});

describe("a design's interim forms", { timeout: 30_000 }, () => {
  const BROWSE = "app/contracts/src/browse.ts";
  const form = (id: string, file = BROWSE) => ({ id, file, interim: "`translated` is `z.boolean().optional()`", final: "`translated` is `z.boolean()`", waitsFor: "`listWords` returns it" });
  const designMd = (ids: string[]): string =>
    [
      DESIGN_MD,
      "## Contracts",
      "",
      "`browse.ts` gains `translated`.",
      "",
      "### Interim forms",
      "",
      ...(ids.length === 0 ? ["None."] : ["| id | file | interim form | final form | waits for |", "| --- | --- | --- | --- | --- |", ...ids.map((id) => `| ${id} | ${BROWSE} | optional | required | listWords |`)]),
      "",
    ].join("\n");
  /** An architect that lists `inDesign` in design.md and `inResult` in its result, and writes `contract`. */
  const formStep = (inDesign: string[], inResult: ReturnType<typeof form>[], contract: string | null = BROWSE): FakeStep => ({
    files: { "design.md": designMd(inDesign), ...(contract === null ? {} : { [`../../../${contract}`]: "export const translated = true;\n" }) },
    // The result names no contract: which ones changed is read from git.
    result: { ...DESIGN_RESULT, contracts: [], interimForms: inResult },
  });
  const architectAttempts = async (workItem: WorkItemRow) => (await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === "architect");

  /** Runs Design with a refused first attempt and a good second one; returns the refusal's evidence. */
  async function refusal(first: FakeStep): Promise<string> {
    const workItem = await approvedWorkItem("large");
    const { ctx, calls } = designContext([first, formStep(["I1"], [form("I1")])]);
    expect((await designWithChecks(f, ctx, workItem, [{}])).transition).toMatchObject({ kind: "advance", route: "owner-review" });
    expect((await architectAttempts(workItem)).map((attempt) => [attempt.outcome, attempt.failureReason])).toEqual([
      ["failed", "invalid-result"],
      ["succeeded", null],
    ]);
    expect(calls[1]?.evidence?.reason).toBe("invalid-result");
    return calls[1]?.evidence?.evidence ?? "";
  }

  it("Scenario: Design lists its interim form", async () => {
    const workItem = await approvedWorkItem("large");
    const { ctx } = designContext([formStep(["`I1`"], [form("I1")])]);

    expect((await designWithChecks(f, ctx, workItem, [{}])).transition).toMatchObject({ kind: "advance", route: "owner-review" });

    expect(await architectAttempts(workItem)).toEqual([expect.objectContaining({ outcome: "succeeded", result: expect.objectContaining({ interimForms: [form("I1")] }) as unknown })]);
  });

  it("Scenario: Interim form missing from design.md is refused", async () => {
    const evidence = await refusal(formStep(["I1"], [form("I1"), form("I2")]));
    expect(evidence).toContain("I2");
    expect(evidence).not.toContain("I1");
  });

  it("Scenario: Interim form missing from the result is refused", async () => {
    expect(await refusal(formStep(["I1"], []))).toContain("I1");
  });

  it("Scenario: Interim form outside the contracts is refused", async () => {
    expect(await refusal(formStep(["I1"], [form("I1", "app/api/src/browse.ts")]))).toContain("app/api/src/browse.ts");
  });

  it("refuses a form in a contract file no design of this change changed", async () => {
    expect(await refusal(formStep(["I1"], [form("I1")], null))).toContain(BROWSE);
  });

  it("accepts a form in a contract file that only an earlier design commit changed", async () => {
    const workItem = await approvedWorkItem("medium");
    const { ctx } = designContext([formStep(["I1"], [form("I1")]), changesRequested(BLOCKER), formStep(["I1"], [form("I1")], null), APPROVE]);

    expect((await designWithChecks(f, ctx, workItem, [{}, {}])).transition).toMatchObject({ kind: "advance", route: "plan" });
    expect((await architectAttempts(workItem)).map((attempt) => attempt.outcome)).toEqual(["succeeded", "succeeded"]);
  });
});

describe("the design check", { timeout: 60_000 }, () => {
  const LARGE = { kind: "advance", route: "owner-review", workItem: { state: "awaiting-design-approval" } };
  const CHECK = { kind: "advance", route: "check-design", workItem: { state: "design" } };
  const PLANNED = { kind: "advance", route: "plan", workItem: { state: "plan" } };
  const attemptsOf = async (workItem: WorkItemRow, role: string) => (await listAttempts(f.db.pool, workItem.id)).filter((attempt) => attempt.role === role);
  const outcomes = async (workItem: WorkItemRow, role: string) => (await attemptsOf(workItem, role)).map((attempt) => [attempt.outcome, attempt.failureReason]);
  const subjects = () => git(f.remote, "log", "--format=%s", `master..refs/heads/${CHANGE_ID}`).split("\n");
  /** The next Design task of the cloud: a clone and a worktree of its own. */
  const freshTask = () => {
    rmSync(f.home, { recursive: true, force: true });
  };
  /** Design once, on its own role script, in a fresh task. */
  async function designOnce(steps: FakeStep[] = [], overrides: Partial<DesignContext> = {}) {
    freshTask();
    const { ctx, calls } = designContext(steps);
    return { transition: await design({ ...ctx, ...overrides }, await currentWorkItem(f)), calls };
  }
  const runCheck = async (step: FakeBuildStep = {}) => {
    const runner = createFakeBuildRunner(f.store, [step]);
    await runner.runBuild({ design: true, issueNumber: ISSUE.number });
    return runner.checks[0];
  };
  /** The store, failing at `method` on the keys that end with `suffix`: before the call, or once it is done. */
  const failingStore = (method: "get" | "put", suffix: string, when: "before" | "after" = "before"): ArtifactStore => {
    const crash = (key: string) => {
      if (key.endsWith(suffix)) throw new Error(`crash ${when} ${method} ${suffix}`);
    };
    return {
      exists: (key) => f.store.exists(key),
      get: async (key) => {
        if (method === "get") crash(key);
        return f.store.get(key);
      },
      put: async (key, body) => {
        if (method === "put" && when === "before") crash(key);
        await f.store.put(key, body);
        if (method === "put") crash(key);
      },
    };
  };

  it("Scenario: Contract change is checked before the owner is asked", async () => {
    const workItem = await approvedWorkItem("large");

    const first = await designOnce([contractStep()]);

    expect(first.transition).toMatchObject(CHECK);
    const head = remoteHead(f);
    expect(await f.store.get(`work-items/design-checks/${String(ISSUE.number)}/next.json`).then((raw) => JSON.parse(raw) as unknown)).toEqual({ input: `work-items/${CHANGE_ID}/design/check/1/input.json` });
    expect(await runCheck()).toEqual({
      target: TARGET.name,
      changeId: CHANGE_ID,
      branch: CHANGE_ID,
      baseCommit: head,
      cloneUrl: f.remote,
      toleratedScenarios: [],
    });
    const [open] = await attemptsOf(workItem, "design-check");
    expect(open).toMatchObject({ state: "design", endedAt: null, storePrefix: `work-items/${CHANGE_ID}/design/check/1` });
    expect((await latestEvent(f.db.pool, workItem.id, "design-check"))?.data).toEqual({ attempt: open?.id, commit: head, contracts: git(f.remote, "rev-parse", `${head}:${TARGET.contracts}`) });

    const second = await designOnce();

    expect(second.transition).toMatchObject(LARGE);
    expect(second.calls).toEqual([]);
    expect(await attemptsOf(workItem, "design-check")).toEqual([expect.objectContaining({ outcome: "succeeded", gates: expect.objectContaining({ mode: "base", passed: true }) as unknown })]);
  });

  it("Scenario: Contract change is checked before the design reviewer", async () => {
    const workItem = await approvedWorkItem("medium");

    const first = await designOnce([contractStep()]);
    expect(first.transition).toMatchObject(CHECK);
    expect(first.calls.map((call) => call.role)).toEqual(["architect"]);
    await runCheck();
    const second = await designOnce([APPROVE]);

    expect(second.transition).toMatchObject(PLANNED);
    expect(second.calls.map((call) => call.role)).toEqual(["design-reviewer"]);
    expect((await listAttempts(f.db.pool, workItem.id)).map((attempt) => attempt.role)).toEqual(["proposal-author", "architect", "design-check", "design-reviewer"]);
  });

  it("Scenario: Design without contract changes is not checked", async () => {
    const workItem = await approvedWorkItem("large");

    // The result claims a contract; git shows none.
    const { transition } = await designOnce([{ ...architectStep(), result: { ...DESIGN_RESULT, contracts: [LOOKUP] } }]);

    expect(transition).toMatchObject(LARGE);
    expect(await attemptsOf(workItem, "design-check")).toEqual([]);
    expect((await attemptsOf(workItem, "architect"))[0]?.result).toMatchObject({ contracts: [] });
  });

  it("Scenario: Changed contracts are read from git", async () => {
    const workItem = await approvedWorkItem("large");

    expect((await designOnce([contractStep()])).transition).toMatchObject(CHECK);

    expect(await attemptsOf(workItem, "architect")).toEqual([expect.objectContaining({ outcome: "succeeded", result: { ...DESIGN_RESULT, contracts: [LOOKUP] } })]);
  });

  it("Scenario: Architect gets the failed check", async () => {
    const workItem = await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await runCheck(FAILED_CHECK);

    const next = await designOnce([contractStep(DESIGN_MD_2)]);

    expect(next.transition).toMatchObject(CHECK);
    const [call] = next.calls;
    expect(call?.evidence?.reason).toBe("base");
    if (call?.evidence === undefined) throw new Error("no evidence");
    const prompt = renderPrompt({ ...call.item, evidence: call.evidence });
    expect(prompt).toContain(TYPE_ERROR);
    expect(prompt).toContain("Check `typecheck` failed");
    expect(await outcomes(workItem, "design-check")).toEqual([["failed", "base"], [null, null]]);
    expect(await findOpenApproval(f.db.pool, workItem.id)).toBeUndefined();
  });

  it("Scenario: Design after a failed check is checked again", async () => {
    const workItem = await approvedWorkItem("medium");
    await designOnce([contractStep()]);
    await runCheck(FAILED_CHECK);

    const next = await designOnce([architectStep(DESIGN_MD_2)]);

    expect(next.transition).toMatchObject(CHECK);
    expect(next.calls.map((call) => call.role)).toEqual(["architect"]);
    expect((await runCheck())?.baseCommit).toBe(remoteHead(f));
    expect(designOnBranch()).toBe(DESIGN_MD_2.trimEnd());
    expect((await designOnce([APPROVE])).transition).toMatchObject(PLANNED);
    expect(await outcomes(workItem, "design-check")).toEqual([["failed", "base"], ["succeeded", null]]);
  });

  it("Scenario: Third failed design check escalates", async () => {
    const workItem = await approvedWorkItem("medium");
    for (const n of [1, 2, 3]) {
      expect((await designOnce([contractStep(`${DESIGN_MD}\nVersion ${String(n)}.\n`)])).transition).toMatchObject(CHECK);
      await runCheck({ outcome: "failed", output: `error of design ${String(n)}` });
    }
    const comments = f.forge.comments.length;

    const last = await designOnce();

    expect(last.transition).toMatchObject({ kind: "escalate", workItem: { state: "escalated" } });
    expect(last.calls).toEqual([]);
    expect(await outcomes(workItem, "architect")).toHaveLength(3);
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain("3 architect attempt(s)");
    expect(body).toContain("Check `typecheck` failed");
    expect(body).toContain("error of design 3");
    expect(body).not.toContain("error of design 2");
  });

  it("Scenario: Crashed design check runs again", async () => {
    const workItem = await approvedWorkItem("large");
    await designOnce([contractStep()]);
    const first = await runCheck({ noOutcome: true });

    const again = await designOnce();

    expect(again.transition).toMatchObject(CHECK);
    expect(again.calls).toEqual([]);
    expect(await runCheck()).toEqual(first);
    expect(await outcomes(workItem, "design-check")).toEqual([["failed", "no-outcome"], [null, null]]);
    expect(await outcomes(workItem, "architect")).toEqual([["succeeded", null]]);
    expect((await designOnce()).transition).toMatchObject(LARGE);
  });

  it("Scenario: Second crashed design check escalates", async () => {
    const workItem = await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await designOnce();

    const last = await designOnce();

    expect(last.transition).toMatchObject({ kind: "escalate", workItem: { state: "escalated" } });
    expect(f.forge.comments.at(-1)?.body).toContain("design check");
    expect(await outcomes(workItem, "design-check")).toEqual([["failed", "no-outcome"], ["failed", "no-outcome"]]);
    expect(await outcomes(workItem, "architect")).toHaveLength(1);
  });

  it("counts crashed checks in a row only: a design after a failed check has its re-run again", async () => {
    await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await designOnce();
    await runCheck(FAILED_CHECK);
    expect((await designOnce([contractStep(DESIGN_MD_2)])).transition).toMatchObject(CHECK);

    expect((await designOnce()).transition).toMatchObject(CHECK);
  });

  it("takes an outcome that is not this check's for none", async () => {
    const workItem = await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await runCheck();
    const key = `work-items/${CHANGE_ID}/design/check/1/outcome.json`;
    await f.store.put(key, JSON.stringify({ ...(JSON.parse(await f.store.get(key)) as object), baseCommit: "1".repeat(40) }));

    expect((await designOnce()).transition).toMatchObject(CHECK);
    expect((await outcomes(workItem, "design-check"))[0]).toEqual(["failed", "no-outcome"]);
  });

  it("Scenario: Design summary shows the architect's result", async () => {
    await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await runCheck();
    const { transition } = await designOnce();
    if (transition.kind !== "advance") throw new Error("design did not advance");

    await awaitApproval({ db: f.db.pool, forge: f.forge, target: TARGET }, transition.workItem, TOKEN, "design");

    const body = f.forge.comments.at(-1)?.body ?? "";
    expect(body).toContain(DESIGN_RESULT.summary);
    expect(body).toContain(`- \`${LOOKUP}\``);
    // The architect's session only: the check has none.
    expect(body).toContain("$0.25");
  });

  it("Scenario: Failed check of a revised design keeps the owner's feedback", async () => {
    const workItem = await approvedWorkItem("large");
    // Two attempts before the /revise, which must not count after it.
    await designOnce([{ ...contractStep(), fail: new AttemptFailed("max-turns", "stopped") }, contractStep()]);
    await runCheck();
    const { transition } = await designOnce();
    if (transition.kind !== "advance") throw new Error("design did not advance");
    const revise = "Keep the book on the lookup.";
    await recordComment(f.db.pool, { workItemId: workItem.id, repository: REPOSITORY, issueNumber: ISSUE.number, githubCommentId: 7_000_000_001, author: TARGET.owner, verb: "revise", body: `/revise ${revise}`, outcome: "applied", stateMet: "awaiting-design-approval" });
    await setWorkItemState(f.db.pool, workItem.id, "design", { from: "awaiting-design-approval" });
    const revised = (content: string, whatChanged?: string): FakeStep => ({ ...contractStep(content, "export type Lookup = { book: string };\n"), result: { ...DESIGN_RESULT, ...(whatChanged === undefined ? {} : { whatChanged }) } });

    expect((await designOnce([revised(DESIGN_MD_2, "Kept the book.")])).transition).toMatchObject(CHECK);
    await runCheck(FAILED_CHECK);
    const next = await designOnce([revised(`${DESIGN_MD_2}\nMore.\n`), revised(`${DESIGN_MD_2}\nMore.\n`, "Made it optional.")]);

    // Both attempts have the comment and the failed check, and the one that says no change fails.
    expect(next.transition).toMatchObject(CHECK);
    expect(next.calls).toHaveLength(2);
    for (const call of next.calls) {
      if (call.evidence === undefined) throw new Error("no evidence");
      const prompt = renderPrompt({ ...call.item, evidence: call.evidence });
      expect(prompt).toContain(revise);
      expect(prompt).toContain(TYPE_ERROR);
    }
    expect((await outcomes(workItem, "architect")).slice(2)).toEqual([["succeeded", null], ["failed", "no-what-changed"], ["succeeded", null]]);
    expect(subjects().slice(0, 2)).toEqual([`docs(${CHANGE_ID}): revise the design`, `feat(${CHANGE_ID}): revise the design and its contracts`]);

    // The third attempt since the /revise fails its check too: only those three count, and they are used up.
    await runCheck(FAILED_CHECK);
    expect((await designOnce()).transition).toMatchObject({ kind: "escalate" });
  });

  /** A large design whose check passed, sent back by a `/revise`. */
  async function revisedAfterPass(): Promise<WorkItemRow> {
    const workItem = await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await runCheck();
    expect((await designOnce()).transition).toMatchObject(LARGE);
    await revise(workItem, 7_000_000_010);
    return workItem;
  }
  const revise = async (workItem: WorkItemRow, id: number) => {
    await recordComment(f.db.pool, { workItemId: workItem.id, repository: REPOSITORY, issueNumber: ISSUE.number, githubCommentId: id, author: TARGET.owner, verb: "revise", body: "/revise Say why.", outcome: "applied", stateMet: "awaiting-design-approval" });
    await setWorkItemState(f.db.pool, workItem.id, "design", { from: "awaiting-design-approval" });
  };
  const CHANGED = { ...DESIGN_RESULT, whatChanged: "Said why." };

  it("does not check a revision that changes only design.md once the contracts passed, and the /revise is answered", async () => {
    const workItem = await revisedAfterPass();

    const revised = await designOnce([{ ...architectStep(DESIGN_MD_2), result: CHANGED }]);

    expect(revised.transition).toMatchObject(LARGE);
    expect(await outcomes(workItem, "design-check")).toEqual([["succeeded", null]]);
    // The contracts are still the change's, as git has them.
    expect((await attemptsOf(workItem, "architect")).at(-1)?.result).toMatchObject({ contracts: [LOOKUP] });
    expect(await designCheckDue(f.db.pool, workItem.id)).toBe(false);

    // Entered again: neither a revision nor a new design.
    await setWorkItemState(f.db.pool, workItem.id, "design", { from: "awaiting-design-approval" });
    const again = await designOnce();
    expect(again.transition).toMatchObject(LARGE);
    expect(again.calls).toEqual([]);
  });

  it("checks a revision that changes a contract again, and then only what changes after that", async () => {
    const workItem = await revisedAfterPass();

    expect((await designOnce([{ ...contractStep(DESIGN_MD_2, "export type Lookup = string;\n"), result: CHANGED }])).transition).toMatchObject(CHECK);
    expect(await designCheckDue(f.db.pool, workItem.id)).toBe(true);
    await runCheck();
    expect((await designOnce()).transition).toMatchObject(LARGE);

    await revise(workItem, 7_000_000_011);
    expect((await designOnce([{ ...architectStep(), result: CHANGED }])).transition).toMatchObject(LARGE);
    expect(await outcomes(workItem, "design-check")).toHaveLength(2);
  });

  it.each<[string, FakeBuildStep]>([
    ["failed", FAILED_CHECK],
    ["crashed", { noOutcome: true }],
  ])("checks the contracts again after a passed check when a later one %s, whatever the design changes", async (label, step) => {
    const workItem = await revisedAfterPass();
    await designOnce([{ ...contractStep(DESIGN_MD_2, "export type Lookup = string;\n"), result: CHANGED }]);
    await runCheck(step);

    // After the failure the architect changes only design.md; after the crash there is no session.
    const next = await designOnce(label === "failed" ? [{ ...architectStep(`${DESIGN_MD}\nMore.\n`), result: CHANGED }] : []);

    expect(next.transition).toMatchObject(CHECK);
    expect(await outcomes(workItem, "design-check")).toHaveLength(3);
  });

  it("sends a reviewer's design.md-only revision back to the reviewer with no second check", async () => {
    const workItem = await approvedWorkItem("medium");
    await designOnce([contractStep()]);
    await runCheck();

    const next = await designOnce([changesRequested("Say why."), architectStep(DESIGN_MD_2), APPROVE]);

    expect(next.transition).toMatchObject(PLANNED);
    expect(await outcomes(workItem, "design-check")).toEqual([["succeeded", null]]);
  });

  it("checks a contract that a design takes back to the default branch's after a passed check", async () => {
    const workItem = await approvedWorkItem("medium");
    await designOnce([contractStep()]);
    await runCheck();
    // No contract is left to change, but the contracts are not the checked ones.
    const removed: FakeStep = { ...architectStep(DESIGN_MD_2), during: () => rm(`${f.home}/worktrees/${CHANGE_ID}/${LOOKUP}`) };

    expect((await designOnce([changesRequested("Say why."), removed])).transition).toMatchObject(CHECK);
    expect((await attemptsOf(workItem, "architect")).at(-1)?.result).toMatchObject({ contracts: [] });
  });

  it("checks a design whose checked contracts are not recorded", async () => {
    const workItem = await approvedWorkItem("large");
    await designOnce([contractStep()]);
    await runCheck();
    await designOnce();
    await f.db.pool.query("UPDATE events SET data = data - 'contracts' WHERE work_item_id = $1 AND kind = 'design-check'", [workItem.id]);
    await revise(workItem, 7_000_000_012);

    expect((await designOnce([{ ...architectStep(DESIGN_MD_2), result: CHANGED }])).transition).toMatchObject(CHECK);
  });

  it("does not count the architect's answers to /question as design attempts", async () => {
    const workItem = await approvedWorkItem("large");
    for (let n = 0; n < 3; n += 1) {
      const answer = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "design-question", role: "architect" });
      await closeAttempt(f.db.pool, answer.id, { outcome: "succeeded", result: { answer: "Because." } });
    }
    const stopped: FakeStep = { fail: new AttemptFailed("max-turns", "stopped") };

    const { transition, calls } = await designOnce([stopped, stopped, architectStep()]);

    expect(transition).toMatchObject(LARGE);
    expect(calls).toHaveLength(3);
  });

  it("keeps the failed check in the prompt when Design crashes in the architect's next session", async () => {
    const workItem = await approvedWorkItem("medium");
    await designOnce([contractStep()]);
    await runCheck(FAILED_CHECK);
    await expect(designOnce([{ during: () => Promise.reject(new Error("the task was killed")) }])).rejects.toThrow("killed");

    const next = await designOnce([contractStep(DESIGN_MD_2)]);

    expect(next.calls[0]?.evidence?.evidence).toContain(TYPE_ERROR);
    expect(await outcomes(workItem, "architect")).toEqual([["succeeded", null], ["failed", "error"], ["succeeded", null]]);
  });

  /** Stores a plan of tasks with these ids and scenarios, as Plan does. */
  const planOf = async (workItem: WorkItemRow, scenarios: Record<string, string[]>) => {
    const tasks = Object.entries(scenarios).map(([id, titles]) => ({ id, title: `Task ${id}`, dependsOn: [], files: [`app/domain/src/t${id}.ts`], scenarios: titles, tests: [`app/domain/test/t${id}.test.ts`] }));
    const planned = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "plan", role: "planner" });
    await closeAttempt(f.db.pool, planned.id, { outcome: "succeeded", result: { tasks } });
    await storePlan(f.db.pool, { workItemId: workItem.id, planAttemptId: planned.id, tasks });
  };
  /** A test author's attempt, closed as Step does: succeeded only once its commit is pushed. */
  const testsOf = async (workItem: WorkItemRow, taskId: string, end: AttemptEnd = { outcome: "succeeded" }) => {
    const attempt = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "build", role: "test-author", taskId });
    await closeAttempt(f.db.pool, attempt.id, end);
  };
  const doneTask = async (workItem: WorkItemRow, taskId: string) => {
    await testsOf(workItem, taskId);
    await markTaskDone(f.db.pool, workItem.id, taskId, "1".repeat(40));
  };

  it("Scenario: First design may break no existing test", async () => {
    await approvedWorkItem("medium");

    await designOnce([contractStep()]);

    // The change's specs name two scenarios (`SPEC`), which an existing test may name too.
    expect((await runCheck())?.toleratedScenarios).toEqual([]);
  });

  it("Scenario: Returned design tolerates the committed tests of an unfinished task", async () => {
    const workItem = await approvedWorkItem("medium");
    await planOf(workItem, { "1.1": ["Lookups are imported"], "1.2": ["Books are imported"], "1.3": ["Authors are imported"] });
    await doneTask(workItem, "1.1");
    await testsOf(workItem, "1.2");

    await designOnce([contractStep()]);

    expect((await runCheck())?.toleratedScenarios).toEqual(["Books are imported"]);
  });

  it("does not tolerate the tests of an attempt that never pushed them", async () => {
    const workItem = await approvedWorkItem("medium");
    await planOf(workItem, { "1.1": ["Lookups are imported"], "1.2": ["Books are imported"] });
    await testsOf(workItem, "1.1", { outcome: "failed", failureReason: "red" });
    await testsOf(workItem, "1.2", { outcome: "aborted" });

    await designOnce([contractStep()]);

    expect((await runCheck())?.toleratedScenarios).toEqual([]);
  });

  it("tolerates the committed tests of every plan after a second design flaw, by the plan each was written for", async () => {
    const workItem = await approvedWorkItem("medium");
    await planOf(workItem, { "1.1": ["Lookups are imported"], "1.2": ["Books are imported", "Authors are imported"] });
    await doneTask(workItem, "1.1");
    await testsOf(workItem, "1.2");
    // The re-plan reuses the id 1.2 for another scenario, whose tests are not written, and finishes one of the old 1.2's in 1.3.
    await planOf(workItem, { "1.1": ["Lookups are imported"], "1.2": ["Books are merged"], "1.3": ["Authors are imported"], "1.4": ["Books are stored"] });
    await doneTask(workItem, "1.3");
    await testsOf(workItem, "1.4");

    await designOnce([contractStep()]);

    expect((await runCheck())?.toleratedScenarios).toEqual(["Books are imported", "Books are stored"]);
  });

  it("tolerates the tests of a done task that was reopened after a re-plan", async () => {
    const workItem = await approvedWorkItem("medium");
    await planOf(workItem, { "1.1": ["Lookups are imported"], "1.2": ["Books are imported"] });
    await doneTask(workItem, "1.1");
    // A done task keeps its row of the first plan, whatever the second says of it.
    await planOf(workItem, { "1.1": ["Lookups are counted"], "1.2": ["Books are imported"] });
    const review = await openAttempt(f.db.pool, { workItemId: workItem.id, state: "review", role: "reviewer" });
    await reopenTask(f.db.pool, workItem.id, "1.1", review.id);
    await testsOf(workItem, "1.1");

    await designOnce([contractStep()]);

    expect((await runCheck())?.toleratedScenarios).toEqual(["Lookups are imported"]);
  });

  describe("after a crash", () => {
    it.each([
      ["before the input is written", "put", "input.json", "before"],
      ["after the input, before the pointer", "put", "input.json", "after"],
      ["after the pointer, before the attempt opens", "put", "next.json", "after"],
    ] as const)("opens one check, with no second architect session: %s", async (_label, method, suffix, when) => {
      const workItem = await approvedWorkItem("large");
      await expect(designOnce([contractStep()], { store: failingStore(method, suffix, when) })).rejects.toThrow("crash");
      expect(await attemptsOf(workItem, "design-check")).toEqual([]);

      const again = await designOnce();

      expect(again.transition).toMatchObject(CHECK);
      expect(again.calls).toEqual([]);
      expect((await runCheck())?.baseCommit).toBe(remoteHead(f));
      expect((await attemptsOf(workItem, "design-check")).map((attempt) => attempt.storePrefix)).toEqual([`work-items/${CHANGE_ID}/design/check/1`]);
      expect(await outcomes(workItem, "architect")).toEqual([["succeeded", null]]);
    });

    it("records a check whose recording crashed", async () => {
      const workItem = await approvedWorkItem("large");
      await designOnce([contractStep()]);
      await runCheck();
      await expect(designOnce([], { store: failingStore("get", "gates.json") })).rejects.toThrow("crash");

      expect((await designOnce()).transition).toMatchObject(LARGE);
      expect(await outcomes(workItem, "design-check")).toEqual([["succeeded", null]]);
    });

    it("goes on from a recorded check whose next state was not stored", async () => {
      const workItem = await approvedWorkItem("large");
      await designOnce([contractStep()]);
      await runCheck();
      await designOnce();
      await setWorkItemState(f.db.pool, workItem.id, "design", { from: "awaiting-design-approval" });

      const again = await designOnce();

      expect(again.transition).toMatchObject(LARGE);
      expect(again.calls).toEqual([]);
    });

    /** Design whose push does `push` and then crashes, on an architect step. */
    const crashingPush = async (step: FakeStep, push: boolean) => {
      const spy = vi.spyOn(f.forge, "pushBranch").mockImplementationOnce((options) => {
        if (push) git(options.worktree, "push", "--quiet", "origin", options.branch);
        return Promise.reject(new Error("crash at the push"));
      });
      await expect(designOnce([step])).rejects.toThrow("crash at the push");
      spy.mockRestore();
    };

    it("accepts a pushed design whose attempt was not closed, with no second session or commit", async () => {
      const workItem = await approvedWorkItem("large");
      await crashingPush(contractStep(), true);
      const head = remoteHead(f);
      expect(await outcomes(workItem, "architect")).toEqual([[null, null]]);

      const again = await designOnce();

      expect(again.transition).toMatchObject(CHECK);
      expect(again.calls).toEqual([]);
      expect(remoteHead(f)).toBe(head);
      expect(await attemptsOf(workItem, "architect")).toEqual([expect.objectContaining({ outcome: "succeeded", result: { ...DESIGN_RESULT, contracts: [LOOKUP] } })]);
    });

    it("accepts a design that changed no file whose attempt was not closed", async () => {
      const workItem = await approvedWorkItem("medium");
      await designOnce([contractStep()]);
      await runCheck(FAILED_CHECK);
      await crashingPush(architectStep(), false);

      const again = await designOnce();

      expect(again.transition).toMatchObject(CHECK);
      expect(again.calls).toEqual([]);
      expect(await outcomes(workItem, "architect")).toEqual([["succeeded", null], ["succeeded", null]]);
    });

    it("accepts a pushed design.md-only revision after a passed check, still with no check", async () => {
      const workItem = await revisedAfterPass();
      await crashingPush({ ...architectStep(DESIGN_MD_2), result: CHANGED }, true);

      const again = await designOnce();

      expect(again.transition).toMatchObject(LARGE);
      expect(again.calls).toEqual([]);
      expect(await outcomes(workItem, "design-check")).toEqual([["succeeded", null]]);
    });

    it("runs the architect again when the commit was lost before its push", async () => {
      const workItem = await approvedWorkItem("large");
      const head = remoteHead(f);
      await crashingPush(contractStep(), false);
      expect(remoteHead(f)).toBe(head);

      expect((await designOnce([contractStep()])).transition).toMatchObject(CHECK);
      expect(await outcomes(workItem, "architect")).toEqual([["failed", "error"], ["succeeded", null]]);
      expect(subjects().filter((subject) => subject.includes("design the change"))).toHaveLength(1);
    });

    it("does not push the design of an attempt that was aborted during its session", async () => {
      const workItem = await approvedWorkItem("large");
      const head = remoteHead(f);
      const abort = async () => {
        await f.db.pool.query("UPDATE attempts SET outcome = 'aborted', ended_at = now() WHERE work_item_id = $1 AND role = 'architect'", [workItem.id]);
      };

      await expect(designOnce([{ ...contractStep(), during: abort }])).rejects.toThrow("is not open");

      expect(remoteHead(f)).toBe(head);
      expect(await outcomes(workItem, "architect")).toEqual([["aborted", null]]);
    });

    it("pushes the commit that a local run's crash left in its worktree", async () => {
      const workItem = await approvedWorkItem("large");
      await crashingPush(contractStep(), false);

      // The same worktree: not a fresh task.
      const { ctx, calls } = designContext([]);
      expect(await design(ctx, await currentWorkItem(f))).toMatchObject(CHECK);

      expect(calls).toEqual([]);
      expect(await outcomes(workItem, "architect")).toEqual([["succeeded", null]]);
      expect(changedFiles(f, remoteHead(f))).toEqual([LOOKUP, `${CHANGE}/design.md`]);
    });
  });

  describe("of a design that was approved before", () => {
    /** Forgets every design check, as for a design from before this change. */
    const unchecked = async (workItem: WorkItemRow, from: string) => {
      await f.db.pool.query("DELETE FROM attempts WHERE work_item_id = $1 AND role = 'design-check'", [workItem.id]);
      await setWorkItemState(f.db.pool, workItem.id, "design", { from });
      expect(await designCheckDue(f.db.pool, workItem.id)).toBe(true);
    };
    async function approvedLargeDesign(): Promise<WorkItemRow> {
      const workItem = await approvedWorkItem("large");
      await designOnce([contractStep()]);
      await runCheck();
      const { transition } = await designOnce();
      if (transition.kind !== "advance") throw new Error("design did not advance");
      await awaitApproval({ db: f.db.pool, forge: f.forge, target: TARGET }, transition.workItem, TOKEN, "design");
      await closeApproval(f.db.pool, workItem.id, TARGET.owner, "approved");
      return workItem;
    }

    it("goes on to Plan once a large design's check passes, with no new approval", async () => {
      const workItem = await approvedLargeDesign();
      await unchecked(workItem, "awaiting-design-approval");

      expect((await designOnce()).transition).toMatchObject(CHECK);
      await runCheck();

      const last = await designOnce();
      expect(last.transition).toMatchObject(PLANNED);
      expect(last.calls).toEqual([]);
    });

    it("goes on to Plan once a medium design's check passes, with no second review", async () => {
      const workItem = await approvedWorkItem("medium");
      await designOnce([contractStep()]);
      await runCheck();
      await designOnce([APPROVE]);
      await unchecked(workItem, "plan");

      expect((await designOnce()).transition).toMatchObject(CHECK);
      await runCheck();

      const last = await designOnce();
      expect(last.transition).toMatchObject(PLANNED);
      expect(last.calls).toEqual([]);
    });

    it("asks for approval again for the design that follows a failed check, and gives it the /resume text", async () => {
      const workItem = await approvedLargeDesign();
      await unchecked(workItem, "awaiting-design-approval");
      const guidance = "The field may be optional until its task.";
      await recordComment(f.db.pool, { workItemId: workItem.id, repository: REPOSITORY, issueNumber: ISSUE.number, githubCommentId: 7_000_000_002, author: TARGET.owner, verb: "resume", body: `/resume ${guidance}`, outcome: "applied", stateMet: "escalated" });
      expect((await designOnce()).transition).toMatchObject(CHECK);
      await runCheck(FAILED_CHECK);

      const revised = await designOnce([contractStep(DESIGN_MD_2)]);

      expect(revised.calls[0]?.item.ownerGuidance).toEqual({ text: guidance });
      expect(revised.calls[0]?.evidence?.evidence).toContain(TYPE_ERROR);
      await runCheck();
      expect((await designOnce()).transition).toMatchObject(LARGE);
    });

    it("checks an unchecked design found in design-review before its reviewer runs", async () => {
      const workItem = await approvedWorkItem("medium");
      await designOnce([contractStep()]);
      await f.db.pool.query("DELETE FROM attempts WHERE work_item_id = $1 AND role = 'design-check'", [workItem.id]);
      await setWorkItemState(f.db.pool, workItem.id, "design-review", { from: "design" });

      const first = await designOnce();

      expect(first.transition).toMatchObject(CHECK);
      expect(first.calls).toEqual([]);
    });
  });
});

function designOnBranch(): string {
  return git(f.remote, "show", `${remoteHead(f)}:${CHANGE}/design.md`);
}
