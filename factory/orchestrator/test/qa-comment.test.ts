// The QA report's comment within GitHub's limit (add-qa-skip-check task 4.4; design.md, decision 15).
import type { QaProgress, QaRunCheck } from "@ceh/factory-artifacts";
import { describe, expect, it } from "vitest";
import { planQa } from "../src/qa-plan.ts";
import { COMMENT_LIMIT, qaMarker, reportBody, type QaCommentInput } from "../src/qa-comment.ts";

const TITLES = ["One", "Two", "Three", "Four"];

/** A run of four scenarios on two viewports, all passed but for the checks changed by `<scenario> <viewport>`. */
function run(over: Record<string, Partial<QaRunCheck>> = {}, titles = TITLES): QaProgress {
  const content = `### Requirement: R\ntext\n${titles.map((title) => `#### Scenario: ${title}\n- **WHEN** w\n- **THEN** t\n`).join("")}`;
  const { progress } = planQa({ specs: [{ capability: "words", content }], tests: new Map(), isBrowserTest: () => true, viewports: ["desktop", "mobile"], batchSize: 10 });
  const checks = progress.checks.map((check) => ({ ...check, settled: true, status: "pass" as const, note: "Seen", attempt: 1, ...over[`${check.scenario} ${check.viewport}`] }));
  return { ...progress, checks, sessions: [{ attempt: 1, failure: null }] };
}

function body(progress: QaProgress, over: Partial<QaCommentInput> = {}): string {
  const images = new Map(progress.checks.flatMap((check) => check.screenshots.map((name) => [`${String(check.attempt)}/${check.viewport}/${name}`, `https://e.invalid/${name}`] as const)));
  return reportBody({
    changeId: "add-thing",
    verdict: "issues",
    web: "https://test.invalid",
    commit: "a".repeat(40),
    viewports: ["desktop", "mobile"],
    progress,
    sessions: [{ attempt: 1, failure: null, turns: 40, costUsd: 0.5 }],
    images,
    marker: qaMarker("7"),
    ...over,
  });
}

/** The body outside its fences; throws when one is left open. */
function outside(text: string): string {
  let ticks: string | undefined;
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    if (ticks === undefined && /^`{3,}$/.test(line)) ticks = line;
    else if (ticks !== undefined && line === ticks) ticks = undefined;
    else if (ticks === undefined) kept.push(line);
  }
  if (ticks !== undefined) throw new Error("a fence is open");
  return kept.join("\n");
}
const long = (text: string, length: number) => text.repeat(Math.ceil(length / text.length)).slice(0, length);
const shots = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}-${"x".repeat(80)}.png`);

describe("the QA report's comment", () => {
  it("cuts the notes on passes first, and keeps all else", () => {
    const text = body(run({ "One desktop": { note: long("pass ", 70_000), screenshots: ["pass.png"] }, "Two mobile": { status: "fail", note: long("fail ", 30_000), screenshots: ["fail.png"] } }));
    expect(text.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(text).toContain(long("fail ", 30_000).trim());
    expect(text).toContain("(https://e.invalid/pass.png)");
    expect(text).toContain("cut to fit one comment: the notes on passes.");
    expect(outside(text)).not.toContain("pass pass");
  });

  it("then cuts the images of passes, before the notes and images of the others", () => {
    const text = body(run({ "One desktop": { screenshots: shots("p", 100) }, "Two mobile": { status: "fail", note: long("fail ", 55_000), screenshots: ["fail.png"] } }));
    expect(text.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(text).toContain(long("fail ", 55_000).trim());
    expect(text).toContain("(https://e.invalid/fail.png)");
    expect(text.match(/invalid\/p-/g)?.length ?? 0).toBeLessThan(100);
    expect(text).toContain("the images of passes");
  });

  it("keeps the marker, the limit and the fences whatever the session wrote", () => {
    const evil = long("`````\n<!-- x\n```\n", 80_000);
    const over: Record<string, Partial<QaRunCheck>> = {};
    for (const title of TITLES) {
      over[`${title} desktop`] = { status: "fail", note: evil };
      over[`${title} mobile`] = { note: evil, screenshots: shots("p", 900) };
    }
    const progress = run(over);
    progress.findings.push(...TITLES.map((title) => ({ severity: "major" as const, location: evil, summary: evil, scenario: title })));
    const text = body(progress);
    expect(text.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(text.endsWith(qaMarker("7"))).toBe(true);
    const plain = outside(text);
    expect(plain).not.toContain("<!-- x");
    for (const title of TITLES) expect(plain).toContain(`| ${title} | ❌ **fail** | ✅ pass |`);
    expect(plain).toContain("the findings");
  });

  it("fits a table that alone is too long", () => {
    const text = body(run({}, Array.from({ length: 900 }, (_, index) => `${String(index)} ${"long title ".repeat(12)}`)));
    expect(text.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(text).toContain("the table");
    expect(text.endsWith(qaMarker("7"))).toBe(true);
  });

  it("cuts no character in half", () => {
    const text = body(run({ "One desktop": { note: "😀".repeat(40_000) }, "One mobile": { note: `x${"😀".repeat(40_000)}` } }));
    expect(text.isWellFormed()).toBe(true);
  });

  it("escapes a title's pipes in the table", () => {
    expect(body(run({}, ["A | B \\| C"]))).toMatch(/^\| A \\\| B \\\\\\\| C \| ✅ pass \| ✅ pass \|$/m);
  });

  it("shows an image that a skipped and a passed check share once, with the pass", () => {
    const text = body(run({ "One desktop": { status: "skipped", skipReason: "cannot-arrange", note: "No way", screenshots: ["same.png"] }, "Two desktop": { screenshots: ["same.png"] } }));
    expect(text.match(/!\[/g)).toHaveLength(1);
    expect(text).toContain("**desktop**, Two (pass):\n\n![desktop screenshot](https://e.invalid/same.png)");
  });

  it("names the open checks and each failed session", () => {
    const progress = run({ "One mobile": { settled: false, status: "skipped", skipReason: "cannot-arrange", note: "No way" }, "Two mobile": { settled: false, status: null, note: "" } });
    const text = body(progress, { sessions: [{ attempt: 6, failure: null, turns: 40, costUsd: 0.5 }, { attempt: 7, failure: "login-failed", turns: undefined, costUsd: null }, { attempt: 8, failure: "max-turns", turns: 100, costUsd: 1.25 }] });
    expect(text).toContain("| One | ✅ pass | ❔ open |");
    expect(text).toContain("2 of 8 checks are still open");
    expect(text).toContain("- One on mobile (open, skipped as cannot-arrange): No way\n- Two on mobile (open, not reported)\n");
    for (const row of ["| 1 | 6 | done | 40 | $0.50 |", "| – | 7 | failed sign-in, no session | – | – |", "| 2 | 8 | failed: `max-turns` | 100 | $1.25 |"]) expect(text).toContain(row);
  });
});
