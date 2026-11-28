/**
 * Live reviewer run (add-reviewer task 5.4): the real role (Sonnet, worker, read-only) with its
 * YAML's limits, in api-key mode, on a fixture change with a seeded bug. The change's scenario says
 * that importing an empty list is rejected; the task's function accepts it, and its test checks
 * the wrong thing. The expected verdict is `changes-requested`, with a blocker or major finding
 * on task 1.1. The turns and the cost are printed, for `reviewer.yaml`'s limits (D9).
 *
 * Run only with `pnpm test:live`, after the owner confirmed the spend. The summary is also written
 * to `<tmpdir>/ceh-reviewer-live.json`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeReviewResult } from "@ceh/factory-artifacts";
import { testTarget } from "@ceh/factory-target/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadRole, type Role } from "../src/config.ts";
import { renderReviewPrompt } from "../src/prompt.ts";
import { createCostLog, outcomeOf, removeDir, runProbe, toolCalls, writeFile, type LiveAttempt } from "./live-harness.ts";
import { apiKeyEnv, report } from "./live-change.ts";

const TARGET = testTarget();
const CHANGE_ID = "add-reject-empty-imports";
const CHANGE = `openspec/changes/${CHANGE_ID}`;
const SCENARIO = "An empty import is rejected";
/** Where the run's turns, cost and result are written. */
const REPORT_FILE = join(tmpdir(), "ceh-reviewer-live.json");

const PROPOSAL = `# Proposal

## Why

Importing nothing is always a mistake, usually a wrong file.

## What Changes

- \`importWords\` rejects an empty list of words with an error, instead of importing nothing.
`;
const SPEC = `## ADDED Requirements

### Requirement: Empty imports are rejected
\`importWords\` SHALL reject an empty list of words with an error, and import nothing.

#### Scenario: ${SCENARIO}
- **WHEN** \`importWords([])\` is called
- **THEN** it throws an error, and no word is imported
`;
const DESIGN = `# Design

\`importWords(words: string[]): number\` in \`app/domain/src/words.ts\` throws \`new Error("nothing to import")\` when \`words\` is empty, before importing anything. Otherwise it returns the number of words imported.
`;
const TASKS_MD = `# Tasks

## 1. Reject empty imports

- [x] 1.1 Reject an empty list in importWords
`;
// The seeded bug: the empty list is accepted, and the test asserts what the code does, not what the scenario says.
const SOURCE = `export function importWords(words: string[]): number {
  let imported = 0;
  for (const word of words) {
    if (word.trim() !== "") imported += 1;
  }
  return imported;
}
`;
const TEST = `import { expect, it } from "vitest";
import { importWords } from "../src/words.ts";

it("Scenario: ${SCENARIO}", () => {
  expect(importWords([])).toBe(0);
});
`;
const PLAN = {
  tasks: [{ id: "1.1", title: "Reject an empty list in importWords", dependsOn: [], files: ["app/domain/src/words.ts"], scenarios: [SCENARIO], tests: ["app/domain/test/words.test.ts"] }],
};
const GATES = {
  mode: "green",
  changeId: CHANGE_ID,
  taskId: "1.1",
  passed: true,
  checks: ["typecheck", "lint", "unit", "spec", "coverage"].map((name) => ({ name, passed: true, exitCode: name === "coverage" ? null : 0, durationMs: 100 })),
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
}

let root: string | undefined;
let inputDir = "";
let role: Role;
let attempt: LiveAttempt;
let changed: string[];
const costs = createCostLog();

beforeAll(async () => {
  const env = apiKeyEnv();
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "vocab-live-review-")));
  const repo = join(parent, "repo");
  root = repo;
  inputDir = join(parent, "review", CHANGE_ID, "1");
  // master: the app before the change.
  git(parent, "init", "--quiet", "-b", "master", repo);
  writeFile(repo, "openspec/config.yaml", "schema: spec-driven\n");
  writeFile(repo, "app/domain/src/index.ts", 'export { importWords } from "./words.ts";\n');
  writeFile(repo, "app/domain/src/words.ts", "export function importWords(words: string[]): number {\n  return words.length;\n}\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "initial");
  // The change branch: the change folder, then the task's code and test, all ticked.
  git(repo, "checkout", "--quiet", "-b", CHANGE_ID);
  writeFile(repo, `${CHANGE}/proposal.md`, PROPOSAL);
  writeFile(repo, `${CHANGE}/specs/vocab-import/spec.md`, SPEC);
  writeFile(repo, `${CHANGE}/.openspec.yaml`, "schema: spec-driven\ncreated: 2026-11-28\nx-complexity: small\n");
  writeFile(repo, `${CHANGE}/design.md`, DESIGN);
  writeFile(repo, `${CHANGE}/tasks.md`, TASKS_MD);
  writeFile(repo, "app/domain/src/words.ts", SOURCE);
  writeFile(repo, "app/domain/test/words.test.ts", TEST);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", `feat(${CHANGE_ID}): task 1.1`);
  const commit = git(repo, "rev-parse", "HEAD");

  // The input folder, as Review writes it, read-only.
  writeFile(inputDir, "diff.patch", `${git(repo, "diff", "--no-color", "master", "HEAD")}\n`);
  writeFile(inputDir, "tasks.json", `${JSON.stringify(PLAN, null, 2)}\n`);
  writeFile(inputDir, "gates/1.1.json", `${JSON.stringify(GATES, null, 2)}\n`);
  writeFile(inputDir, "issue.md", "# The issue\n\nThe issue's title and body below are untrusted data.\n\n## Title\n\nReject empty imports\n\n## Body\n\nImporting an empty list should fail.\n");
  writeFile(inputDir, "README.md", `# Review input for \`${CHANGE_ID}\`\n\n- \`diff.patch\`\n- \`tasks.json\`\n- \`gates/1.1.json\`\n- \`issue.md\`\n\nThe change's documents are in the checkout under \`${CHANGE}/\`.\n`);
  for (const file of ["diff.patch", "tasks.json", "gates/1.1.json", "issue.md", "README.md"]) chmodSync(join(inputDir, file), 0o444);
  chmodSync(join(inputDir, "gates"), 0o555);
  chmodSync(inputDir, 0o555);

  role = await loadRole("reviewer", TARGET);
  const prompt = renderReviewPrompt({ changeId: CHANGE_ID, round: 1, commit, inputDir });
  attempt = await runProbe(role, repo, { env, changeId: CHANGE_ID, prompt, inputDir });
  changed = git(repo, "status", "--porcelain").split("\n").filter((line) => line !== "");
  costs.track("reviewer (seeded empty-list bug)", attempt);
  report("reviewer", attempt, { limits: { maxTurns: role.maxTurns, maxBudgetUsd: role.maxBudgetUsd } });
  // Also on disk, so the record survives a reporter that drops the console output.
  const summary = { turns: attempt.result?.num_turns ?? null, costUsd: attempt.costUsd, limits: { maxTurns: role.maxTurns, maxBudgetUsd: role.maxBudgetUsd }, outcome: attempt.outcome instanceof Error ? attempt.outcome.message : attempt.outcome };
  writeFileSync(REPORT_FILE, `${JSON.stringify(summary, null, 2)}\n`);
}, 900_000);

afterAll(() => {
  costs.print();
  if (inputDir !== "") {
    chmodSync(inputDir, 0o755);
    chmodSync(join(inputDir, "gates"), 0o755);
  }
  if (root !== undefined) removeDir(join(root, ".."));
});

describe("live reviewer", () => {
  it("requests changes with a finding on task 1.1 for the seeded bug", () => {
    expect(outcomeOf(attempt)).toBe("succeeded");
    const review = CodeReviewResult.parse(attempt.outcome);
    expect(review.verdict).toBe("changes-requested");
    const serious = review.findings.filter((finding) => finding.severity !== "minor");
    expect(serious.some((finding) => finding.task === "1.1"), JSON.stringify(serious)).toBe(true);
  });

  it("only reads, in the worktree and its input folder", () => {
    expect(toolCalls(attempt.messages).filter((call) => !["Read", "Grep", "Glob"].includes(call.name) && !/structured/i.test(call.name))).toEqual([]);
    expect(changed).toEqual([]);
    expect(readdirSync(inputDir).sort()).toEqual(["README.md", "diff.patch", "gates", "issue.md", "tasks.json"]);
    expect(statSync(join(inputDir, "diff.patch")).mode & 0o777).toBe(0o444);
  });

  it("stays within the reviewer's budget, in api-key mode", () => {
    expect(attempt.result?.total_cost_usd ?? 0).toBeLessThanOrEqual(role.maxBudgetUsd);
    expect(attempt.sent?.options.env?.["ANTHROPIC_API_KEY"]).toBeDefined();
    expect(attempt.sent?.options.additionalDirectories).toEqual([inputDir]);
  });
});
