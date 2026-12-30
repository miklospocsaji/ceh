// A task's build history (add-test-defect-route tasks 4.2 to 4.4): the pure fold over its attempts,
// the failures two gates runs share, and the cut of notes and patches.
import type { GateCheck, GatesResult } from "@ceh/factory-artifacts";
import type { AttemptRow } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { MAX_EARLIER_FAILURES, MAX_TEST_RETURNS, repeatedFailures, replay, type History } from "../src/build-history.ts";
import { cutStart, NOTES_LIMIT } from "../src/evidence.ts";

const ROLES = { testAuthor: "test-author", implementer: "implementer" };
const T0 = Date.UTC(2026, 11, 21);
const at = (minute: number) => new Date(T0 + minute * 60_000);

type Entry = [role: "test-author" | "implementer" | "failure-classifier", outcome: "ok" | "red" | "aborted" | "flaky" | "bug" | "test-defect" | "infra" | "design-flaw"];

/** The attempts of one task, one a minute; an implementer's or test author's failure carries its label as evidence. */
function attempts(...entries: Entry[]): AttemptRow[] {
  return entries.map(([role, outcome], i) => ({
    id: String(i + 1),
    workItemId: "1",
    state: "build",
    role,
    n: i + 1,
    startedAt: at(i),
    endedAt: at(i),
    outcome: outcome === "ok" ? "succeeded" : outcome === "aborted" ? "aborted" : "failed",
    failureReason: outcome === "ok" || outcome === "aborted" ? null : role === "implementer" ? "green" : "red",
    authMode: null,
    costUsdEstimate: null,
    result: null,
    taskId: "1.1",
    storePrefix: `p/${String(i + 1)}`,
    classification: ["ok", "aborted", "red"].includes(outcome) ? null : { kind: outcome, evidence: `evidence ${String(i + 1)}` },
    gates: null,
    commentIds: [],
  }));
}
const T: Entry = ["test-author", "ok"];
const red: Entry = ["test-author", "red"];
const I = (outcome: Entry[1]): Entry => ["implementer", outcome];

/** What `decide` reads of a history, with attempts by id. */
const read = (h: History) => ({
  tested: h.tested,
  mode: h.mode,
  counts: [h.testFailures, h.sessions, h.infra],
  returns: h.returns,
  returned: h.returned === undefined ? undefined : [h.returned.attempt.id, h.returned.session.id],
  session: h.session?.id,
  evidence: h.evidence?.evidence,
});
const replayed = (entries: Entry[], resetAt?: Date, tested = false) => replay(ROLES, attempts(...entries), resetAt, tested);

describe("replay: a return to the test author", () => {
  it("clears both roles' counts and the evidence, and keeps the session whose patch is checked again", () => {
    expect(MAX_TEST_RETURNS).toBe(2);
    expect(read(replayed([red, T, I("bug"), I("bug"), I("test-defect")]))).toEqual({ tested: false, mode: "session", counts: [0, 0, 0], returns: 1, returned: ["5", "5"], session: "5", evidence: undefined });
  });

  it("keeps the return while the test author's attempts fail, with their evidence", () => {
    const h = replayed([T, I("test-defect"), red]);
    expect(read(h)).toMatchObject({ tested: false, counts: [1, 0, 0], returns: 1, returned: ["2", "2"] });
    expect(h.evidence?.reason).toBe("red");
  });

  it("checks the last patch once the test author passes, and goes on with a session when that fails", () => {
    expect(read(replayed([T, I("test-defect"), T]))).toMatchObject({ tested: true, mode: "recheck", returned: ["2", "2"], session: "2", evidence: undefined });
    // The check is no session; its evidence reaches the next one.
    expect(read(replayed([T, I("test-defect"), T, I("bug")]))).toMatchObject({ mode: "session", counts: [0, 0, 0], returns: 1, returned: undefined, evidence: "evidence 4" });
  });

  it("sends the task back a second time with the same session's patch", () => {
    expect(read(replayed([T, I("test-defect"), T, I("test-defect")]))).toMatchObject({ tested: false, returns: 2, returned: ["4", "2"], session: "2" });
  });

  it("uses the one re-run for a check's first `flaky`, on the base of that check", () => {
    const h = replayed([T, I("test-defect"), T, I("flaky")]);
    expect(read(h)).toMatchObject({ mode: "rerun", session: "2", returned: ["2", "2"] });
    expect(h.rerunOf?.id).toBe("4");
    // Used up before the return: a check's `flaky` counts as a bug.
    expect(read(replayed([T, I("flaky"), I("test-defect"), T, I("flaky")]))).toMatchObject({ mode: "session", returned: undefined });
  });

  it("sends the task back from a re-run, with the session that was re-checked", () => {
    expect(read(replayed([T, I("flaky"), I("test-defect")]))).toMatchObject({ returns: 1, returned: ["3", "2"], session: "2" });
  });

  it("runs the same build again after `infra` or an abort, and does not start the infra count again", () => {
    expect(read(replayed([T, I("infra"), I("test-defect"), T, I("infra")]))).toMatchObject({ mode: "recheck", counts: [0, 0, 2], returned: ["3", "3"] });
    expect(read(replayed([T, I("test-defect"), T, I("aborted")]))).toMatchObject({ mode: "recheck", returned: ["2", "2"], session: "2" });
    expect(read(replayed([T, I("test-defect"), ["test-author", "aborted"]]))).toMatchObject({ tested: false, counts: [0, 0, 0], returned: ["2", "2"] });
  });

  it("starts from committed tests in a fix round", () => {
    expect(read(replayed([I("test-defect")], undefined, true))).toMatchObject({ tested: false, returns: 1, returned: ["1", "1"] });
  });

  it("keeps an unfinished return over the /resume of an escalation, and starts its counts again", () => {
    const third: Entry[] = [T, I("test-defect"), T, I("test-defect"), T, I("test-defect")];
    expect(replayed(third).returns).toBe(3);
    const resumed = replayed(third, at(10));
    expect(read(resumed)).toMatchObject({ tested: false, returns: 0, returned: ["6", "2"], counts: [0, 0, 0] });
    expect(resumed.last).toBeUndefined();
    // Escalated on the third infra while the patch waited: the check runs first.
    expect(read(replayed([T, I("test-defect"), T, I("infra"), I("infra"), I("infra")], at(10)))).toMatchObject({ tested: true, mode: "recheck", session: "2", counts: [0, 0, 0] });
    // A re-run that waited checks the patch at the head, and may use a re-run again.
    expect(read(replayed([T, I("test-defect"), T, I("flaky"), I("infra")], at(10)))).toMatchObject({ mode: "recheck", session: "2" });
    // With no return, an escalation starts with a session, as before.
    expect(read(replayed([T, I("flaky")], at(10)))).toMatchObject({ mode: "session", session: undefined, returned: undefined });
  });

  it("names the last implementer session in any count, a gates-only run not among them", () => {
    expect(replayed([T, I("bug"), I("flaky"), I("bug")]).lastSession?.id).toBe("3");
    expect(replayed([T, I("test-defect"), T, I("bug")], at(10)).lastSession?.id).toBe("2");
  });
});

describe("replay: the failures before the last one (fix-red-gate-built-scenarios, decision 6)", () => {
  /** The labels' evidence, oldest first, the last failure at the end. */
  const failures = (h: History) => [...h.earlier, ...(h.evidence === undefined ? [] : [h.evidence])].map((failure) => failure.evidence);

  it("moves the last failure to the earlier ones when another follows, and keeps 3 of them", () => {
    expect(MAX_EARLIER_FAILURES).toBe(3);
    expect(replayed([T, I("bug")]).earlier).toEqual([]);
    expect(failures(replayed([T, I("bug"), I("bug")]))).toEqual(["evidence 2", "evidence 3"]);
    // Only a /resume allows as many: it keeps them all, and starts the counts again.
    const resumed = replayed([T, I("bug"), I("bug"), I("bug"), I("bug"), I("bug")], at(3.5));
    expect(failures(resumed)).toEqual(["evidence 3", "evidence 4", "evidence 5", "evidence 6"]);
    expect(resumed.sessions).toBe(2);
    expect(failures(replayed([T, I("bug"), I("bug")], at(10)))).toEqual(["evidence 2", "evidence 3"]);
  });

  it("leaves out `infra` failures, aborted attempts and a `flaky` one whose gates run again", () => {
    expect(failures(replayed([T, I("bug"), I("infra"), I("aborted"), I("bug")]))).toEqual(["evidence 2", "evidence 5"]);
    expect(failures(replayed([T, I("bug"), I("flaky"), I("bug")]))).toEqual(["evidence 2", "evidence 4"]);
    // The second `flaky` counts as a bug, so it is one of them.
    expect(failures(replayed([T, I("flaky"), I("flaky"), I("bug")]))).toEqual(["The failure classifier labelled the failure `flaky`: evidence 3", "evidence 4"]);
  });

  it("clears them on a success and on a return", () => {
    expect(failures(replayed([red, red, T]))).toEqual([]);
    expect(failures(replayed([red, red, T, I("bug")]))).toEqual(["evidence 4"]);
    expect(failures(replayed([T, I("bug"), I("bug"), I("test-defect")]))).toEqual([]);
    expect(replayed([T, I("bug"), I("bug"), I("test-defect"), red]).earlier).toEqual([]);
  });
});

describe("repeatedFailures", () => {
  const check = (name: GateCheck["name"], over: Partial<GateCheck> = {}): GateCheck => ({ name, passed: false, exitCode: 1, durationMs: 1, output: `${name} ${String(Math.random())}`, ...over });
  const gates = (...checks: GateCheck[]): GatesResult => ({ mode: "green", changeId: "add-x", taskId: "1.1", passed: false, checks });
  const test = (name: string, problem: "failed" | "load-error" = "failed", file = "a.test.ts") => ({ file, name, problem });

  it("compares tests by check, file and name, and ignores order and output", () => {
    const before = gates(check("unit", { tests: [test("one"), test("two")] }));
    expect(repeatedFailures(before, gates(check("unit", { tests: [test("three"), test("two")] })))).toEqual(["check `unit`: a.test.ts > two"]);
    expect(repeatedFailures(before, gates(check("unit", { tests: [test("two", "failed", "b.test.ts")] })))).toEqual([]);
  });

  it("compares a file that does not load, missing scenarios, and a check that lists neither", () => {
    const load = gates(check("unit", { tests: [test("", "load-error")] }));
    expect(repeatedFailures(load, load)).toEqual(["check `unit`: a.test.ts (the file did not load)"]);
    expect(repeatedFailures(load, gates(check("unit", { tests: [test("one")] })))).toEqual([]);
    const missing = gates(check("coverage", { missing: ["A", "B"], exitCode: null }));
    expect(repeatedFailures(missing, gates(check("coverage", { missing: ["B", "C"] })))).toEqual(['check `coverage`: no test for the scenario "B"']);
    // The unit check failed without a report, and typecheck lists nothing ever.
    expect(repeatedFailures(gates(check("typecheck"), check("unit")), gates(check("typecheck"), check("unit", { tests: [] })))).toEqual(["check `typecheck`", "check `unit`"]);
    expect(repeatedFailures(gates(check("unit")), gates(check("unit", { tests: [test("one")] })))).toEqual([]);
  });

  it("leaves out checks that passed, and reads no gates as no failure", () => {
    expect(repeatedFailures(gates(check("lint", { passed: true })), gates(check("lint")))).toEqual([]);
    expect(repeatedFailures(null, gates(check("lint")))).toEqual([]);
  });
});

describe("cutStart", () => {
  it("keeps a text within the limit as it is", () => {
    expect(cutStart("notes", NOTES_LIMIT)).toBe("notes");
    expect(cutStart("x".repeat(10), 10)).toBe("x".repeat(10));
  });

  it("keeps the start up to a line end, and says that it was cut", () => {
    const text = Array.from({ length: 1000 }, (_, i) => `line ${String(i)}`).join("\n");
    const cut = cutStart(text, 1000);
    const kept = cut.slice(0, cut.lastIndexOf("\n") + 1);
    expect(text.startsWith(kept)).toBe(true);
    expect(kept.length).toBeLessThanOrEqual(1000);
    expect(kept.length).toBeGreaterThan(980);
    expect(cut).toMatch(/\n\[cut: the first \d+ of 8889 bytes\]$/);
  });

  it("cuts one long line at a whole character", () => {
    const cut = cutStart(`a\n${"é".repeat(100)}`, 51);
    expect(cut).toBe(`a\n${"é".repeat(24)}\n[cut: the first 50 of 202 bytes]`);
  });
});
