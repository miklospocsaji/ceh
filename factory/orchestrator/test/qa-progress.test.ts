// How a QA run goes on after a session (add-qa-skip-check tasks 2.4 and 2.5; design.md, decisions 4 and 6 to 9).
import { describe, expect, it } from "vitest";
import { QaProgress, QaRunReport, type QaBatch, type QaFinding, type QaReport, type QaRunCheck, type QaSkipReason, type QaViewport } from "@ceh/factory-artifacts";
import { planQa } from "../src/qa-plan.ts";
import { advance, failedInARow, failedSignInsInARow, qaRunReport, sessionLimit, type QaAdvance, type QaSession } from "../src/qa-progress.ts";

type Entry = QaReport["scenarios"][number];
type State = { progress: QaProgress; batch: QaBatch };

/** A run with one requirement per count, whose scenarios are named `R<i> S<k>`. */
function start(...counts: number[]): State {
  const content = counts
    .map((count, i) => `### Requirement: R${String(i + 1)}\ntext\n${Array.from({ length: count }, (_, k) => `#### Scenario: R${String(i + 1)} S${String(k + 1)}\n- **WHEN** w\n- **THEN** t\n`).join("")}`)
    .join("");
  return planQa({ specs: [{ capability: "words", content }], tests: new Map(), isBrowserTest: () => true, viewports: ["desktop", "mobile"], batchSize: 10 });
}

const entry = (scenario: string, viewport: QaViewport, over: Partial<Entry> = {}): Entry => ({ scenario, viewport, status: "pass", skipReason: null, steps: ["Opened"], screenshots: [], note: "Seen", ...over });
const skip = (scenario: string, viewport: QaViewport, skipReason: QaSkipReason | null = "cannot-arrange", note = "No way") => entry(scenario, viewport, { status: "skipped", skipReason, note });
const finding = (severity: QaFinding["severity"], scenario: string | null = null): QaFinding => ({ severity, location: "table", summary: `A ${severity} thing`, scenario });

/** A passing entry for every check of the batch, with the given ones in place of theirs; null leaves one out. */
function all(batch: QaBatch, over: Record<string, Partial<Entry> | null> = {}): Entry[] {
  return batch.flatMap((scenario) =>
    scenario.viewports.flatMap((viewport) => {
      const change = over[`${scenario.scenario} ${viewport}`];
      return change === null ? [] : [entry(scenario.scenario, viewport, change)];
    }),
  );
}

let attempt = 0;
const reported = (scenarios: Entry[], findings: QaFinding[] = [], screenshotProblems: Extract<QaSession, { report: unknown }>["screenshotProblems"] = []): QaSession => ({ attempt: ++attempt, report: { scenarios, findings }, screenshotProblems });
const failed = (reason: Extract<QaSession, { failure: unknown }>["failure"]["reason"]): QaSession => ({ attempt: ++attempt, failure: { reason, evidence: `it was ${reason}` } });

/** The state the next session starts from. */
function following(step: QaAdvance): State {
  if (step.next.kind !== "session") throw new Error(`the run ended: ${JSON.stringify(step.next)}`);
  return { progress: step.progress, batch: step.next.batch };
}
const go = (state: State, session: QaSession) => advance(state.progress, state.batch, session);
const checkOf = (step: { progress: QaProgress }, scenario: string, viewport: QaViewport): QaRunCheck => {
  const found = step.progress.checks.find((check) => check.scenario === scenario && check.viewport === viewport);
  if (found === undefined) throw new Error(`no check ${scenario} on ${viewport}`);
  return found;
};
const titles = (batch: QaBatch) => batch.map((scenario) => scenario.scenario);
const openChecks = (step: { progress: QaProgress }) => step.progress.checks.filter((check) => !check.settled).map((check) => `${check.scenario} ${check.viewport}`);

describe("a session's report, check by check", () => {
  it("Scenario: Check left out of a report stays open", () => {
    const state = start(10);
    const step = go(state, reported(all(state.batch).filter((row) => row.viewport === "desktop")));
    expect(step.failure).toBeUndefined();
    expect(openChecks(step)).toEqual(titles(state.batch).map((title) => `${title} mobile`));
    expect(checkOf(step, "R1 S1", "mobile")).toMatchObject({ status: "unchecked", skips: 0 });
    expect(checkOf(step, "R1 S1", "mobile").note).toContain("left it out");
    expect(following(step).batch.every((scenario) => scenario.viewports.join() === "mobile" && scenario.checkedOn.join() === "desktop")).toBe(true);
  });

  it("keeps the earlier note of a check a later session leaves out", () => {
    const state = start(2);
    const first = go(state, reported(all(state.batch, { "R1 S1 mobile": { status: "skipped", skipReason: "missing-file", note: "No file" }, "R1 S2 mobile": { status: "unchecked" } })));
    const second = go(following(first), reported([entry("R1 S2", "mobile")]));
    expect(checkOf(second, "R1 S1", "mobile")).toMatchObject({ settled: false, status: "skipped", skipReason: "missing-file", note: "No file", skips: 1 });
  });

  it("leaves a check named twice open, with what both said", () => {
    const state = start(1);
    const step = go(state, reported([...all(state.batch), entry("R1 S1", "mobile", { status: "fail", note: "Broken" })]));
    expect(checkOf(step, "R1 S1", "mobile")).toMatchObject({ settled: false, status: "unchecked" });
    expect(checkOf(step, "R1 S1", "mobile").note).toMatch(/more than once.*Seen.*Broken/s);
    expect(checkOf(step, "R1 S1", "desktop").settled).toBe(true);
  });

  it("Scenario: Pass without a note stays open", () => {
    const state = start(2);
    const step = go(state, reported(all(state.batch, { "R1 S1 desktop": { note: "  " } })));
    expect(openChecks(step)).toEqual(["R1 S1 desktop"]);
    expect(checkOf(step, "R1 S1", "desktop").note).toContain("no note");
  });

  it("Scenario: Unchecked scenario stays open", () => {
    const state = start(2);
    const step = go(state, reported(all(state.batch, { "R1 S2 mobile": { status: "unchecked", note: "Ran out of turns" } })));
    expect(openChecks(step)).toEqual(["R1 S2 mobile"]);
    expect(step.next).toMatchObject({ kind: "session", batch: [{ scenario: "R1 S2", viewports: ["mobile"], earlier: [{ status: "unchecked", note: "Ran out of turns" }] }] });
  });

  it("Scenario: Pass with a skip reason stays open", () => {
    const state = start(2);
    const step = go(state, reported(all(state.batch, { "R1 S1 desktop": { skipReason: "missing-file" } })));
    expect(openChecks(step)).toEqual(["R1 S1 desktop"]);
    expect(checkOf(step, "R1 S1", "desktop").note).toContain("missing-file");
  });

  it("leaves a pass open whose screenshot has a problem, and names it", () => {
    const state = start(2);
    const over = { "R1 S1 desktop": { screenshots: ["a.png", "b.png"] }, "R1 S2 desktop": { screenshots: ["a.png"] }, "R1 S2 mobile": { screenshots: ["../c.png"] } };
    // The problem is on one viewport's file: R1 S1 names it, and so does R1 S2 with a good one.
    const step = go(state, reported(all(state.batch, over), [], [{ viewport: "desktop", name: "b.png", problem: "is not a PNG image" }]));
    expect(openChecks(step)).toEqual(["R1 S1 desktop", "R1 S2 mobile"]);
    expect(checkOf(step, "R1 S1", "desktop")).toMatchObject({ screenshots: ["a.png"] });
    expect(checkOf(step, "R1 S1", "desktop").note).toContain("b.png is not a PNG image");
    expect(checkOf(step, "R1 S2", "mobile")).toMatchObject({ screenshots: [] });
    expect(QaProgress.safeParse(step.progress).success).toBe(true);
  });

  it("counts a fail and a blocked whatever their formalities, without the bad screenshots", () => {
    const state = start(2);
    const over: Record<string, Partial<Entry>> = {
      "R1 S1 desktop": { status: "fail", note: "", skipReason: "missing-file", screenshots: ["a.png", "b.png"] },
      "R1 S2 desktop": { status: "blocked", note: "", screenshots: ["b.png"] },
    };
    const step = go(state, reported(all(state.batch, over), [], [{ viewport: "desktop", name: "b.png", problem: "was not uploaded" }]));
    expect(checkOf(step, "R1 S1", "desktop")).toMatchObject({ settled: true, status: "fail", screenshots: ["a.png"] });
    expect(checkOf(step, "R1 S2", "desktop")).toMatchObject({ settled: true, status: "blocked", screenshots: [] });
    expect(step.next).toEqual({ kind: "verdict", verdict: "issues" });
  });

  it("refuses a report whole that has a result for a scenario the session was not given, also a fail", () => {
    const state = start(10, 10);
    for (const title of ["R2 S1", "Made up"]) {
      const step = go(state, reported([...all(state.batch), entry(title, "desktop", { status: "fail" })], [finding("major")]));
      expect(step.failure?.reason).toBe("invalid-result");
      expect(step.failure?.evidence).toContain(title);
      expect(step.progress.checks).toEqual(state.progress.checks);
      expect(step.progress.findings).toEqual([]);
      expect(step.next).toMatchObject({ kind: "session", batch: state.batch, evidence: { reason: "invalid-result" } });
    }
  });

  it("takes a finding on any scenario of the change, and on no other", () => {
    const state = start(10, 10);
    state.progress.plan.covered.push("A to Z order");
    const good = go(state, reported(all(state.batch), [finding("minor", "R2 S1"), finding("minor", "A to Z order")]));
    expect(good.failure).toBeUndefined();
    expect(good.progress.findings).toHaveLength(2);
    expect(go(state, reported(all(state.batch), [finding("minor", "Made up")])).failure?.reason).toBe("invalid-result");
  });

  it("keeps a finding once that two sessions report alike", () => {
    const state = start(10, 1);
    const first = go(state, reported(all(state.batch), [finding("minor")]));
    const next = following(first);
    expect(go(next, reported(all(next.batch), [finding("minor"), finding("major")])).progress.findings).toEqual([finding("minor"), finding("major")]);
  });

  it("gives the same answer to the same arguments, and changes none of them", () => {
    const state = start(3);
    const before = structuredClone(state);
    const session = reported(all(state.batch, { "R1 S1 mobile": { status: "skipped", skipReason: "missing-file" } }), [finding("minor")]);
    expect(go(state, session)).toEqual(go(state, session));
    expect(state).toEqual(before);
  });
});

describe("a check the session was not given", () => {
  /** R1 S1 passed on desktop and open on mobile. */
  function halfDone(): State {
    const state = start(1);
    return following(go(state, reported(all(state.batch, { "R1 S1 mobile": { status: "unchecked" } }))));
  }

  it("Scenario: Later failure replaces a pass", () => {
    const state = halfDone();
    const step = go(state, reported([entry("R1 S1", "mobile"), entry("R1 S1", "desktop", { status: "fail", note: "Now it breaks" })]));
    expect(checkOf(step, "R1 S1", "desktop")).toMatchObject({ settled: true, status: "fail", note: "Now it breaks", attempt });
    expect(step.next).toEqual({ kind: "verdict", verdict: "issues" });
  });

  it("counts such a failure as progress, so that the attempt's result keeps it", () => {
    const step = go(halfDone(), reported([entry("R1 S1", "mobile", { status: "unchecked" }), entry("R1 S1", "desktop", { status: "fail" })]));
    expect(step.failure).toBeUndefined();
    expect(step.next.kind).toBe("session");
  });

  it("ignores every other result on it", () => {
    const state = halfDone();
    for (const status of ["pass", "blocked", "unchecked", "skipped"] as const) {
      const step = go(state, reported([entry("R1 S1", "mobile"), entry("R1 S1", "desktop", { status, note: "Other" })]));
      expect(checkOf(step, "R1 S1", "desktop")).toEqual(checkOf(state, "R1 S1", "desktop"));
    }
  });
});

describe("skipped checks", () => {
  /** A run of 2 scenarios after a session that reported R1 S1 as given and passed R1 S2. */
  const after = (desktop: Partial<Entry>, mobile: Partial<Entry>) => {
    const state = start(2);
    return go(state, reported(all(state.batch, { "R1 S1 desktop": desktop, "R1 S1 mobile": mobile })));
  };
  const skipped = (skipReason: QaSkipReason | null, note = "No way"): Partial<Entry> => ({ status: "skipped", skipReason, note });

  it("Scenario: First skip is tried again", () => {
    const step = after(skipped("cannot-arrange"), skipped("cannot-arrange"));
    expect(openChecks(step)).toEqual(["R1 S1 desktop", "R1 S1 mobile"]);
    expect(following(step).batch).toMatchObject([
      { scenario: "R1 S1", viewports: ["desktop", "mobile"], checkedOn: [], earlier: [{ viewport: "desktop", skipReason: "cannot-arrange", note: "No way" }, { viewport: "mobile", skipReason: "cannot-arrange" }] },
    ]);
  });

  it("settles a check that a second session skips too, with the last reason", () => {
    const first = after(skipped("cannot-arrange"), skipped("cannot-arrange"));
    const second = go(following(first), reported([skip("R1 S1", "desktop", "missing-file", "No such file"), skip("R1 S1", "mobile")]));
    expect(checkOf(second, "R1 S1", "desktop")).toMatchObject({ settled: true, status: "skipped", skipReason: "missing-file", note: "No such file", skips: 2 });
    expect(second.next).toEqual({ kind: "verdict", verdict: "clean" });
  });

  it("Scenario: Skip without a reason does not count", () => {
    for (const bad of [skipped("cannot-arrange", " "), skipped(null)]) {
      const first = after(bad, bad);
      expect(openChecks(first)).toEqual(["R1 S1 desktop", "R1 S1 mobile"]);
      expect(checkOf(first, "R1 S1", "desktop")).toMatchObject({ status: "skipped", skips: 0 });
      expect(checkOf(first, "R1 S2", "desktop").settled).toBe(true);
      // The next skip with a reason is the first try, not the second.
      const second = go(following(first), reported([skip("R1 S1", "desktop"), skip("R1 S1", "mobile")]));
      expect(openChecks(second)).toEqual(["R1 S1 desktop", "R1 S1 mobile"]);
      expect(second.failure?.reason).toBe("no-progress");
    }
  });

  it("Scenario: Scenario checked on one viewport only is refused", () => {
    let step = after({}, skipped("not-observable"));
    for (let session = 0; session < 2; session += 1) {
      const state = following(step);
      expect(state.batch).toMatchObject([{ scenario: "R1 S1", viewports: ["mobile"], checkedOn: ["desktop"] }]);
      step = go(state, reported([skip("R1 S1", "mobile", "not-observable")]));
      expect(openChecks(step)).toEqual(["R1 S1 mobile"]);
    }
    // As other-viewport it is settled at once.
    expect(go(following(step), reported([skip("R1 S1", "mobile", "other-viewport", "Only for wide screens")])).next).toEqual({ kind: "verdict", verdict: "clean" });
  });

  it("Scenario: Phone-only scenario is skipped on desktop", () => {
    const step = after(skipped("other-viewport"), {});
    expect(checkOf(step, "R1 S1", "desktop")).toMatchObject({ settled: true, status: "skipped", skips: 1 });
    expect(step.next).toEqual({ kind: "verdict", verdict: "clean" });
  });

  it("Scenario: Missing tool is not tried again", () => {
    const step = after(skipped("missing-tool", "No tool pinches"), skipped("missing-tool", "No tool pinches"));
    for (const viewport of ["desktop", "mobile"] as const) expect(checkOf(step, "R1 S1", viewport)).toMatchObject({ settled: true, status: "skipped", skipReason: "missing-tool", note: "No tool pinches", skips: 1 });
    expect(step.next).toEqual({ kind: "verdict", verdict: "clean" });
    // Nor by a run that goes on for another check.
    const state = start(2);
    const on = go(state, reported(all(state.batch, { "R1 S1 desktop": skipped("missing-tool"), "R1 S1 mobile": skipped("missing-tool"), "R1 S2 mobile": { status: "unchecked" } })));
    expect(titles(following(on).batch)).toEqual(["R1 S2"]);
  });

  it("Scenario: Missing tool on one viewport only is tried again", () => {
    const first = after({}, skipped("missing-tool"));
    expect(openChecks(first)).toEqual(["R1 S1 mobile"]);
    // Both viewports have the same tools, so a second one does not settle it either.
    const second = go(following(first), reported([skip("R1 S1", "mobile", "missing-tool")]));
    expect(openChecks(second)).toEqual(["R1 S1 mobile"]);
  });

  it("does not count a skip for want of a tool that has no note", () => {
    expect(openChecks(after(skipped("missing-tool", " "), skipped("missing-tool")))).toEqual(["R1 S1 desktop"]);
  });

  it("asks for a second skip as other-viewport when the other viewport was not checked", () => {
    const first = after(skipped("other-viewport"), skipped("cannot-arrange"));
    expect(openChecks(first)).toEqual(["R1 S1 desktop", "R1 S1 mobile"]);
    const second = go(following(first), reported([skip("R1 S1", "desktop", "other-viewport"), skip("R1 S1", "mobile", "other-viewport")]));
    expect(second.next).toEqual({ kind: "verdict", verdict: "clean" });
  });

  it("settles a first skip as other-viewport once a later session checks the other one", () => {
    const first = after(skipped("other-viewport"), { status: "unchecked" });
    const second = go(following(first), reported([entry("R1 S1", "mobile")]));
    expect(checkOf(second, "R1 S1", "desktop").settled).toBe(true);
    expect(second.next).toEqual({ kind: "verdict", verdict: "clean" });
  });

  it("does not take a blocked viewport as checked", () => {
    const first = after(skipped("not-observable"), { status: "blocked" });
    const second = go(following(first), reported([skip("R1 S1", "desktop", "not-observable")]));
    expect(checkOf(second, "R1 S1", "desktop").settled).toBe(true);
  });

  it("opens a settled skip again when the scenario is checked on the other viewport later", () => {
    const first = after(skipped("not-observable"), { status: "unchecked" });
    const second = go(following(first), reported([skip("R1 S1", "desktop", "not-observable"), entry("R1 S1", "mobile", { status: "unchecked" })]));
    expect(openChecks(second)).toEqual(["R1 S1 mobile"]);
    const third = go(following(second), reported([entry("R1 S1", "mobile")]));
    expect(openChecks(third)).toEqual(["R1 S1 desktop"]);
    expect(third.failure).toBeUndefined();
    expect(third.next).toMatchObject({ kind: "session", batch: [{ scenario: "R1 S1", viewports: ["desktop"], checkedOn: ["mobile"], earlier: [{ skipReason: "not-observable" }] }] });
  });
});

describe("what comes next", () => {
  it("Scenario: Open check waits for the other batches", () => {
    const state = start(10, 10, 10);
    const first = go(state, reported(all(state.batch, { "R1 S3 mobile": { status: "unchecked" } })));
    const second = following(first);
    expect(titles(second.batch).every((title) => title.startsWith("R2"))).toBe(true);
    const third = following(go(second, reported(all(second.batch))));
    expect(titles(third.batch).every((title) => title.startsWith("R3"))).toBe(true);
    const fourth = following(go(third, reported(all(third.batch))));
    expect(fourth.batch).toMatchObject([{ scenario: "R1 S3", viewports: ["mobile"] }]);
    expect(fourth.progress.queue).toEqual([]);
  });

  it("packs the checks still open again, at most 10 scenarios a batch", () => {
    let state = start(8, 8);
    const half = (batch: QaBatch) => all(batch).filter((row) => row.viewport === "desktop" || Number(row.scenario.slice(4)) <= 2);
    state = following(go(state, reported(half(state.batch))));
    state = following(go(state, reported(half(state.batch))));
    expect([state.batch.length, state.progress.queue.map((batch) => batch.length)]).toEqual([6, [6]]);
  });

  it("goes on after a session that settles nothing but reports a major finding", () => {
    const state = start(10, 10);
    const step = go(state, reported(all(state.batch).map((row) => ({ ...row, status: "unchecked" as const })), [finding("major")]));
    expect(step.failure).toBeUndefined();
    expect(titles(following(step).batch)[0]).toBe("R2 S1");
  });

  it("gives a session that settles nothing its batch again, with the evidence and its notes", () => {
    const state = start(10, 10);
    const step = go(state, reported(all(state.batch).map((row) => ({ ...row, status: "unchecked" as const, note: "Too slow" })), [finding("minor")]));
    expect(step.failure?.reason).toBe("no-progress");
    expect(step.failure?.evidence).toContain("Too slow");
    expect(step.next).toMatchObject({ kind: "session", evidence: step.failure });
    const next = following(step);
    expect(titles(next.batch)).toEqual(titles(state.batch));
    expect(next.batch[0]?.earlier).toMatchObject([{ note: "Too slow" }, { note: "Too slow" }]);
    expect(next.progress).toMatchObject({ queue: state.progress.queue, sessions: [{ failure: "no-progress" }], findings: [finding("minor")] });
  });

  it("gives the batch of a session that failed again, with its evidence", () => {
    const state = start(10, 10);
    const step = go(state, failed("invalid-result"));
    expect(step.next).toEqual({ kind: "session", batch: state.batch, evidence: { reason: "invalid-result", evidence: "it was invalid-result" } });
    expect(step.progress).toMatchObject({ checks: state.progress.checks, queue: state.progress.queue });
  });

  it("Scenario: QA stopped on its turn cap splits its batch", () => {
    for (const reason of ["max-turns", "budget"] as const) {
      const state = start(10, 10);
      const step = go(state, failed(reason));
      expect(step.failure?.reason).toBe(reason);
      expect(step.next).toMatchObject({ kind: "session", evidence: { reason } });
      const second = following(step);
      expect(titles(second.batch)).toEqual(titles(state.batch).slice(0, 5));
      const third = following(go(second, reported(all(second.batch))));
      expect(titles(third.batch)).toEqual(titles(state.batch).slice(5));
      expect(titles(following(go(third, reported(all(third.batch)))).batch)[0]).toBe("R2 S1");
    }
  });

  it("does not split one scenario", () => {
    const state = start(1);
    const step = go(state, failed("max-turns"));
    expect(following(step).batch).toEqual(state.batch);
    expect(step.progress.queue).toEqual([]);
  });

  it("Scenario: Session between two failed sign-ins starts the count again", () => {
    const state = start(10, 10);
    const first = go(state, failed("login-failed"));
    expect(first.next).toEqual({ kind: "session", batch: state.batch });
    const next = following(first);
    const second = following(go(next, reported(all(next.batch))));
    expect(titles(second.batch)[0]).toBe("R2 S1");
    const third = go(second, failed("login-failed"));
    expect(third.next).toEqual({ kind: "session", batch: second.batch });
    expect(failedSignInsInARow(third.progress)).toBe(1);
    // Control: the next one is the second in a row.
    expect(go(following(third), failed("login-failed")).next).toEqual({ kind: "escalate", reason: "login-failed" });
  });

  it("Scenario: Failed session shows that the login works", () => {
    for (const reason of ["max-turns", "budget", "error", "no-result", "invalid-result"] as const) {
      let state = following(go(start(10, 10), failed("login-failed")));
      state = following(go(state, failed(reason)));
      const step = go(state, failed("login-failed"));
      expect(step.next, reason).toEqual({ kind: "session", batch: state.batch });
    }
  });

  it("neither counts a task without an outcome as a failed sign-in, nor lets it start the count again", () => {
    let state = following(go(start(10, 10), failed("no-outcome")));
    expect(failedSignInsInARow(state.progress)).toBe(0);
    state = following(go(state, failed("login-failed")));
    state = following(go(state, failed("no-outcome")));
    expect(failedSignInsInARow(state.progress)).toBe(1);
    expect(go(state, failed("login-failed")).next).toEqual({ kind: "escalate", reason: "login-failed" });
  });
});

describe("how a run ends", () => {
  it("Scenario: Run with every check settled is clean", () => {
    const state = start(3);
    const step = go(state, reported(all(state.batch), [finding("minor")]));
    expect(step.next).toEqual({ kind: "verdict", verdict: "clean" });
    expect(step.progress.sessions).toEqual([{ attempt, failure: null }]);
  });

  it("goes on after a failed check until every batch had its session", () => {
    const state = start(10, 1);
    const first = go(state, reported(all(state.batch, { "R1 S1 desktop": { status: "fail" } })));
    const next = following(first);
    expect(go(next, reported(all(next.batch))).next).toEqual({ kind: "verdict", verdict: "issues" });
  });

  it("ends at once when all the session's checks are blocked, and not when some are", () => {
    const state = start(10, 10);
    const blocked = all(state.batch).map((row) => ({ ...row, status: "blocked" as const }));
    expect(go(state, reported(blocked)).next).toEqual({ kind: "verdict", verdict: "issues" });
    expect(go(state, reported(blocked.slice(1))).next.kind).toBe("session");
  });

  it("escalates at once on the wrong auth mode, also with a known defect", () => {
    const state = start(10, 1);
    const next = following(go(state, reported(all(state.batch, { "R1 S1 desktop": { status: "fail" } }))));
    expect(go(next, failed("auth-mode-mismatch")).next).toEqual({ kind: "escalate", reason: "auth-mode-mismatch" });
  });

  it("escalates on the third failed session in a row", () => {
    let state = start(10);
    state = following(go(state, failed("error")));
    state = following(go(state, failed("max-turns")));
    expect(go(state, failed("no-outcome")).next).toEqual({ kind: "escalate", reason: "failed-sessions" });
  });

  it("Scenario: Progress resets the failures in a row", () => {
    let state = start(10);
    state = following(go(state, failed("error")));
    state = following(go(state, failed("error")));
    state = following(go(state, reported([entry("R1 S1", "desktop")])));
    expect(failedInARow(state.progress)).toBe(0);
    const step = go(state, failed("error"));
    expect(step.next.kind).toBe("session");
    expect(failedInARow(step.progress)).toBe(1);
  });

  it("ends with the verdict issues when a limit comes after a failed check or a major finding", () => {
    for (const [over, findings] of [[{ "R1 S1 desktop": { status: "fail" } }, []], [{}, [finding("major")]]] as [Record<string, Partial<Entry>>, QaFinding[]][]) {
      const first = start(10, 1);
      let state = following(go(first, reported(all(first.batch, over), findings)));
      state = following(go(state, failed("error")));
      state = following(go(state, failed("error")));
      expect(go(state, failed("error")).next).toEqual({ kind: "verdict", verdict: "issues" });
    }
  });

  it("escalates at a limit when checks are blocked only, and none failed", () => {
    const first = start(10, 1);
    let state = following(go(first, reported(all(first.batch, { "R1 S1 desktop": { status: "blocked" } }))));
    state = following(go(state, failed("error")));
    state = following(go(state, failed("error")));
    expect(go(state, failed("error")).next).toEqual({ kind: "escalate", reason: "failed-sessions" });
  });

  it("escalates at the session limit, the batches at the start and 4 more, failed sign-ins aside", () => {
    let state = start(10);
    state = following(go(state, failed("login-failed")));
    // One check a session: every session makes progress, and the fifth is the last.
    for (let session = 1; session <= 4; session += 1) state = following(go(state, reported([entry(`R1 S${String(session)}`, "desktop")])));
    const last = go(state, reported([entry("R1 S5", "desktop")]));
    expect(last.next).toEqual({ kind: "escalate", reason: "session-limit" });
    expect(last.failure).toBeUndefined();
    expect(openChecks(last)).toHaveLength(15);
  });

  it("ends a run that alternates failed sign-ins and sessions at its session limit, after at most twice as many attempts", () => {
    let state = start(10);
    const limit = sessionLimit(state.progress);
    let step: QaAdvance | undefined;
    let attempts = 0;
    while (step === undefined || step.next.kind === "session") {
      attempts += 1;
      // Every session settles one check, so only the limit can end the run.
      step = go(state, attempts % 2 === 1 ? failed("login-failed") : reported([entry(`R1 S${String(attempts / 2)}`, "desktop")]));
      if (step.next.kind === "session") state = following(step);
      expect(attempts).toBeLessThanOrEqual(2 * limit);
    }
    expect(step.next).toEqual({ kind: "escalate", reason: "session-limit" });
    expect(attempts).toBe(2 * limit);
  });

  it("does not count a failed sign-in among the failures in a row, nor let it reset them", () => {
    let state = start(10);
    for (const reason of ["error", "login-failed", "error"] as const) state = following(go(state, failed(reason)));
    expect(go(state, failed("error")).next).toEqual({ kind: "escalate", reason: "failed-sessions" });
  });

  it("is clean at once with nothing to check, but not when that task failed", () => {
    const state: State = planQa({ specs: [], tests: new Map(), isBrowserTest: () => true, viewports: ["desktop"], batchSize: 10 });
    const step = go(state, reported([]));
    expect(step).toMatchObject({ next: { kind: "verdict", verdict: "clean" } });
    expect(step.failure).toBeUndefined();
    expect(go(state, failed("no-outcome")).next).toMatchObject({ kind: "session", batch: [] });
  });

  it("makes the run's report so far, with every check", () => {
    const state = start(10, 1);
    const step = go(state, reported(all(state.batch)));
    const commit = "a".repeat(40);
    const report = qaRunReport(step.progress, commit);
    expect(QaRunReport.parse(report)).toEqual(report);
    expect(report).toMatchObject({ commit, covered: [], untested: state.progress.plan.untested });
    expect(report.checks.filter((check) => !check.settled)).toHaveLength(2);
  });
});
