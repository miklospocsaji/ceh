// The plan of a QA run and its batches (add-qa-skip-check task 2.3; design.md, decisions 1 and 5).
import { describe, expect, it } from "vitest";
import { QaProgress } from "@ceh/factory-artifacts";
import { batchOf, packBatches, parseScenarios, planQa } from "../src/qa-plan.ts";

const BOTH = ["desktop", "mobile"] as const;
const inWeb = (path: string) => path.startsWith("app/web/test/");

/** A delta spec with one requirement per count, its scenarios named `R<i> S<k>`. */
function spec(...counts: number[]): { capability: string; content: string }[] {
  const requirements = counts.map((count, i) => {
    const scenarios = Array.from({ length: count }, (_, k) => `#### Scenario: R${String(i + 1)} S${String(k + 1)}\n- **WHEN** w${String(k + 1)}\n- **THEN** t${String(k + 1)}\n`);
    return `### Requirement: R${String(i + 1)}\nThe app SHALL do ${String(i + 1)}.\n\n${scenarios.join("\n")}`;
  });
  return [{ capability: "words", content: `# Spec Delta\n\n## ADDED Requirements\n\n${requirements.join("\n")}` }];
}

const plan = (specs: { capability: string; content: string }[], tests: Record<string, string[]> = {}) =>
  planQa({ specs, tests: new Map(Object.entries(tests)), isBrowserTest: inWeb, viewports: BOTH, batchSize: 10 });

describe("the QA plan", () => {
  it("Scenario: Large change is split into batches", () => {
    const { progress, batch } = plan(spec(6, 8, 7, 4, 8));
    const batches = [batch.map((entry) => entry.scenario), ...progress.queue];
    expect(progress.plan.batches).toBe(4);
    expect(batches.map((titles) => titles.length)).toEqual([10, 8, 7, 8]);
    // Each requirement is whole in one batch: the first holds R1 and R4.
    expect(batches.map((titles) => [...new Set(titles.map((title) => title.split(" ")[0]))])).toEqual([["R1", "R4"], ["R2"], ["R3"], ["R5"]]);
    expect(batches.flat()).toHaveLength(33);
    expect(progress.checks).toHaveLength(66);
    expect(progress.checks.every((check) => !check.settled && check.status === null)).toBe(true);
    expect(QaProgress.parse(progress)).toEqual(progress);
  });

  it("cuts a requirement of more than 10 scenarios into tens", () => {
    const sizes = packBatches(parseScenarios(spec(23)), 10).map((batch) => batch.length);
    expect(sizes).toEqual([10, 10, 3]);
    // What is left over shares its batch, as any requirement.
    expect(packBatches(parseScenarios(spec(23, 5)), 10).map((batch) => batch.length)).toEqual([10, 10, 8]);
  });

  it("Scenario: Scenario with a browser test is checked in the browser", () => {
    const { progress, batch } = plan(spec(1), { "R1 S1": ["app/api/test/a.test.ts", "app/web/test/a.test.tsx"] });
    expect(batch.map((entry) => entry.scenario)).toEqual(["R1 S1"]);
    expect(batch[0]?.viewports).toEqual(["desktop", "mobile"]);
    expect(progress.plan).toMatchObject({ covered: [], untested: [] });
  });

  it("Scenario: Scenario with only API tests is covered by tests", () => {
    const { progress, batch } = plan(spec(2), { "R1 S1": ["app/api/test/a.test.ts"], "R1 S2": ["app/web/test/a.test.tsx"] });
    expect(batch.map((entry) => entry.scenario)).toEqual(["R1 S2"]);
    expect(progress.plan.covered).toEqual(["R1 S1"]);
    expect(progress.checks.some((check) => check.scenario === "R1 S1")).toBe(false);
  });

  it("Scenario: Scenario no test names is checked in the browser", () => {
    const { progress, batch } = plan(spec(2), { "R1 S1": ["app/web/test/a.test.tsx"] });
    expect(batch.map((entry) => entry.scenario)).toEqual(["R1 S1", "R1 S2"]);
    expect(progress.plan.untested).toEqual(["R1 S2"]);
  });

  it("has an empty first batch when every scenario is covered by tests", () => {
    const { progress, batch } = plan(spec(2), { "R1 S1": ["app/api/test/a.test.ts"], "R1 S2": ["infra/test/a.test.ts"] });
    expect(batch).toEqual([]);
    expect(progress).toMatchObject({ plan: { batches: 0, browser: [], covered: ["R1 S1", "R1 S2"] }, checks: [], queue: [], sessions: [] });
  });
});

describe("the scenarios in full", () => {
  it("holds the requirement's text, and the whole WHEN and THEN with their further lines", () => {
    const content = [
      "## ADDED Requirements",
      "",
      "### Requirement: Words are listed",
      "The table SHALL list words.",
      "",
      "- on every page",
      "",
      "#### Scenario: Table loads",
      "- **WHEN** the page opens",
      "  with 6 words",
      "- **AND** the API answers",
      "- **THEN** 6 rows show",
      "- **AND** the count says 6",
      "",
      "#### Scenario: Given first",
      "- **GIVEN** no words",
      "- **WHEN** the page opens",
      "- **THEN** it says so",
      "",
      "## REMOVED Requirements",
      "",
      "### Requirement: Old",
      "**Reason**: gone",
      "",
    ].join("\r\n");
    expect(parseScenarios([{ capability: "words", content }])).toEqual([
      {
        capability: "words",
        requirement: "Words are listed",
        requirementText: "The table SHALL list words.\n\n- on every page",
        scenario: "Table loads",
        when: "the page opens\n  with 6 words\n- **AND** the API answers",
        then: "6 rows show\n- **AND** the count says 6",
      },
      {
        capability: "words",
        requirement: "Words are listed",
        requirementText: "The table SHALL list words.\n\n- on every page",
        scenario: "Given first",
        when: "- **GIVEN** no words\n- **WHEN** the page opens",
        then: "it says so",
      },
    ]);
  });

  it("takes a title once, and keeps a scenario with no THEN", () => {
    const content = "### Requirement: A\ntext\n#### Scenario: One\n- **WHEN** x\n#### Scenario: One\n- **WHEN** y\n- **THEN** z\n";
    expect(parseScenarios([{ capability: "a", content }])).toMatchObject([{ scenario: "One", when: "x", then: "" }]);
  });
});

describe("a batch", () => {
  it("holds only the open viewports, with their earlier notes and where the scenario was checked", () => {
    const { progress } = plan(spec(2));
    const checks = progress.checks.map((check) => {
      if (check.scenario !== "R1 S1") return { ...check, settled: true, status: "pass" as const, note: "Seen", attempt: 1 };
      return check.viewport === "desktop"
        ? { ...check, settled: true, status: "pass" as const, note: "Seen", attempt: 1 }
        : { ...check, status: "skipped" as const, skipReason: "not-observable" as const, note: "No way", attempt: 1, skips: 1 };
    });
    // R1 S2 has nothing open, so it is left out.
    expect(batchOf({ ...progress, checks }, ["R1 S1", "R1 S2"])).toMatchObject([
      { scenario: "R1 S1", viewports: ["mobile"], checkedOn: ["desktop"], earlier: [{ viewport: "mobile", attempt: 1, status: "skipped", skipReason: "not-observable", note: "No way" }] },
    ]);
  });
});
