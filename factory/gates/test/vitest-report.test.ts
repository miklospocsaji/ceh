import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readVitestReport, type VitestFile } from "../src/vitest-report.ts";
import { makeWorktree, removeWorktree } from "./helpers/worktree.ts";

let worktree: string;
let reportDir: string;
let raw: unknown;
let timeoutsWorktree: string;
let timeouts: unknown;

/** A real report from the pinned Vitest over a fixture worktree's `app/`. */
async function reportOf(dir: string, name: string): Promise<unknown> {
  const outputFile = join(reportDir, name);
  const env = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", CI: "1" };
  // Vitest exits 1 because the fixture's tests fail; the report is still written.
  await promisify(execFile)("pnpm", ["exec", "vitest", "run", "--reporter=json", `--outputFile=${outputFile}`, "app/"], { cwd: dir, env })
    .catch(() => undefined);
  return JSON.parse(await readFile(outputFile, "utf8"));
}

// One report over fixtures/report and one over fixtures/report-timeouts (each with the workspace's
// add.test.ts), read by every test below.
beforeAll(async () => {
  worktree = await makeWorktree("report");
  timeoutsWorktree = await makeWorktree("report-timeouts");
  reportDir = await mkdtemp(join(tmpdir(), "gates-report-"));
  raw = await reportOf(worktree, "report.json");
  timeouts = await reportOf(timeoutsWorktree, "timeouts.json");
}, 60_000);

afterAll(async () => {
  await removeWorktree(worktree);
  await removeWorktree(timeoutsWorktree);
  await rm(reportDir, { recursive: true, force: true });
});

function file(name: string): VitestFile {
  const files = readVitestReport(raw, worktree);
  const found = files.find((entry) => entry.file === `app/demo/test/${name}`);
  if (!found) throw new Error(`no ${name} in the report: ${files.map((entry) => entry.file).join(", ")}`);
  return found;
}

describe("readVitestReport", () => {
  it("pins the report fields the red check reads", () => {
    const report = raw as { testResults?: unknown };
    expect(Array.isArray(report.testResults)).toBe(true);
    const results = report.testResults as Record<string, unknown>[];
    expect(results).toHaveLength(6);
    for (const result of results) {
      expect(typeof result["name"]).toBe("string");
      expect(["passed", "failed"]).toContain(result["status"]);
      expect(typeof result["message"]).toBe("string");
      expect(Array.isArray(result["assertionResults"])).toBe(true);
      for (const test of result["assertionResults"] as Record<string, unknown>[]) {
        expect(typeof test["fullName"]).toBe("string");
        expect(typeof test["title"]).toBe("string");
        expect(typeof test["status"]).toBe("string");
        expect(Array.isArray(test["failureMessages"])).toBe(true);
      }
    }
  });

  it("refuses a report without the pinned fields", () => {
    expect(() => readVitestReport({}, worktree)).toThrow();
    expect(() => readVitestReport({ testResults: [{ name: "a.test.ts" }] }, worktree)).toThrow();
  });

  it("names each file relative to the worktree", () => {
    expect(readVitestReport(raw, worktree).map((entry) => entry.file).sort()).toEqual([
      "app/demo/test/add.test.ts",
      "app/demo/test/assertion.test.ts",
      "app/demo/test/missing-import.test.ts",
      "app/demo/test/passing.test.ts",
      "app/demo/test/syntax-error.test.ts",
      "app/demo/test/thrown.test.ts",
    ]);
  });

  it("reads a passing test by its full name, describe titles included, and its own title", () => {
    expect(file("passing.test.ts")).toEqual({
      file: "app/demo/test/passing.test.ts",
      tests: [{ name: "report Scenario: Passes", title: "Scenario: Passes", status: "passed" }],
    });
  });

  it("reads an assertion failure as a failed test", () => {
    const entry = file("assertion.test.ts");
    expect(entry.loadError).toBeUndefined();
    expect(entry.tests.map((test) => [test.name, test.status])).toEqual([["fails an assertion", "failed"]]);
    expect(entry.tests[0]?.failure).toContain("expected 2 to be 3");
  });

  it("reads an error thrown inside a test as a failed test, not a load error", () => {
    const entry = file("thrown.test.ts");
    expect(entry.loadError).toBeUndefined();
    expect(entry.tests.map((test) => [test.name, test.status])).toEqual([["throws inside the test", "failed"]]);
    expect(entry.tests[0]?.failure).toContain("not implemented");
  });

  it("reads a missing import as a load error naming the module", () => {
    const entry = file("missing-import.test.ts");
    expect(entry.tests).toEqual([]);
    expect(entry.loadError).toContain("../src/nowhere.ts");
  });

  it("reads a syntax error as a load error", () => {
    const entry = file("syntax-error.test.ts");
    expect(entry.tests).toEqual([]);
    expect(entry.loadError).toContain("syntax-error.test.ts");
    expect(entry.loadError).not.toContain("\u001b[");
  });

  it("marks a test whose every failure is a timeout of the test or its hooks, and no other", () => {
    const tests = readVitestReport(timeouts, timeoutsWorktree).find((entry) => entry.file.endsWith("timeouts.test.ts"))?.tests ?? [];
    expect(tests.map((test) => [test.name, test.status, test.timedOut ?? false])).toEqual([
      ["a test that times out", "failed", true],
      ["beforeEach a beforeEach that times out", "failed", true],
      ["aroundEach an aroundEach that times out", "failed", true],
      ["afterEach an afterEach that times out after a failed assertion", "failed", false],
      ["an app's own timeout error", "failed", false],
      ["an app's error in the words of a test's timeout", "failed", false],
      ["a synchronous wait before a thrown error", "failed", false],
    ]);
    // The failed assertion and the hook's timeout are both in the report.
    expect(tests[3]?.failure).toContain("expected 2 to be 3");
    expect(tests[3]?.failure).toContain("Hook timed out in 100ms.");
    expect(tests[6]?.failure).toContain("not implemented");
  });

  it("reads a timeout that names what the test waited for", () => {
    const message = "Error: Test timed out in 5000ms while waiting for expect.poll().\nIf this is a long-running test, pass a timeout value as the last argument.\n    at a.test.ts:1:1";
    const report = { testResults: [{ name: "/w/a.test.ts", status: "failed", assertionResults: [{ fullName: "a", title: "a", status: "failed", failureMessages: [message] }] }] };
    expect(readVitestReport(report, "/w")[0]?.tests[0]?.timedOut).toBe(true);
    // A failed test with no message says nothing about a timeout.
    const silent = { testResults: [{ name: "/w/a.test.ts", status: "failed", assertionResults: [{ fullName: "a", title: "a", status: "failed", failureMessages: [] }] }] };
    expect(readVitestReport(silent, "/w")[0]?.tests[0]?.timedOut).toBeUndefined();
  });
});
