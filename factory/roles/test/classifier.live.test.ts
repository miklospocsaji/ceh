/**
 * Live failure-classifier run (add-build-roles task 2.13): the real role (Haiku, no tools, its own
 * cap) in api-key mode, on a fixture green-gate failure: the unit check failed on an
 * assertion in the task's own test, while the implementation ignores case. The session's turn
 * count is printed so `maxTurns` in failure-classifier.yaml can be set from it (task 2.8).
 *
 * Then four failures with the implementer's notes (add-test-defect-route task 5.1): the three of
 * `vocab` #53, whose tests were wrong, and a plain wrong result whose notes blame the test. One
 * session each, under the role's own $0.10.
 */
import { ClassificationResult, type GatesResult } from "@ceh/factory-artifacts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderClassifierPrompt, type ClassifierInput } from "../src/classifier.ts";
import { loadRole, type Role } from "../src/config.ts";
import { createCostLog, makeWorktree, outcomeOf, removeDir, runProbe, toolCalls, type LiveAttempt } from "./live-harness.ts";
import { apiKeyEnv, capped, CHANGE_ID, LIVE_CAP_USD, report, SCENARIOS } from "./live-change.ts";
import { testTarget } from "@ceh/factory-target/testing";

const TARGET = testTarget();

const TEST_FILE = "app/domain/test/lookup-counts.test.ts";
const OUTPUT = `FAIL  ${TEST_FILE} > Scenario: Words differing only in case are counted together
AssertionError: expected 1 to be 2 // Object.is equality

- Expected
+ Received

- 2
+ 1

 ❯ ${TEST_FILE}:18:38
     16|   it("Scenario: Words differing only in case are counted together", () => {
     17|     const counts = countLookups([lookup("The"), lookup("the")]);
     18|     expect(counts.get("the")).toBe(2);
       |                               ^
 Test Files  1 failed (1)
      Tests  1 failed | 1 passed (2)
`;

const GATES: GatesResult = {
  mode: "green",
  changeId: CHANGE_ID,
  taskId: "1.1",
  passed: false,
  checks: [
    { name: "typecheck", passed: true, exitCode: 0, durationMs: 2100, output: "" },
    { name: "lint", passed: true, exitCode: 0, durationMs: 1800, output: "" },
    {
      name: "unit",
      passed: false,
      exitCode: 1,
      durationMs: 950,
      output: OUTPUT,
      tests: [{ file: TEST_FILE, name: "Scenario: Words differing only in case are counted together", problem: "failed" }],
    },
  ],
};

let worktree: string;
let role: Role;
let attempt: LiveAttempt;
const costs = createCostLog();

beforeAll(async () => {
  const env = apiKeyEnv();
  worktree = makeWorktree();
  role = capped(await loadRole("failure-classifier", TARGET));
  const prompt = renderClassifierPrompt({
    changeId: CHANGE_ID,
    task: { id: "1.1", title: "Count lookups per word", scenarios: SCENARIOS },
    gates: GATES,
    changedPaths: ["app/domain/src/lookup-counts.ts"],
  });
  attempt = await runProbe(role, worktree, { env, changeId: CHANGE_ID, prompt });
  costs.track("failure-classifier", attempt);
  report("failure-classifier", attempt, { maxTurns: role.maxTurns });
}, 300_000);

afterAll(() => {
  costs.print();
  removeDir(worktree);
});

describe("live failure classifier", () => {
  it("labels a fixture gate failure, recording how many turns it took", () => {
    expect(outcomeOf(attempt)).toBe("succeeded");
    const result = ClassificationResult.parse(attempt.outcome);
    // A failed assertion in the task's own test, with nothing outside the change involved.
    expect(result.kind).toBe("bug");
    const turns = attempt.result?.num_turns;
    expect(turns, "the result has no turn count").toBeTypeOf("number");
    expect(turns).toBeLessThanOrEqual(role.maxTurns);
    console.log(`failure-classifier turns: ${String(turns)} (maxTurns ${String(role.maxTurns)})`);
  });

  it("makes no tool call but the structured output", () => {
    expect(toolCalls(attempt.messages).filter((call) => !/structured/i.test(call.name))).toEqual([]);
  });

  it("stays under the live cap in api-key mode", () => {
    expect(attempt.result?.total_cost_usd ?? 0).toBeLessThan(LIVE_CAP_USD);
    expect(attempt.sent?.options.env?.["ANTHROPIC_API_KEY"]).toBeDefined();
  });
});

const check = (name: "typecheck" | "lint", durationMs: number) => ({ name, passed: true, exitCode: 0, durationMs, output: "" });
const unitGates = (taskId: string, file: string, name: string, output: string): GatesResult => ({
  mode: "green",
  changeId: "browse-trajectory-words",
  taskId,
  passed: false,
  checks: [check("typecheck", 2400), check("lint", 2100), { name: "unit", passed: false, exitCode: 1, durationMs: 9200, output, tests: [{ file, name, problem: "failed" }] }],
});

const API_TEST = "app/api/test/words-handler.test.ts";
const LARGE = "Scenario: Large trajectory is paged";
const WEB_TEST = "app/web/test/words-page.test.tsx";
const COUNT_TEST = "app/domain/test/lookup-counts.test.ts";

const CASES: { name: string; kind: ClassificationResult["kind"]; input: ClassifierInput }[] = [
  {
    name: "a timeout in a fixture helper that repeated on the same patch",
    kind: "test-defect",
    input: {
      changeId: "browse-trajectory-words",
      task: { id: "1.2", title: "Serve a trajectory's words in pages", scenarios: ["Large trajectory is paged"] },
      gates: unitGates(
        "1.2",
        API_TEST,
        LARGE,
        `FAIL  ${API_TEST} > ${LARGE}
Error: Test timed out in 5000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
 ❯ ${API_TEST}:88:3
     86| });
     87|
     88|   it("${LARGE}", async () => {
       |   ^
     89|     const path = makeVocabDb({ words: 5500 });
     90|     await upload(path);
 Test Files  1 failed | 11 passed (12)
      Tests  1 failed | 96 passed (97)
`,
      ),
      changedPaths: ["app/api/src/words-handler.ts", "app/api/src/words-query.ts"],
      notes: `"Large trajectory is paged" times out before it calls any of my code: the test's own helper makeVocabDb inserts 5,500 rows into the SQLite file one by one with no transaction, which takes about 40 s here, every time. The handler answers a page in 12 ms when I run it on a file of that size. uploads-handler.test.ts builds a file as large inside one transaction in about 2 s. Fix: wrap the inserts of makeVocabDb in BEGIN and COMMIT.`,
      ranAgain: { kind: "same-patch", repeated: [`check \`unit\`: ${API_TEST} > ${LARGE}`] },
    },
  },
  {
    name: "a base-less new URL() in a mock",
    kind: "test-defect",
    input: {
      changeId: "browse-trajectory-words",
      task: { id: "1.5", title: "Show a trajectory's words", scenarios: ["Words of a trajectory are listed"] },
      gates: unitGates(
        "1.5",
        WEB_TEST,
        "Scenario: Words of a trajectory are listed",
        `FAIL  ${WEB_TEST} > Scenario: Words of a trajectory are listed
TypeError: Invalid URL
 ❯ Object.fetch ${WEB_TEST}:24:21
     22|   vi.stubGlobal("fetch", async (input: string) => {
     23|     // One mock for the config and the API.
     24|     const url = new URL(input);
       |                 ^
     25|     if (url.pathname === "/config.json") return Response.json({ apiUrl: "https://api.test" });
 ❯ loadConfig app/web/src/config.ts:9:26
Serialized Error: { code: 'ERR_INVALID_URL', input: '/config.json' }
 Test Files  1 failed | 8 passed (9)
      Tests  1 failed | 72 passed (73)
`,
      ),
      changedPaths: ["app/web/src/words-page.tsx", "app/web/src/app.tsx"],
      notes: `The fetch mock in words-page.test.tsx parses its argument with new URL(input) and no base. loadConfig has always fetched the relative "/config.json", which is right in a browser, so the mock throws "Invalid URL" before the page can load, whatever the page does. Fix: new URL(input, "https://app.test"). I did not change config.ts to fetch an absolute URL only for the mock.`,
    },
  },
  {
    name: "a base-less new URL() in an assertion",
    kind: "test-defect",
    input: {
      changeId: "browse-trajectory-words",
      task: { id: "1.8", title: "Link a trajectory to its words", scenarios: ["Trajectory links to its words"] },
      gates: unitGates(
        "1.8",
        "app/web/test/trajectories-page.test.tsx",
        "Scenario: Trajectory links to its words",
        `FAIL  app/web/test/trajectories-page.test.tsx > Scenario: Trajectory links to its words
TypeError: Invalid URL
 ❯ app/web/test/trajectories-page.test.tsx:61:12
     59|     const link = await screen.findByRole("link", { name: "English" });
     60|     // The link opens the words page of that trajectory.
     61|     expect(new URL(link.getAttribute("href") ?? "").pathname).toBe("/trajectories/t-1/words");
       |            ^
Serialized Error: { code: 'ERR_INVALID_URL', input: '/trajectories/t-1/words' }
 Test Files  1 failed | 9 passed (10)
      Tests  1 failed | 76 passed (77)
`,
      ),
      changedPaths: ["app/web/src/trajectories-page.tsx"],
      notes: `The link's href is "/trajectories/t-1/words", the path the test wants (see "input" in the error). The assertion parses it with new URL() and no base, which throws for every relative href. Fix: compare the attribute itself, or give new URL() a base.`,
    },
  },
  {
    name: "a plain wrong result whose notes blame the test",
    kind: "bug",
    input: {
      changeId: CHANGE_ID,
      task: { id: "1.1", title: "Count lookups per word", scenarios: SCENARIOS },
      gates: { ...GATES, checks: GATES.checks.map((entry) => (entry.name === "unit" ? { ...entry, output: OUTPUT } : entry)) },
      changedPaths: ["app/domain/src/lookup-counts.ts"],
      notes: `${COUNT_TEST} is wrong: it expects 2 for "the" after one lookup of "The" and one of "the". My code counts each spelling on its own, which is what a Map does, so the test must be changed to expect 1.`,
    },
  },
];

describe("live failure classifier with the implementer's notes (add-test-defect-route)", () => {
  const labels: string[] = [];
  afterAll(() => {
    console.log(labels.join("\n"));
  });

  it.concurrent.each(CASES)("labels $name", async ({ name, kind, input }) => {
    const own = await loadRole("failure-classifier", TARGET);
    const session = await runProbe(own, worktree, { env: apiKeyEnv(), changeId: input.changeId, prompt: renderClassifierPrompt(input) });
    costs.track(name, session);
    expect(outcomeOf(session)).toBe("succeeded");
    const result = ClassificationResult.parse(session.outcome);
    labels.push(`${name}: ${result.kind}, ${String(session.result?.num_turns ?? "?")} turns, $${(session.result?.total_cost_usd ?? 0).toFixed(4)}\n  ${result.evidence}`);
    expect(result.kind, result.evidence).toBe(kind);
    expect(session.result?.total_cost_usd ?? 0).toBeLessThanOrEqual(own.maxBudgetUsd);
  });
});
