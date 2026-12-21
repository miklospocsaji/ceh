/**
 * What a QA run checks (add-qa-skip-check design, decisions 1 and 5). Pure functions: the specs, the
 * tests that name each scenario and the target's settings are passed in, and so is the batch size,
 * since `qa-run.ts`, which has it, uses this file.
 */
import type { QaBatch, QaPlanScenario, QaProgress, QaViewport } from "@ceh/factory-artifacts";

export interface QaPlanOptions {
  /** The delta specs at the reviewed head. */
  specs: readonly { capability: string; content: string }[];
  /** The test files that name each scenario, by exact title: `scenarioTests` of `@ceh/factory-gates`. */
  tests: ReadonlyMap<string, readonly string[]>;
  /** Whether a test file is one of the target's browser tests. */
  isBrowserTest: (path: string) => boolean;
  /** The target's viewports. */
  viewports: readonly QaViewport[];
  /** The most scenarios a batch holds. */
  batchSize: number;
}

/**
 * A new QA run, with every check open, and its first batch. A scenario is checked in the browser
 * when a browser test names it, or no test does; every other one is covered by tests. With no
 * browser scenario the batch is empty.
 */
export function planQa(options: QaPlanOptions): { progress: QaProgress; batch: QaBatch } {
  const scenarios = parseScenarios(options.specs);
  const filesOf = (scenario: QaPlanScenario) => options.tests.get(scenario.scenario) ?? [];
  const inBrowser = (scenario: QaPlanScenario) => filesOf(scenario).length === 0 || filesOf(scenario).some(options.isBrowserTest);
  const browser = scenarios.filter(inBrowser);
  const batches = packBatches(browser, options.batchSize).map((batch) => batch.map((scenario) => scenario.scenario));
  const progress: QaProgress = {
    plan: {
      browser,
      batches: batches.length,
      covered: scenarios.filter((scenario) => !inBrowser(scenario)).map((scenario) => scenario.scenario),
      untested: browser.filter((scenario) => filesOf(scenario).length === 0).map((scenario) => scenario.scenario),
    },
    checks: browser.flatMap(({ scenario }) =>
      options.viewports.map((viewport) => ({ scenario, viewport, settled: false, status: null, skipReason: null, note: "", steps: [], screenshots: [], attempt: null, skips: 0 })),
    ),
    queue: batches.slice(1),
    findings: [],
    sessions: [],
  };
  return { progress, batch: batchOf(progress, batches[0] ?? []) };
}

/** Every scenario of the delta specs in full, in order; a title that comes twice counts once, as its first. */
export function parseScenarios(specs: readonly { capability: string; content: string }[]): QaPlanScenario[] {
  const found = new Map<string, QaPlanScenario>();
  for (const { capability, content } of specs) {
    let requirement = "";
    let requirementText: string[] = [];
    // The lines of the requirement's text or the scenario's steps, whichever the last heading opened.
    let lines: string[] = [];
    let title: string | undefined;
    const endScenario = () => {
      if (title !== undefined && !found.has(title)) found.set(title, { capability, requirement, requirementText: requirementText.join("\n").trim(), scenario: title, ...steps(lines) });
      title = undefined;
    };
    for (const line of content.split(/\r?\n/)) {
      const scenario = /^####\s+Scenario:\s*(.+?)\s*$/.exec(line)?.[1];
      if (scenario !== undefined) {
        endScenario();
        title = scenario;
        lines = [];
      } else if (/^#{1,3}\s/.test(line)) {
        endScenario();
        requirement = /^###\s+Requirement:\s*(.+?)\s*$/.exec(line)?.[1] ?? "";
        requirementText = lines = [];
      } else {
        lines.push(line);
      }
    }
    endScenario();
  }
  return [...found.values()];
}

/** A scenario's steps, cut before its first THEN. The markers of WHEN and THEN go; those of GIVEN and AND stay. */
function steps(lines: readonly string[]): { when: string; then: string } {
  const cut = lines.findIndex((line) => /^\s*[-*]\s+\*\*THEN\*\*/.test(line));
  const part = (from: readonly string[], keyword: string) => from.join("\n").trim().replace(new RegExp(`^[-*]\\s+\\*\\*${keyword}\\*\\*:?\\s*`), "");
  return { when: part(cut === -1 ? lines : lines.slice(0, cut), "WHEN"), then: part(cut === -1 ? [] : lines.slice(cut), "THEN") };
}

/**
 * Packs scenarios into batches by first fit: each requirement's go whole into the first batch with
 * room for them, and a requirement with more than `size` is cut into pieces of `size`.
 */
export function packBatches(scenarios: readonly QaPlanScenario[], size: number): QaPlanScenario[][] {
  const batches: QaPlanScenario[][] = [];
  for (const group of Map.groupBy(scenarios, (scenario) => JSON.stringify([scenario.capability, scenario.requirement])).values()) {
    for (let from = 0; from < group.length; from += size) {
      const piece = group.slice(from, from + size);
      const room = batches.find((batch) => batch.length + piece.length <= size);
      if (room === undefined) batches.push(piece);
      else room.push(...piece);
    }
  }
  return batches;
}

/** The named scenarios as a session gets them, each only on the viewports where it is open; one with no open check is left out. */
export function batchOf(progress: Pick<QaProgress, "plan" | "checks">, titles: readonly string[]): QaBatch {
  return titles.flatMap((title) => {
    const scenario = progress.plan.browser.find((planned) => planned.scenario === title);
    const checks = progress.checks.filter((check) => check.scenario === title);
    const open = checks.filter((check) => !check.settled);
    if (scenario === undefined || open.length === 0) return [];
    return [
      {
        ...scenario,
        viewports: open.map((check) => check.viewport),
        checkedOn: checks.filter((check) => check.settled && (check.status === "pass" || check.status === "fail")).map((check) => check.viewport),
        earlier: open.flatMap(({ viewport, attempt, status, skipReason, note }) => (attempt === null || status === null ? [] : [{ viewport, attempt, status, skipReason, note }])),
      },
    ];
  });
}
