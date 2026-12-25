import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { checkCoverage, missingScenarios, scenarioTests, scenarioTitles, testNames } from "../src/coverage.ts";
import type { VitestFile } from "../src/vitest-report.ts";
import { fixtures } from "./helpers/worktree.ts";

const worktree = join(fixtures, "coverage");
const changeId = "add-vocab-import";

// What Vitest would report for fixtures/coverage: the comment in import.test.ts is no test.
const report: VitestFile[] = [
  { file: "app/domain/test/import.test.ts", tests: [{ name: "import Scenario: Import reads every book", title: "Scenario: Import reads every book", status: "passed" }] },
  { file: "app/domain/test/practice.test.ts", tests: [{ name: "Scenario: New words are due at once", title: "Scenario: New words are due at once", status: "passed" }] },
];

describe("coverage", () => {
  it("Scenario: Scenario without a test fails coverage", async () => {
    const result = await checkCoverage({ worktree, changeId, testsDirs: ["app"] });
    expect(result.passed).toBe(false);
    expect(result.missing).toContain("Re-import adds only new lookups");
  });

  it("Scenario: Coverage checks only the given scenarios", async () => {
    const scenarios = ["Import reads every book", "New words are due at once"];
    expect(await checkCoverage({ worktree, changeId, scenarios, testsDirs: ["app"] })).toEqual({ passed: true, missing: [] });
    expect(await checkCoverage({ worktree, changeId, scenarios, report })).toEqual({ passed: true, missing: [] });
  });

  it("Scenario: Coverage finds tests in every test directory", async () => {
    // "Import reads every book" is named under app/domain/test/, "Re-import adds only new lookups" under infra/test/.
    const scenarios = ["Import reads every book", "Re-import adds only new lookups"];
    expect(await checkCoverage({ worktree, changeId, scenarios, testsDirs: ["app", "infra"] })).toEqual({ passed: true, missing: [] });
    // Control: with app alone, the infra test is not found.
    expect(await checkCoverage({ worktree, changeId, scenarios, testsDirs: ["app"] })).toEqual({ passed: false, missing: ["Re-import adds only new lookups"] });
  });

  it("scans *.test.tsx files too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "coverage-tsx-"));
    try {
      await mkdir(join(dir, "app/web/test"), { recursive: true });
      await writeFile(join(dir, "app/web/test/upload.test.tsx"), 'it("Scenario: Upload shows the books", () => {});\n');
      expect(await testNames(dir, { testsDirs: ["app"] })).toEqual(["Scenario: Upload shows the books"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("pnpm gates coverage takes --tests more than once", async () => {
    const cli = resolve(import.meta.dirname, "../src/cli.ts");
    const coverage = (...dirs: string[]) =>
      promisify(execFile)("node", [cli, "coverage", "--change", changeId, "--worktree", worktree, ...dirs.flatMap((dir) => ["--tests", dir])], { encoding: "utf8" }).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: unknown) => {
          const failed = error as { code: number; stdout: string };
          return { code: failed.code, stdout: failed.stdout };
        },
      );
    const both = await coverage("app", "infra");
    // Only "Re-import adds only new lookups" is found nowhere but infra/.
    expect((JSON.parse(both.stdout) as { checks: { missing: string[] }[] }).checks[0]?.missing).toEqual([]);
    expect(both.code).toBe(0);
    const appOnly = await coverage("app");
    expect(appOnly.code).toBe(1);
    expect((JSON.parse(appOnly.stdout) as { checks: { missing: string[] }[] }).checks[0]?.missing).toEqual(["Re-import adds only new lookups"]);
  });

  it("reads every scenario title of every delta spec of the change", async () => {
    expect((await scenarioTitles(join(worktree, "openspec/changes", changeId))).sort()).toEqual([
      "Import keeps the lookup's sentence",
      "Import reads every book",
      "New words are due at once",
      "Re-import adds only new lookups",
    ]);
  });

  it("covers titles inside describe blocks", async () => {
    const names = await testNames(worktree, { report });
    expect(names).toContain("import Scenario: Import reads every book");
    expect(missingScenarios(["Import reads every book"], names)).toEqual([]);
  });

  it("does not cover a title that only appears in a comment, when a report exists", async () => {
    const result = await checkCoverage({ worktree, changeId, report });
    expect(result.missing.sort()).toEqual(["Import keeps the lookup's sentence", "Re-import adds only new lookups"]);
  });

  it("scans app/ for quoted scenario names in any quote style when there is no report", async () => {
    expect((await testNames(worktree, { testsDirs: ["app/"] })).sort()).toEqual([
      "Scenario: Import keeps the lookup's sentence",
      "Scenario: Import reads every book",
      "Scenario: New words are due at once",
    ]);
  });

  it("scans the given directory instead of app/", async () => {
    expect(await testNames(worktree, { testsDirs: ["tools"] })).toEqual(["Scenario: Import keeps the lookup's sentence"]);
    const scenarios = ["Import keeps the lookup's sentence"];
    expect(await checkCoverage({ worktree, changeId, scenarios, testsDirs: ["tools"] })).toEqual({ passed: true, missing: [] });
  });

  it("covers a title only when a test name contains it verbatim after Scenario:", () => {
    const names = ["import Scenario: Import reads every book", "import reads every book"];
    expect(missingScenarios(["Import reads every book", "import reads every book"], names)).toEqual(["import reads every book"]);
  });
});

describe("the tests that name a scenario", () => {
  async function inWorktree(files: Record<string, string>, check: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "scenario-tests-"));
    try {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(join(dir, path, ".."), { recursive: true });
        await writeFile(join(dir, path), content);
      }
      await check(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("Scenario: Test names match exact titles", async () => {
    await inWorktree(
      {
        "app/web/test/word.test.tsx": "it('Scenario: Word\\'s lookups are listed', () => {});\n",
        "app/api/test/word.test.ts": 'it("Scenario: Word\'s lookups", () => {});\n',
      },
      async (dir) => {
        const tests = await scenarioTests(dir, ["app"]);
        expect(Object.fromEntries(tests)).toEqual({
          "Word's lookups": ["app/api/test/word.test.ts"],
          "Word's lookups are listed": ["app/web/test/word.test.tsx"],
        });
      },
    );
  });

  it("names every file of a title once, in every test directory", async () => {
    await inWorktree(
      {
        "app/web/test/a.test.tsx": 'it("Scenario: Table loads", () => {});\nit("Scenario: Table loads", () => {});\n',
        "app/api/test/a.test.ts": "it(`Scenario: Table loads`, () => {});\n",
        "infra/test/a.test.ts": 'it("Scenario: Table loads", () => {});\n',
        "app/web/src/a.ts": 'const name = "Scenario: Table loads";\n',
      },
      async (dir) => {
        expect((await scenarioTests(dir, ["app/", "infra"])).get("Table loads")).toEqual(["app/api/test/a.test.ts", "app/web/test/a.test.tsx", "infra/test/a.test.ts"]);
      },
    );
  });

  it("undoes every kind of escape", async () => {
    await inWorktree({ "app/test/a.test.ts": 'it("Scenario: A \\"b\\" \\u00e9 \\u{1F600} \\x41 c\\\\d", () => {});\n' }, async (dir) => {
      expect([...(await scenarioTests(dir, ["app"])).keys()]).toEqual(['A "b" \u00e9 \u{1F600} A c\\d']);
    });
  });

  it("needs a tests directory", async () => {
    await expect(scenarioTests(worktree, [])).rejects.toThrow("tests directory");
  });
});
