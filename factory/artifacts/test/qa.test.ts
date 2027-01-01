// The QA report and the files of a QA run (add-qa-explorer task 2.2; design.md, "Files of a QA run"; add-qa-skip-check task 2.2).
import { describe, expect, it } from "vitest";
import { isQaScreenshotName, QA_FAILURE_REASONS, QaInput, QaNext, QaOutcome, QaReport, QaRunReport, qaVerdict, resultSchemas, type QaRunCheck } from "../src/index.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const entry = (
  scenario: string,
  viewport: "desktop" | "mobile",
  status: "pass" | "fail" | "blocked" | "skipped" | "unchecked" = "pass",
  note = "",
  skipReason: string | null = status === "skipped" ? "not-observable" : null,
) => ({
  scenario,
  viewport,
  status,
  skipReason,
  steps: ["Opened the app", "Clicked Upload"],
  screenshots: [`${viewport}-upload.png`],
  note,
});

const report = {
  scenarios: [entry("Upload button imports the file", "desktop", "pass", "Six books listed"), entry("Upload button imports the file", "mobile", "pass", "Six books listed")],
  findings: [{ severity: "minor", location: "upload page", summary: "The label wraps on mobile", scenario: null }],
};

/** A report as the factory stored them before add-qa-skip-check. */
const oldReport = { verdict: "clean", ...report };

describe("QaReport", () => {
  it("holds an entry per scenario and viewport, and findings", () => {
    expect(QaReport.parse(report)).toEqual(report);
    expect(resultSchemas["qa-report"]).toBe(QaReport);
  });

  it("Scenario: Report with a verdict is refused", () => {
    for (const verdict of ["clean", "issues"]) {
      const result = QaReport.safeParse({ ...report, verdict });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain("verdict");
    }
  });

  it("does not fail on a rule between two fields: the worker judges each check", () => {
    for (const scenarios of [
      [entry("A", "desktop", "skipped", "", "not-observable")],
      [entry("A", "desktop", "skipped", "No way to do it", null)],
      [entry("A", "desktop", "pass", "Seen", "missing-file")],
      [entry("A", "desktop", "pass", "")],
      [entry("A", "desktop"), entry("A", "desktop", "fail")],
    ]) {
      expect(QaReport.safeParse({ ...report, scenarios }).success).toBe(true);
    }
  });

  it("does not fail on a screenshot's name, nor on a session that has findings only", () => {
    for (const name of ["../etc/passwd.png", "shots/a.png", "shot.jpg", ""]) {
      expect(QaReport.safeParse({ ...report, scenarios: [{ ...entry("A", "desktop"), screenshots: [name] }] }).success).toBe(true);
      expect(isQaScreenshotName(name), name).toBe(false);
    }
    expect(isQaScreenshotName("page-2026-12-21T10-00-00.png")).toBe(true);
    expect(QaReport.safeParse({ ...report, scenarios: [] }).success).toBe(true);
  });

  it("takes a skip for want of a tool (add-qa-swipes)", () => {
    const scenarios = [entry("Pinch makes the text larger", "mobile", "skipped", "No tool pinches", "missing-tool")];
    expect(QaReport.parse({ ...report, scenarios }).scenarios).toEqual(scenarios);
  });

  it("needs the skip reason on every entry, so structured output always has it", () => {
    const without = Object.fromEntries(Object.entries(entry("A", "desktop")).filter(([key]) => key !== "skipReason"));
    expect(QaReport.safeParse({ ...report, scenarios: [without] }).success).toBe(false);
  });

  it.each([
    ["a status outside the five", { ...report, scenarios: [{ ...entry("A", "desktop"), status: "flaky" }] }],
    ["a skip reason outside the five", { ...report, scenarios: [entry("A", "desktop", "skipped", "Checked on desktop", "checked on desktop")] }],
    ["a viewport the factory has not", { ...report, scenarios: [entry("A", "tablet" as "desktop")] }],
    ["an unknown key", { ...report, summary: "all good" }],
  ])("refuses %s", (_what, value) => {
    expect(QaReport.safeParse(value).success).toBe(false);
  });
});

const check = (over: Partial<QaRunCheck> = {}): QaRunCheck => ({
  scenario: "Trajectory is created",
  viewport: "desktop",
  settled: true,
  status: "pass",
  skipReason: null,
  note: "The new row is listed",
  steps: ["Clicked New"],
  screenshots: ["a.png"],
  attempt: 1,
  skips: 0,
  ...over,
});

const run: QaRunReport = {
  commit: COMMIT,
  checks: [check(), check({ viewport: "mobile", settled: false, status: null, note: "", steps: [], screenshots: [], attempt: null })],
  covered: ["A to Z order"],
  untested: [],
  findings: [],
};

describe("QaRunReport", () => {
  it("holds the run's checks, settled and open, and no verdict", () => {
    expect(QaRunReport.parse(run)).toEqual(run);
    expect(QaRunReport.safeParse({ ...run, verdict: "clean" }).success).toBe(false);
  });

  it("does not take a report of the older format, nor a session's", () => {
    expect(QaRunReport.safeParse(oldReport).success).toBe(false);
    expect(QaRunReport.safeParse(report).success).toBe(false);
  });

  it("keeps no screenshot name that is not a plain .png file name", () => {
    expect(QaRunReport.safeParse({ ...run, checks: [check({ screenshots: ["../a.png"] })] }).success).toBe(false);
  });
});

describe("qaVerdict", () => {
  const finding = (severity: "blocker" | "major" | "minor") => ({ severity, location: "table", summary: "Scrolls sideways", scenario: null });

  it("is clean when every check is settled and none is a problem", () => {
    expect(qaVerdict({ checks: [check(), check({ viewport: "mobile", status: "skipped", skipReason: "missing-file" })], findings: [finding("minor")] })).toBe("clean");
    expect(qaVerdict({ checks: [], findings: [] })).toBe("clean");
  });

  it("is issues with a failed or blocked check, or a blocker or major finding, also while checks are open", () => {
    const open = check({ viewport: "mobile", settled: false, status: "unchecked" });
    for (const status of ["fail", "blocked"] as const) expect(qaVerdict({ checks: [check({ status }), open], findings: [] })).toBe("issues");
    for (const severity of ["blocker", "major"] as const) expect(qaVerdict({ checks: [check(), open], findings: [finding(severity)] })).toBe("issues");
  });

  it("is none while a check is open and nothing is wrong", () => {
    expect(qaVerdict(run)).toBeUndefined();
  });
});

describe("the files of a QA run", () => {
  const scenario = {
    capability: "trajectories",
    requirement: "Trajectories are created",
    requirementText: "The app SHALL create a trajectory.",
    scenario: "Trajectory is created",
    when: "the user submits a name",
    then: "the table lists it",
  };
  const input = {
    target: "vocab",
    changeId: "add-trajectories",
    attempt: 2,
    commit: COMMIT,
    web: "https://test.vocab.logtion.app",
    issue: { number: 44, title: "Trajectories", body: "Create, list, rename and delete trajectories." },
    proposal: "# Proposal\n",
    specs: [{ capability: "trajectories", content: "## ADDED Requirements\n" }],
    batch: [{ ...scenario, viewports: ["mobile"], checkedOn: ["desktop"], earlier: [{ viewport: "mobile", attempt: 1, status: "skipped", skipReason: "cannot-arrange", note: "No way" }] }],
    progress: {
      plan: { browser: [scenario], batches: 1, covered: ["A to Z order"], untested: [] },
      checks: run.checks,
      queue: [["Trajectory is renamed"]],
      findings: [],
      sessions: [{ attempt: 1, failure: null }],
    },
  };

  it("names the current attempt in next.json", () => {
    expect(QaNext.parse({ attempt: 2 })).toEqual({ attempt: 2 });
    for (const value of [{}, { attempt: 0 }, { attempt: 1, input: "qa/x/1/input.json" }]) expect(QaNext.safeParse(value).success).toBe(false);
  });

  it("holds the issue, the proposal, the delta specs, the batch, the run's progress and the web URL, and no diff", () => {
    expect(QaInput.parse(input)).toEqual(input);
    expect(QaInput.safeParse({ ...input, diff: "diff --git" }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, tasks: "- [ ] 1.1" }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, batch: [{ ...scenario, viewports: [], checkedOn: [], earlier: [] }] }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, web: "http://test.vocab.logtion.app" }).success).toBe(false);
  });

  it("takes an empty batch: a change with no browser scenario", () => {
    const empty = { plan: { browser: [], batches: 0, covered: ["A to Z order"], untested: [] }, checks: [], queue: [], findings: [], sessions: [] };
    expect(QaInput.safeParse({ ...input, batch: [], progress: empty }).success).toBe(true);
  });

  it("does not take an input of the older format", () => {
    const rest = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "batch" && key !== "progress"));
    expect(QaInput.safeParse({ ...rest, scenarios: ["Trajectory is created"] }).success).toBe(false);
    expect(QaInput.safeParse(rest).success).toBe(false);
  });

  it("has an outcome that passed, or failed with a reason", () => {
    expect(QaOutcome.parse({ passed: true })).toEqual({ passed: true });
    expect(QaOutcome.parse({ passed: false, reason: "login-failed", detail: "step 3 (fill Password): no field" })).toMatchObject({ reason: "login-failed" });
    expect(QaOutcome.safeParse({ passed: false }).success).toBe(false);
    expect(QaOutcome.safeParse({ passed: true, reason: "error" }).success).toBe(false);
    expect(QA_FAILURE_REASONS).toEqual(expect.arrayContaining(["login-failed", "max-turns", "budget", "error", "no-result", "invalid-result"]));
  });
});
