// The route back to the test author (add-test-defect-route tasks 4.2 to 4.5): a green gate that failed
// because of the task's own tests. A fake build runner writing outcomes to an FsStore, a fake
// classifier, the real local ledger and a temp remote. Resuming a return is in resume.test.ts.
import type { GateCheck } from "@ceh/factory-artifacts";
import { LedgerRecorder, listAttempts, listTasks, type AttemptRow } from "@ceh/factory-ledger";
import { loadRole } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { describe, expect, it } from "vitest";
import type { ArtifactStore } from "../src/build-io.ts";
import { design } from "../src/design.ts";
import { plan } from "../src/plan.ts";
import { review } from "../src/review.ts";
import { step } from "../src/step.ts";
import { ACCEPTED, accepting, buildTask, classified, CODE, currentWorkItem, SOURCE, TEST_FILE, TESTS, useBuildHarness, type Harness } from "./build-harness.ts";
import type { FakeBuildStep } from "./fake-build-runner.ts";
import { createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { builtWorkItem, finding, reviewed } from "./review-fixture.ts";
import { BOT, CHANGE, CHANGE_ID, changedFiles, git, plannedWorkItem, planPaths, planStep, remoteHead, subjectsSince, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const f = useWorkItemFixture("test_defect");
const builds = useBuildHarness(f);

const GREEN_OUTPUT = "TypeError: Invalid URL\n    at mockFetch (app/domain/test/lookups.test.ts:7:3)";
const DEFECT = "The mock calls new URL() on a relative path with no base, which throws for any code.";
const NOTES = "lookups.test.ts, \"Lookups are imported\": the fetch mock parses \"/lookups\" with no base. Fix: give it one.";
const BUG = classified("bug", "parseLookups returns the fixture's words.");
const TEST_DEFECT = classified("test-defect", DEFECT);

const failedGreen = (over: Partial<FakeBuildStep> = {}): FakeBuildStep => ({ ...CODE, outcome: "failed", reason: "green", output: GREEN_OUTPUT, notes: NOTES, ...over });
/** The test author's correction: its test file only, since the stub is committed. */
const corrected = (mark = "corrected", notes = "Gave the mock a base."): FakeBuildStep => ({ files: { [TEST_FILE]: `${TESTS.files?.[TEST_FILE] ?? ""}// ${mark}\n` }, notes });
/** A gates-only run: it passes, or fails with the output. */
const PASSES: FakeBuildStep = {};
const failsAgain = (over: Partial<FakeBuildStep> = {}): FakeBuildStep => ({ outcome: "failed", reason: "green", output: "AssertionError: expected [ 'cat' ] to deeply equal []", ...over });

const runs = (h: Harness, from = 0) => h.build.calls.slice(from).map((call) => `${call.next.role} ${call.next.mode}`);
const run = (h: Harness, taskId = "1.1") => buildTask(f, h, taskId, 40);
const attemptsOf = async (role: string): Promise<AttemptRow[]> => (await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).filter((attempt) => attempt.role === role);
const lastComment = () => f.forge.comments.at(-1)?.body ?? "";

/** The fenced blocks of a comment. */
const fenced = (body: string) => Array.from(body.matchAll(/^(`{3,})\n([\s\S]*?)\n\1$/gm), (match) => match[2] ?? "");

describe("a test defect", { timeout: 120_000 }, () => {
  it("Scenario: Test defect goes to the test author", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen()], [TEST_DEFECT]);

    expect((await step(h.ctx, await currentWorkItem(f), "1.1")).kind).toBe("build");
    await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.1" });
    await step(h.ctx, await currentWorkItem(f), "1.1");
    const testsCommit = remoteHead(f);
    await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.1" });
    expect(await step(h.ctx, await currentWorkItem(f), "1.1")).toMatchObject({ kind: "build", afterWait: false });
    h.build.script(corrected());
    await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.1" });

    expect(runs(h)).toEqual(["test-author session", "implementer session", "test-author session"]);
    const { input } = h.build.calls[2] ?? {};
    expect(input?.baseCommit).toBe(testsCommit);
    expect(remoteHead(f)).toBe(testsCommit);
    expect(input?.returned?.evidence).toContain(GREEN_OUTPUT);
    expect(input?.returned?.evidence).toContain(DEFECT);
    expect(input?.returned?.notes).toBe(NOTES);
    expect(input?.returned?.patch).toContain(`+++ b/${SOURCE}`);
    // It is no retry of the test author's: nothing of its own failed.
    expect(input?.evidence).toBeUndefined();
    // The classifier got the implementer's notes, and the label is on the failed attempt.
    expect(h.classifierCalls[0]?.item.prompt).toContain(NOTES);
    expect((await attemptsOf("implementer"))[0]).toMatchObject({ outcome: "failed", failureReason: "green", classification: { kind: "test-defect", evidence: DEFECT } });
  });

  it("Scenario: Returned test author's input names the accepted tests", async () => {
    await plannedWorkItem(f);
    // Sent back twice: the second time with what the corrected tests' own red gate accepted.
    const other = { ...ACCEPTED, name: `${ACCEPTED.name} (phone)` };
    const h = builds.create([accepting(TESTS, ACCEPTED, other), failedGreen(), accepting(corrected("one"), ACCEPTED), failsAgain(), corrected("two"), PASSES], [TEST_DEFECT, TEST_DEFECT]);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h).filter((entry) => entry === "test-author session")).toHaveLength(3);
    const { file, scenario, name } = ACCEPTED;
    expect(h.build.calls[0]?.input).not.toHaveProperty("returned");
    expect(h.build.calls[2]?.input.returned?.alreadyPassing).toEqual([
      { file, scenario, name },
      { file, scenario, name: other.name },
    ]);
    expect(h.build.calls[4]?.input.returned?.alreadyPassing).toEqual([{ file, scenario, name }]);
  });

  it("gives a returned test author an empty list when no test was accepted, or its gates can't be read", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen(), corrected("one"), failsAgain(), corrected("two"), PASSES], [TEST_DEFECT, TEST_DEFECT]);
    // The first gates result is an older one, with no list. The second is broken in the ledger before the task goes back.
    for (let i = 0; i < 4; i += 1) {
      expect((await step(h.ctx, await currentWorkItem(f), "1.1")).kind).toBe("build");
      await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.1" });
    }
    await f.db.pool.query(`UPDATE attempts SET gates = '{"mode":"unknown"}'::jsonb WHERE role = 'test-author'`);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h).filter((entry) => entry === "test-author session")).toHaveLength(3);
    expect(h.build.calls[2]?.input.returned?.alreadyPassing).toEqual([]);
    expect(h.build.calls[4]?.input.returned?.alreadyPassing).toEqual([]);
  });

  it("Scenario: Test defect on the last attempt does not escalate", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen(), failedGreen(), failedGreen(), corrected(), PASSES], [BUG, BUG, TEST_DEFECT]);
    const comments = f.forge.comments.length;

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h, 3)).toEqual(["implementer session", "test-author session", "implementer gates-only"]);
    expect(f.forge.comments).toHaveLength(comments);
  });

  it("Scenario: Returned task in a fix round keeps its findings", async () => {
    await builtWorkItem(f, builds);
    const mine = finding("major", "1.1", "code", "Lookups of deleted books are kept.");
    const r = builds.review([reviewed("changes-requested", [mine]), classified("bug", "Fixable in 1.1.")]);
    expect((await review(r.ctx, await currentWorkItem(f))).kind).toBe("fix-round");
    const fixed: FakeBuildStep = { files: { [SOURCE]: "export function run(): string[] {\n  return [].slice();\n}\n" } };

    const h = builds.create([{ ...failedGreen(), ...fixed }, corrected(), PASSES], [TEST_DEFECT]);
    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h)).toEqual(["implementer session", "test-author session", "implementer gates-only"]);
    const returned = h.build.calls[1]?.input;
    expect(returned?.reviewFindings).toEqual([mine]);
    expect(returned?.fixRound).toBe(true);
    expect(returned?.returned?.notes).toBe(NOTES);
    expect(returned?.returned?.alreadyPassing).toEqual([]);
  });

  it("Scenario: Repeated step sends a task back once", async () => {
    await plannedWorkItem(f);
    // The step that sends the task back dies writing the test author's second input.
    let failNext = true;
    const store: ArtifactStore = {
      get: (key) => builds.store().get(key),
      exists: (key) => builds.store().exists(key),
      put: (key, body) => {
        if (failNext && key.includes("/test-author/2/")) {
          failNext = false;
          return Promise.reject(new Error("store unavailable"));
        }
        return builds.store().put(key, body);
      },
    };
    const h = builds.create([TESTS, failedGreen()], [TEST_DEFECT], { store });
    await expect(run(h)).rejects.toThrow(/store unavailable/);

    h.build.script(corrected(), PASSES);
    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(h.classifierCalls).toHaveLength(1);
    expect(runs(h)).toEqual(["test-author session", "implementer session", "test-author session", "implementer gates-only"]);
    expect(await attemptsOf("test-author")).toHaveLength(2);
    expect((await attemptsOf("implementer")).filter((attempt) => (attempt.classification as { kind?: string } | null)?.kind === "test-defect")).toHaveLength(1);
  });

  it("does not classify a failure again when the step died between its label and its close", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen()], [TEST_DEFECT]);
    await step(h.ctx, await currentWorkItem(f), "1.1");
    await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.1" });
    await step(h.ctx, await currentWorkItem(f), "1.1");
    await h.build.runBuild({ changeId: CHANGE_ID, taskId: "1.1" });
    await step(h.ctx, await currentWorkItem(f), "1.1");
    // As if the attempt had been labelled only: it is open again, and the next build was never opened.
    await f.db.pool.query("DELETE FROM attempts WHERE ended_at IS NULL");
    await f.db.pool.query("UPDATE attempts SET ended_at = NULL, outcome = NULL, failure_reason = NULL WHERE role = 'implementer'");

    expect((await step(h.ctx, await currentWorkItem(f), "1.1")).kind).toBe("build");
    expect(h.classifierCalls).toHaveLength(1);
    expect((await attemptsOf("test-author")).map((attempt) => attempt.outcome)).toEqual(["succeeded", null]);
  });

  it("Scenario: Re-planned task forgets its return", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen(), corrected(), failsAgain()], [TEST_DEFECT, classified("design-flaw", "The contract has no base URL.")]);
    expect((await run(h)).at(-1)).toMatchObject({ kind: "design-flaw", workItem: { state: "design" } });
    const ctx = { db: f.db.pool, forge: f.forge, target: TARGET, repo: f.repo, home: f.home, committer: BOT };
    const roles = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [
      { files: { "design.md": "# Design\n\n## Overview\n\nThe contract names a base URL.\n" }, result: { summary: "A base URL.", contracts: [], adrNeeded: [], openQuestions: [] } },
      { result: { verdict: "approve", findings: [] } },
      planStep(),
    ]);
    expect((await design({ ...ctx, store: f.store, cloneUrl: f.remote, runRole: roles.runRole, architect: await loadRole("architect", TARGET), designReviewer: await loadRole("design-reviewer", TARGET) }, await currentWorkItem(f))).kind).toBe("advance");
    expect((await plan({ ...ctx, runRole: roles.runRole, planner: await loadRole("planner", TARGET), planPaths: await planPaths() }, await currentWorkItem(f))).kind).toBe("advance");

    const again = builds.create([corrected("planned again"), CODE]);
    expect((await run(again)).at(-1)?.kind).toBe("done");

    expect(runs(again)).toEqual(["test-author session", "implementer session"]);
    expect(again.build.calls[0]?.input).not.toHaveProperty("returned");
    expect(again.build.calls[0]?.input).not.toHaveProperty("evidence");
    expect(JSON.stringify(again.build.calls[0]?.input)).not.toContain("no base");
  });
});

describe("the check of the last patch", { timeout: 120_000 }, () => {
  it("Scenario: Corrected test passes with the last patch", async () => {
    const workItem = await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen(), corrected(), PASSES], [TEST_DEFECT]);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h)).toEqual(["test-author session", "implementer session", "test-author session", "implementer gates-only"]);
    const head = remoteHead(f);
    const correctedCommit = git(f.remote, "rev-parse", `${head}^`);
    const [session] = await attemptsOf("implementer");
    expect(h.build.calls[3]?.next.patch).toBe(`${session?.storePrefix ?? ""}/patch.diff`);
    expect(h.build.calls[3]?.input.baseCommit).toBe(correctedCommit);
    expect(h.build.calls[3]?.input).not.toHaveProperty("returned");
    // The corrected tests in a commit of their own, then the patch with the tick.
    expect(changedFiles(f, correctedCommit)).toEqual([TEST_FILE]);
    expect(subjectsSince(f, `${correctedCommit}^`)).toEqual([`test(${CHANGE_ID}): tests for task 1.1`, `feat(${CHANGE_ID}): task 1.1 Parse the lookups`]);
    expect(changedFiles(f, head)).toEqual([SOURCE, `${CHANGE}/tasks.md`].sort());
    expect(git(f.remote, "show", `${head}:${SOURCE}`)).toBe((CODE.files?.[SOURCE] ?? "").trimEnd());
    expect((await listTasks(f.db.pool, workItem.id))[0]).toMatchObject({ taskId: "1.1", status: "done", doneCommit: head });
  });

  it("Scenario: Last patch that fails again goes to the implementer", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen(), corrected(), failsAgain({ output: "AssertionError: one lookup is missing" }), failedGreen(), failedGreen(), failedGreen()], [TEST_DEFECT, BUG, BUG, BUG, BUG]);

    expect((await run(h)).at(-1)?.kind).toBe("escalate");

    expect(runs(h, 3)).toEqual(["implementer gates-only", "implementer session", "implementer session", "implementer session"]);
    const session = h.build.calls[4]?.input;
    expect(session?.baseCommit).toBe(remoteHead(f));
    expect(session?.evidence?.evidence).toContain("one lookup is missing");
    expect(session?.evidence?.evidence).toContain("parseLookups returns the fixture's words.");
    expect(session).not.toHaveProperty("returned");
    // The classifier was told what ran again, and got both roles' notes.
    const prompt = h.classifierCalls[1]?.item.prompt ?? "";
    expect(prompt).toContain("checked again after the test author ran");
    expect(prompt).toContain("Gave the mock a base.");
    expect(prompt).toContain(NOTES);
  });

  it("Scenario: Patch that no longer applies goes to the implementer", async () => {
    await plannedWorkItem(f);
    // The first tests came with no stub, so the implementer's patch creates the file; then the test author adds a stub for it.
    const withoutStub: FakeBuildStep = { files: { [TEST_FILE]: TESTS.files?.[TEST_FILE] ?? "" } };
    const withStub: FakeBuildStep = { files: { ...corrected().files, [SOURCE]: TESTS.files?.[SOURCE] ?? "" } };
    const h = builds.create([withoutStub, failedGreen(), withStub, PASSES, CODE], [TEST_DEFECT]);

    const results = await run(h);

    expect(results.at(-1)?.kind).toBe("done");
    // No wait: the failure is no `infra`.
    expect(results.every((result) => result.kind !== "build" || !result.afterWait)).toBe(true);
    expect(h.classifierCalls).toHaveLength(1);
    expect(runs(h, 2)).toEqual(["test-author session", "implementer gates-only", "implementer session"]);
    const conflict = (await attemptsOf("implementer"))[1];
    expect(conflict).toMatchObject({ outcome: "failed", failureReason: "patch-conflict", classification: { kind: "bug" }, gates: null });
    const session = h.build.calls[4]?.input;
    expect(session?.evidence?.reason).toBe("patch-conflict");
    expect(session?.evidence?.evidence).toMatch(/earlier patch does not apply to the corrected tests/);
    // The session starts from the corrected tests: nothing of the patch was committed before it.
    const base = session?.baseCommit ?? "";
    expect(changedFiles(f, base)).toEqual([SOURCE, TEST_FILE].sort());
    expect(git(f.remote, "show", `${base}:${SOURCE}`)).toContain("not implemented");
  });

  it("Scenario: Unchanged tests are checked again", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen()], [TEST_DEFECT]);
    h.build.script({ notes: "The test is right: the spec asks for one request." }, PASSES);
    const planned = remoteHead(f);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h, 2)).toEqual(["test-author session", "implementer gates-only"]);
    // The tests, then the patch: the unchanged tests made no commit.
    expect(subjectsSince(f, planned)).toEqual([`test(${CHANGE_ID}): tests for task 1.1`, `feat(${CHANGE_ID}): task 1.1 Parse the lookups`]);
    expect(h.build.calls[3]?.input.baseCommit).toBe(git(f.remote, "rev-parse", `${remoteHead(f)}^`));
  });

  it("Scenario: Long notes and patches are cut", async () => {
    await plannedWorkItem(f);
    const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n";
    const notes = line.repeat(160);
    const source = `export function run(): string[] {\n  return [];\n}\n${`// ${line}`.repeat(3000)}`;
    const h = builds.create([TESTS, failedGreen({ notes, files: { [SOURCE]: source } }), corrected("corrected", notes), failsAgain(), CODE], [TEST_DEFECT, BUG]);

    await run(h);

    const returned = h.build.calls[2]?.input.returned;
    const kept = (text = "") => text.slice(0, text.lastIndexOf("[cut:"));
    expect(kept(returned?.notes)).toBe(notes.slice(0, 4096));
    expect(returned?.notes).toMatch(/\[cut: the first 4096 of 10240 bytes\]$/);
    const whole = await builds.store().get(h.build.calls[3]?.next.patch ?? "");
    expect(whole.length).toBeGreaterThan(190_000);
    expect(whole.startsWith(kept(returned?.patch))).toBe(true);
    expect(kept(returned?.patch).length).toBeGreaterThan(65_000);
    expect(kept(returned?.patch).length).toBeLessThanOrEqual(65_536);
    expect(returned?.patch).toMatch(/\[cut: the first \d+ of \d+ bytes\]$/);
    // What was checked again is the whole patch, and both notes in the classifier's prompt are cut.
    const recheck = (await attemptsOf("implementer"))[1];
    expect((await builds.store().get(`${recheck?.storePrefix ?? ""}/patch.diff`)).length).toBe(whole.length);
    expect(h.classifierCalls[1]?.item.prompt?.match(/\[cut: the first 4096 of 10240 bytes\]/g)).toHaveLength(2);
  });

  it("Scenario: Attempts count again after a return", async () => {
    await plannedWorkItem(f);
    const h = builds.create(
      [TESTS, failedGreen(), failedGreen(), failedGreen(), corrected(), failsAgain(), failedGreen(), failedGreen(), failedGreen()],
      [BUG, BUG, TEST_DEFECT, BUG, BUG, BUG, BUG],
    );

    expect((await run(h)).at(-1)?.kind).toBe("escalate");

    expect(runs(h, 4)).toEqual(["test-author session", "implementer gates-only", "implementer session", "implementer session", "implementer session"]);
    expect(lastComment()).toContain("3 implementer attempts");
  });

  it("re-runs a check's first `flaky` once, on the corrected tests", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen(), corrected(), failsAgain(), PASSES], [TEST_DEFECT, classified("flaky", "Killed under load.")]);
    expect((await run(h)).at(-1)?.kind).toBe("done");
    expect(runs(h, 3)).toEqual(["implementer gates-only", "implementer gates-only"]);
    expect(h.build.calls[4]?.input.baseCommit).toBe(h.build.calls[3]?.input.baseCommit);
    expect(h.build.calls[4]?.next.patch).toBe(h.build.calls[3]?.next.patch);
  });
});

describe("a failure that repeats on the same patch", { timeout: 120_000 }, () => {
  const TIMEOUT = "Scenario: Large trajectory is paged";
  const unit = (...names: string[]): GateCheck[] => [
    { name: "typecheck", passed: true, exitCode: 0, durationMs: 1, output: "" },
    { name: "unit", passed: false, exitCode: 1, durationMs: 1, output: "Error: Test timed out in 5000ms.\n", tests: names.map((name) => ({ file: TEST_FILE, name, problem: "failed" })) },
  ];
  const LOAD = classified("flaky", "The machine was under load.");

  it("Scenario: Repeated timeout is not flaky", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen({ checks: unit(TIMEOUT) }), failsAgain({ checks: unit("Another test", TIMEOUT) }), CODE], [LOAD, LOAD]);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h)).toEqual(["test-author session", "implementer session", "implementer gates-only", "implementer session"]);
    const rerun = (await attemptsOf("implementer"))[1];
    const label = rerun?.classification as { kind: string; evidence: string };
    expect(label.kind).toBe("bug");
    expect(label.evidence).toContain(TIMEOUT);
    expect(label.evidence).not.toContain("Another test");
    expect(label.evidence).toMatch(/repeated on the same patch/);
    expect(label.evidence).toMatch(/not load/);
    expect(h.build.calls[3]?.input.evidence?.evidence).toContain(label.evidence);
    // The classifier was told so, and got the notes of the session that was re-checked.
    const prompt = h.classifierCalls[1]?.item.prompt ?? "";
    expect(prompt).toContain("A repeated failure is not `flaky`");
    expect(prompt).toContain(`${TEST_FILE} > ${TIMEOUT}`);
    expect(prompt).toContain(NOTES);
    expect(h.classifierCalls[0]?.item.prompt).not.toContain("ran again");
  });

  it("Scenario: Repeated failure can be a test defect", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen({ checks: unit(TIMEOUT) }), failsAgain({ checks: unit(TIMEOUT) }), corrected(), PASSES], [LOAD, TEST_DEFECT]);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    expect(runs(h, 2)).toEqual(["implementer gates-only", "test-author session", "implementer gates-only"]);
    const [session] = await attemptsOf("implementer");
    expect(h.build.calls[3]?.input.returned?.notes).toBe(NOTES);
    expect(h.build.calls[3]?.input.returned?.patch).toBe(await builds.store().get(`${session?.storePrefix ?? ""}/patch.diff`));
    expect(h.build.calls[4]?.next.patch).toBe(`${session?.storePrefix ?? ""}/patch.diff`);
  });

  it("Scenario: Different failures do not repeat", async () => {
    await plannedWorkItem(f);
    const h = builds.create([TESTS, failedGreen({ checks: unit(TIMEOUT) }), failsAgain({ checks: unit("Another test") }), CODE], [LOAD, LOAD]);

    expect((await run(h)).at(-1)?.kind).toBe("done");

    const prompt = h.classifierCalls[1]?.item.prompt ?? "";
    expect(prompt).toContain("the same patch ran again");
    expect(prompt).not.toMatch(/repeated failure/i);
    // The label stays as it came, and counts as a bug, as any second `flaky`.
    expect((await attemptsOf("implementer"))[1]?.classification).toEqual({ kind: "flaky", evidence: "The machine was under load." });
    expect(runs(h, 3)).toEqual(["implementer session"]);
  });
});

describe("escalations with a test defect", { timeout: 120_000 }, () => {
  const steps = (...more: FakeBuildStep[]) => [TESTS, failedGreen(), ...more];

  it("Scenario: Third test defect escalates", async () => {
    await plannedWorkItem(f);
    const labels: FakeStep[] = [TEST_DEFECT, TEST_DEFECT, classified("test-defect", "The mock still has no base.")];
    const h = builds.create(steps(corrected("one"), failsAgain(), corrected("two"), failsAgain({ output: "TypeError: Invalid URL, still" })), labels);
    const comments = f.forge.comments.length;

    expect((await run(h)).at(-1)).toMatchObject({ kind: "escalate", workItem: { state: "escalated", stoppedIn: "build" } });

    expect(runs(h).filter((entry) => entry === "test-author session")).toHaveLength(3);
    expect(f.forge.comments).toHaveLength(comments + 1);
    const body = lastComment();
    for (const text of ["1.1 (Parse the lookups)", "TypeError: Invalid URL, still", "The mock still has no base.", "went back to its test author twice"]) expect(body, text).toContain(text);
    expect((await listAttempts(f.db.pool, (await currentWorkItem(f)).id)).every((attempt) => attempt.endedAt !== null)).toBe(true);
  });

  it("Scenario: Escalation quotes the implementer's notes", async () => {
    await plannedWorkItem(f);
    const last = "The mock is wrong. Ask @someone.\n```\n@everyone\n";
    const h = builds.create(steps(failedGreen(), failedGreen({ notes: last })), [BUG, BUG, BUG]);

    expect((await run(h)).at(-1)?.kind).toBe("escalate");

    const body = lastComment();
    expect(body).toMatch(/implementer's notes/);
    expect(fenced(body)).toContain(last.trimEnd());
    expect(body).not.toContain(NOTES);
    expect(body).not.toContain("went back to its test author");
  });

  it("Scenario: Escalation counts the returns", async () => {
    await plannedWorkItem(f);
    const red = (output: string): FakeBuildStep => ({ ...corrected(), outcome: "failed", reason: "red", output });
    const h = builds.create(steps(red("first"), red("second"), red("Passes already: Lookups are imported")), [TEST_DEFECT]);

    expect((await run(h)).at(-1)?.kind).toBe("escalate");

    // Each retry of the returned test author keeps what the task came back with.
    expect(h.build.calls[4]?.input.returned?.notes).toBe(NOTES);
    expect(h.build.calls[4]?.input.evidence?.evidence).toContain("second");
    const body = lastComment();
    expect(body).toContain("went back to its test author once");
    expect(body).toContain("Passes already: Lookups are imported");
    expect(fenced(body)).toContain(NOTES);
  });

  it("escalates without the notes when the session's outcome is gone or unreadable", async () => {
    await plannedWorkItem(f);
    const store = (): ArtifactStore => builds.store();
    // The last session's outcome is there when it is recorded, and gone when the comment is written.
    let reads = 0;
    const losing: ArtifactStore = {
      exists: (key) => store().exists(key),
      put: (key, body) => store().put(key, body),
      get: (key) => {
        if (key.endsWith("/implementer/3/outcome.json") && ++reads > 1) return Promise.reject(new Error("NoSuchKey"));
        return store().get(key);
      },
    };
    const h = builds.create(steps(failedGreen(), failedGreen()), [BUG, BUG, BUG], { store: losing });

    expect((await run(h)).at(-1)?.kind).toBe("escalate");
    expect(reads).toBe(2);
    expect(lastComment()).toContain("TypeError: Invalid URL");
    expect(lastComment()).not.toContain("implementer's notes");
  });
});
