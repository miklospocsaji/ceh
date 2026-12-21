import { access, glob, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { VitestFile } from "./vitest-report.ts";

async function collect(paths: AsyncIterable<string>): Promise<string[]> {
  const found: string[] = [];
  for await (const path of paths) found.push(path);
  return found.sort();
}

/** The `#### Scenario:` titles of every delta spec of a change; throws if the change does not exist. */
export async function scenarioTitles(changeDir: string): Promise<string[]> {
  await access(changeDir);
  const titles: string[] = [];
  const specs = await collect(glob("specs/*/spec.md", { cwd: changeDir }));
  for (const spec of specs) {
    for (const line of (await readFile(join(changeDir, spec), "utf8")).split("\n")) {
      const match = /^####\s+Scenario:\s*(.+?)\s*$/.exec(line);
      if (match?.[1]) titles.push(match[1]);
    }
  }
  return titles;
}

export type TestNamesOptions = {
  /** A parsed Vitest report; when given, test names come from it instead of a text scan. */
  report?: readonly VitestFile[] | undefined;
  /** Where the text scan looks, relative to the worktree: the target's coverage test directories. Needed when there is no report. */
  testsDirs?: readonly string[] | undefined;
};

/** The test files under each `<dir>` (`test/` folders, `*.test.ts` and `*.test.tsx`) and in `<dir>/e2e`, with their text. */
async function testFiles(worktree: string, testsDirs: readonly string[] | undefined): Promise<{ file: string; source: string }[]> {
  if (testsDirs === undefined || testsDirs.length === 0) throw new Error("coverage needs a Vitest report or a tests directory");
  const patterns = testsDirs.flatMap((testsDir) => {
    const dir = testsDir.replace(/\/$/, "");
    return [`${dir}/**/test/**/*.test.ts`, `${dir}/**/test/**/*.test.tsx`, `${dir}/e2e/**/*.ts`];
  });
  const files = await collect(glob(patterns, { cwd: worktree, exclude: (name) => name === "node_modules" || name.endsWith("/node_modules") }));
  return Promise.all(files.map(async (file) => ({ file, source: await readFile(join(worktree, file), "utf8") })));
}

/** A quoted `Scenario: <title>` in any quote style, as a test name in source code. */
const QUOTED_SCENARIO = /(["'`])(Scenario: .+?)\1/g;

/**
 * The full names of the worktree's tests: from the Vitest report when there is one, otherwise
 * every quoted `Scenario: <title>` in the test files under each `<dir>`.
 */
export async function testNames(worktree: string, options: TestNamesOptions = {}): Promise<string[]> {
  if (options.report) return options.report.flatMap((file) => file.tests.map((test) => test.name));
  const names = new Set<string>();
  for (const { source } of await testFiles(worktree, options.testsDirs)) {
    for (const match of source.matchAll(QUOTED_SCENARIO)) {
      if (match[2]) names.add(match[2]);
    }
  }
  return [...names];
}

/** The same, up to the quote that really closes it: an escaped one is part of the title. */
const QUOTED_SCENARIO_ESCAPED = /(["'`])Scenario: ((?:\\.|(?!\1)[^\\\r\n])+)\1/g;

const ESCAPE = /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/g;
const CONTROL: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };

/** A string literal's text, as the program has it. */
function unescaped(literal: string): string {
  return literal.replace(ESCAPE, (_match, braces?: string, four?: string, two?: string, char: string = "") => {
    const code = braces ?? four ?? two;
    return code === undefined ? (CONTROL[char] ?? char) : String.fromCodePoint(Number.parseInt(code, 16));
  });
}

/**
 * The scenarios the worktree's tests name, by exact title, each with the test files that name it
 * (add-qa-skip-check, decision 1). The same scan as `testNames`, but a title is whole and its
 * escapes are undone, so one that starts another is not taken for it.
 */
export async function scenarioTests(worktree: string, testsDirs: readonly string[]): Promise<Map<string, string[]>> {
  const tests = new Map<string, string[]>();
  for (const { file, source } of await testFiles(worktree, testsDirs)) {
    const titles = new Set([...source.matchAll(QUOTED_SCENARIO_ESCAPED)].map((match) => unescaped(match[2] ?? "").trim()));
    for (const title of titles) tests.set(title, [...(tests.get(title) ?? []), file]);
  }
  return tests;
}

/** The titles no test name contains as `Scenario: <title>`. */
export function missingScenarios(titles: readonly string[], names: readonly string[]): string[] {
  return titles.filter((title) => !names.some((name) => name.includes(`Scenario: ${title}`)));
}

export type CoverageOptions = TestNamesOptions & {
  worktree: string;
  changeId: string;
  /** The titles to check; every title of the change's delta specs unless given. */
  scenarios?: readonly string[] | undefined;
};

/** The scenario-coverage check: passes when every title is named by a test. */
export async function checkCoverage(options: CoverageOptions): Promise<{ passed: boolean; missing: string[] }> {
  const titles = options.scenarios ?? (await scenarioTitles(join(options.worktree, "openspec", "changes", options.changeId)));
  const missing = missingScenarios(titles, await testNames(options.worktree, options));
  return { passed: missing.length === 0, missing };
}
