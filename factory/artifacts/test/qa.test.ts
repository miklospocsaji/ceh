// The QA report and the files of a QA run (add-qa-explorer task 2.2; design.md, "Files of a QA run").
import { describe, expect, it } from "vitest";
import { QA_FAILURE_REASONS, QaInput, QaNext, QaOutcome, QaReport, resultSchemas } from "../src/index.ts";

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

const cleanReport = {
  verdict: "clean",
  scenarios: [entry("Upload button imports the file", "desktop"), entry("Upload button imports the file", "mobile")],
  findings: [{ severity: "minor", location: "upload page", summary: "The label wraps on mobile", scenario: null }],
};

describe("QaReport", () => {
  it("holds a verdict, an entry per scenario and viewport, and findings", () => {
    expect(QaReport.parse(cleanReport)).toEqual(cleanReport);
    expect(resultSchemas["qa-report"]).toBe(QaReport);
  });

  it("Scenario: Clean verdict with a failed scenario is refused", () => {
    const failed = { ...cleanReport, scenarios: [entry("Upload button imports the file", "desktop"), entry("Upload button imports the file", "mobile", "fail", "Nothing happens on tap")] };
    const result = QaReport.safeParse(failed);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["verdict"]);
    // Control: the same report with the verdict issues is valid.
    expect(QaReport.safeParse({ ...failed, verdict: "issues" }).success).toBe(true);
  });

  it("refuses a clean verdict with a blocked scenario or a major finding, and issues with neither", () => {
    const blocked = { ...cleanReport, scenarios: [entry("Upload button imports the file", "desktop", "blocked", "The page showed the user signed out")] };
    expect(QaReport.safeParse(blocked).success).toBe(false);
    const major = { ...cleanReport, findings: [{ severity: "major", location: "upload page", summary: "The page scrolls sideways", scenario: "Upload button imports the file" }] };
    expect(QaReport.safeParse(major).success).toBe(false);
    expect(QaReport.safeParse({ ...major, verdict: "issues" }).success).toBe(true);
    expect(QaReport.safeParse({ ...cleanReport, verdict: "issues" }).success).toBe(false);
  });

  it("Scenario: Skipped scenario needs a reason", () => {
    const skipped = (note: string, reason: string | null = "not-observable") => ({ ...cleanReport, scenarios: [entry("Upload is stored in the database", "desktop", "skipped", note, reason)] });
    expect(QaReport.safeParse(skipped("")).success).toBe(false);
    expect(QaReport.safeParse(skipped("   ")).success).toBe(false);
    // Control: a skipped scenario with a reason is valid, and does not make the verdict issues.
    for (const reason of ["not-observable", "missing-file", "cannot-arrange", "other-viewport"]) expect(QaReport.safeParse(skipped("No browser can see the database", reason)).success).toBe(true);
    // A note is not enough: the reason is one of the four.
    for (const reason of [null, "checked on desktop", ""]) expect(QaReport.safeParse(skipped("Checked on desktop", reason)).success).toBe(false);
  });

  it("Scenario: Checked scenario has no skip reason", () => {
    for (const status of ["pass", "fail", "blocked", "unchecked"] as const) {
      const report = (reason: string | null) => ({ ...cleanReport, verdict: status === "fail" || status === "blocked" ? "issues" : "clean", scenarios: [entry("Empty file is refused", "desktop", status, "", reason)] });
      expect(QaReport.safeParse(report("missing-file")).success, status).toBe(false);
      expect(QaReport.safeParse(report(null)).success, status).toBe(true);
    }
  });

  it("needs the skip reason on every entry, so structured output always has it", () => {
    const without = Object.fromEntries(Object.entries(entry("A", "desktop")).filter(([key]) => key !== "skipReason"));
    expect(QaReport.safeParse({ ...cleanReport, scenarios: [without] }).success).toBe(false);
  });

  it("does not take an unchecked scenario as an issue: the worker refuses the report instead", () => {
    const unchecked = { ...cleanReport, scenarios: [entry("A", "desktop"), entry("A", "mobile", "unchecked", "Ran out of turns")] };
    expect(QaReport.safeParse(unchecked).success).toBe(true);
    expect(QaReport.safeParse({ ...unchecked, verdict: "issues" }).success).toBe(false);
  });

  it.each([
    ["a status outside the five", { ...cleanReport, scenarios: [{ ...entry("A", "desktop"), status: "flaky" }] }],
    ["a viewport the factory has not", { ...cleanReport, scenarios: [entry("A", "tablet" as "desktop")] }],
    ["a screenshot in a folder", { ...cleanReport, scenarios: [{ ...entry("A", "desktop"), screenshots: ["../etc/passwd.png"] }] }],
    ["a screenshot that is not named .png", { ...cleanReport, scenarios: [{ ...entry("A", "desktop"), screenshots: ["shot.jpg"] }] }],
    ["an unknown key", { ...cleanReport, summary: "all good" }],
    ["no scenarios", { ...cleanReport, scenarios: [] }],
  ])("refuses %s", (_what, report) => {
    expect(QaReport.safeParse(report).success).toBe(false);
  });
});

describe("the files of a QA run", () => {
  const input = {
    target: "vocab",
    changeId: "add-trajectories",
    attempt: 1,
    commit: COMMIT,
    web: "https://test.vocab.logtion.app",
    issue: { number: 44, title: "Trajectories", body: "Create, list, rename and delete trajectories." },
    proposal: "# Proposal\n",
    specs: [{ capability: "trajectories", content: "## ADDED Requirements\n" }],
    scenarios: ["Trajectory is created", "Trajectory is renamed"],
  };

  it("names the current attempt in next.json", () => {
    expect(QaNext.parse({ attempt: 2 })).toEqual({ attempt: 2 });
    for (const value of [{}, { attempt: 0 }, { attempt: 1, input: "qa/x/1/input.json" }]) expect(QaNext.safeParse(value).success).toBe(false);
  });

  it("holds the issue, the proposal, the delta specs, the scenarios and the web URL, and no diff", () => {
    expect(QaInput.parse(input)).toEqual(input);
    expect(QaInput.safeParse({ ...input, diff: "diff --git" }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, tasks: "- [ ] 1.1" }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, scenarios: ["A", "A"] }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, scenarios: [] }).success).toBe(false);
    expect(QaInput.safeParse({ ...input, web: "http://test.vocab.logtion.app" }).success).toBe(false);
  });

  it("has an outcome that passed, or failed with a reason", () => {
    expect(QaOutcome.parse({ passed: true })).toEqual({ passed: true });
    expect(QaOutcome.parse({ passed: false, reason: "login-failed", detail: "step 3 (fill Password): no field" })).toMatchObject({ reason: "login-failed" });
    expect(QaOutcome.safeParse({ passed: false }).success).toBe(false);
    expect(QaOutcome.safeParse({ passed: true, reason: "error" }).success).toBe(false);
    expect(QA_FAILURE_REASONS).toEqual(expect.arrayContaining(["login-failed", "max-turns", "budget", "error", "no-result", "invalid-result"]));
  });
});
