import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GatesResult } from "@ceh/factory-artifacts";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { runGates, type GatesTask } from "../src/run.ts";
import { makeWorktree, removeWorktree, TARGET_GATES } from "./helpers/worktree.ts";

const changeId = "add-demo";
// Task 1.2 of the fixture's change; task 1.1 ("Adds two numbers") is done.
const task: GatesTask = {
  id: "1.2",
  scenarios: ["Subtracts two numbers", "Refuses non-finite numbers"],
  coveredSoFar: ["Adds two numbers", "Subtracts two numbers", "Refuses non-finite numbers"],
};
const apiKey = "sk-ant-fixture-0123456789abcdef";

const worktrees: string[] = [];
async function worktree(...overlays: string[]): Promise<string> {
  const created = await makeWorktree(...overlays);
  worktrees.push(created);
  return created;
}
afterAll(async () => {
  await Promise.all(worktrees.map(removeWorktree));
});

/** Sets environment variables for one test and restores them after it. */
const saved = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  saved.clear();
});

function checkOf(result: GatesResult, name: GatesResult["checks"][number]["name"]) {
  const found = result.checks.find((entry) => entry.name === name);
  if (!found) throw new Error(`no ${name} check in ${result.checks.map((entry) => entry.name).join(", ")}`);
  return found;
}

/** The `red` worktree with the first scenario's test replaced; the second still fails on the stub's error. */
async function redWith(first: string, imports = "describe, expect, it"): Promise<string> {
  const dir = await worktree("red");
  const test = [
    `import { ${imports} } from "vitest";`,
    'import { subtract } from "../src/subtract.ts";',
    "",
    // Only where they are used: the fixture's typecheck refuses unused locals.
    ...(first.includes("LIMIT") ? ["const LIMIT = 100;", "const never = () => new Promise<void>(() => undefined);", ""] : []),
    first,
    "",
    'describe("subtract", () => {',
    '  it("Scenario: Refuses non-finite numbers", () => {',
    "    expect(() => subtract(1, Infinity)).toThrow(/finite/);",
    "  });",
    "});",
    "",
  ].join("\n");
  await writeFile(join(dir, "app/demo/test/subtract.test.ts"), test);
  return dir;
}
const SLOW = 'it("Scenario: Subtracts two numbers", never, LIMIT);';

const SUBTRACT_TEST = "app/demo/test/subtract.test.ts";
const OLDER_TEST = "app/demo/test/older.test.ts";
/** A test that passes against the stub, as one of behaviour that is there already does. */
const passing = (title: string) => `it("${title}", () => {\n  expect(1 + 1).toBe(2);\n});`;
/** A test that fails on an assertion. */
const failing = (title: string) => `it("${title}", () => {\n  expect(1 + 1).toBe(3);\n});`;
const PASSES = passing("Scenario: Subtracts two numbers");
/** What a test author declares for a passing test of the first scenario. */
const declared = { file: SUBTRACT_TEST, scenario: "Subtracts two numbers", reason: "An earlier change built it." };

/** Adds a second test file to a worktree, with these tests. */
async function addOlder(dir: string, ...tests: string[]): Promise<void> {
  await writeFile(join(dir, OLDER_TEST), `import { expect, it } from "vitest";\n\n${tests.join("\n\n")}\n`);
}

describe("runGates", { timeout: 120_000 }, () => {
  it("Scenario: Green gates pass on a finished task", async () => {
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "green", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "green", changeId, taskId: "1.2", passed: true });
    expect(result.checks.map((entry) => [entry.name, entry.passed])).toEqual([
      ["typecheck", true],
      ["lint", true],
      ["unit", true],
      ["spec", true],
      ["coverage", true],
    ]);
    expect(checkOf(result, "typecheck").exitCode).toBe(0);
    expect(checkOf(result, "coverage")).toMatchObject({ exitCode: null, missing: [] });
  });

  it("Scenario: Every failing check is reported", async () => {
    const result = await runGates({ worktree: await worktree("green", "green-broken"), changeId, task, mode: "green", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    expect(result.checks.map((entry) => entry.name)).toEqual(["typecheck", "lint", "unit", "spec", "coverage"]);

    const lint = checkOf(result, "lint");
    expect(lint).toMatchObject({ passed: false, exitCode: 1 });
    expect(lint.output).toContain("app/demo/src/double.ts");
    expect(lint.output).toContain("no-unused-vars");

    const unit = checkOf(result, "unit");
    expect(unit).toMatchObject({ passed: false, exitCode: 1 });
    expect(unit.output).toContain("doubles a number");
    expect(unit.tests).toEqual([{ file: "app/demo/test/double.test.ts", name: "doubles a number", problem: "failed" }]);

    // The other checks still ran.
    expect(checkOf(result, "typecheck")).toMatchObject({ passed: true, exitCode: 0 });
    expect(checkOf(result, "spec")).toMatchObject({ passed: true, exitCode: 0 });
    expect(checkOf(result, "coverage")).toMatchObject({ passed: true, missing: [] });
  });

  it("Scenario: Gates run the target's commands", async () => {
    const dir = await worktree("green");
    // Stand-ins that record their arguments, and the old script names, which must never run.
    await writeFile(join(dir, "record.js"), 'import { appendFileSync } from "node:fs";\nappendFileSync("ran.jsonl", JSON.stringify(process.argv.slice(2)) + "\\n");\n');
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { scripts: Record<string, string> };
    manifest.scripts = { "typecheck:app": "node record.js typecheck:app", "lint:app": "node record.js lint:app", typecheck: "node record.js script-typecheck", lint: "node record.js script-lint" };
    await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
    const commands = { ...TARGET_GATES.commands, typecheck: "node record.js typecheck --strict", lint: "node record.js lint", unit: "node record.js unit run", unitTestPath: ["app/", "infra/"] };

    const result = await runGates({ worktree: dir, changeId, task, mode: "green", commands, coverageTestsDir: ["app"] });

    expect(GatesResult.parse(result)).toEqual(result);
    const ran = (await readFile(join(dir, "ran.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(ran).toHaveLength(3);
    expect(ran[0]).toEqual(["typecheck", "--strict"]);
    expect(ran[1]).toEqual(["lint"]);
    expect(ran[2]?.slice(0, 2)).toEqual(["unit", "run"]);
    expect(ran[2]?.slice(-2)).toEqual(["app/", "infra/"]);
    expect(checkOf(result, "typecheck")).toMatchObject({ passed: true, exitCode: 0 });
    expect(checkOf(result, "lint")).toMatchObject({ passed: true, exitCode: 0 });
    // The stand-in wrote no Vitest report, so the unit check ran and failed for that reason only.
    expect(checkOf(result, "unit")).toMatchObject({ passed: false, exitCode: 0 });
  });

  it("Scenario: Spec check names the change", async () => {
    const dir = await worktree("green");
    // The worktree's own openspec, replaced by one that records how it was called.
    const bin = join(dir, "node_modules/.bin/openspec");
    await rm(bin, { force: true });
    await writeFile(bin, '#!/bin/sh\necho "$@" >> spec-args.txt\n');
    await chmod(bin, 0o755);

    const result = await runGates({ worktree: dir, changeId, task, mode: "green", ...TARGET_GATES });

    expect(checkOf(result, "spec")).toMatchObject({ passed: true, exitCode: 0 });
    expect((await readFile(join(dir, "spec-args.txt"), "utf8")).trim().split("\n")).toEqual([`validate ${changeId} --strict --no-interactive`]);
  });

  it("runs the unit tests under the target's unit test path only", async () => {
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "green", ...TARGET_GATES, commands: { ...TARGET_GATES.commands, unitTestPath: ["factory/"] } });
    // The fixture's factory test always fails: it runs only when the path names it.
    expect(checkOf(result, "unit")).toMatchObject({ passed: false });
    expect(checkOf(result, "unit").output).toContain("factory/demo");
  });

  it("Scenario: Assertion failures pass the red gate", async () => {
    const result = await runGates({ worktree: await worktree("red"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.checks.map((entry) => [entry.name, entry.passed])).toEqual([
      ["typecheck", true],
      ["lint", true],
      ["unit", true],
      ["red", true],
    ]);
    expect(result).toMatchObject({ mode: "red", passed: true });
    expect(checkOf(result, "red")).toMatchObject({ exitCode: null, missing: [], tests: [] });
  });

  it("Scenario: A test that cannot load fails the red gate", async () => {
    const result = await runGates({ worktree: await worktree("red", "red-load-error"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    const red = checkOf(result, "red");
    expect(red.passed).toBe(false);
    expect(red.output).toContain("app/demo/test/subtract.test.ts");
    expect(red.output).toContain("../src/minus.ts");
    expect(red.tests).toContainEqual({ file: "app/demo/test/subtract.test.ts", name: "", problem: "load-error" });
  });

  it("Scenario: A passing new test fails the red gate", async () => {
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    const red = checkOf(result, "red");
    expect(red.passed).toBe(false);
    expect(red.output).toContain("subtract Scenario: Subtracts two numbers");
    expect(red.tests).toEqual([
      { file: "app/demo/test/subtract.test.ts", name: "subtract Scenario: Subtracts two numbers", problem: "passed" },
      { file: "app/demo/test/subtract.test.ts", name: "subtract Scenario: Refuses non-finite numbers", problem: "passed" },
    ]);
    expect(red.output).toContain("A test that rightly passes already must be declared in `alreadyPassing`");
    expect(red.alreadyPassing).toEqual([]);
  });

  it("Scenario: Partly built task passes the red gate", async () => {
    // Even with `acceptBuilt`: one test fails, so there is something to build.
    const result = await runGates({ worktree: await redWith(PASSES), changeId, task, mode: "red", acceptBuilt: true, mayPass: [declared], ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "red", passed: true });
    const red = checkOf(result, "red");
    expect(red).toMatchObject({ passed: true, missing: [], tests: [] });
    expect(red.alreadyPassing).toEqual([{ ...declared, name: "Scenario: Subtracts two numbers" }]);
    expect(red.output).toContain("declared");
    expect(red.output).not.toContain("each fails while it runs");
    expect(red.output).not.toContain("matches no passing test");
  });

  it("Scenario: Older test with the same scenario may be declared", async () => {
    const dir = await redWith(failing("Scenario: Subtracts two numbers"));
    await addOlder(dir, PASSES);
    const result = await runGates({ worktree: dir, changeId, task, mode: "red", mayPass: [{ ...declared, file: OLDER_TEST }], ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", passed: true });
    expect(checkOf(result, "red").alreadyPassing).toEqual([{ ...declared, file: OLDER_TEST, name: "Scenario: Subtracts two numbers" }]);
  });

  it("Scenario: Declaration covers only its own file", async () => {
    const dir = await redWith(PASSES);
    await addOlder(dir, PASSES);
    const result = await runGates({ worktree: dir, changeId, task, mode: "red", mayPass: [declared], ...TARGET_GATES });
    expect(result.passed).toBe(false);
    const red = checkOf(result, "red");
    expect(red.tests).toEqual([{ file: OLDER_TEST, name: "Scenario: Subtracts two numbers", problem: "passed" }]);
    expect(red.output).toContain(`Passes already, but must fail until the task is built: ${OLDER_TEST} > Scenario: Subtracts two numbers`);
    expect(red.output).not.toContain(`${SUBTRACT_TEST} >`);
    // Another test of the task fails, so there is something to build.
    expect(red.output).not.toContain("nothing to build");
  });

  it("Scenario: Declared test that fails is no harm", async () => {
    const result = await runGates({ worktree: await worktree("red"), changeId, task, mode: "red", mayPass: [declared], ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", passed: true });
    const red = checkOf(result, "red");
    expect(red.alreadyPassing).toEqual([]);
    expect(red.output).toContain(`Declared as passing already, but matches no passing test of this task: ${SUBTRACT_TEST}, scenario: Subtracts two numbers`);
  });

  it("Scenario: Declaring every test does not pass the red gate", async () => {
    const mayPass = task.scenarios.map((scenario) => ({ ...declared, scenario }));
    const dir = await worktree("green");
    const refused = await runGates({ worktree: dir, changeId, task, mode: "red", mayPass, ...TARGET_GATES });
    expect(GatesResult.parse(refused)).toEqual(refused);
    expect(refused).toMatchObject({ mode: "red", passed: false });
    expect(checkOf(refused, "red")).toMatchObject({ passed: false, tests: [] });
    expect(checkOf(refused, "red").output).toContain("No test of this task fails, so there is nothing to build");

    // Where the task may count as built already, declaring its tests takes nothing away.
    const built = await runGates({ worktree: dir, changeId, task, mode: "red", acceptBuilt: true, mayPass, ...TARGET_GATES });
    expect(built).toMatchObject({ mode: "green", passed: true });
    expect(checkOf(built, "red").alreadyPassing?.map((test) => test.scenario)).toEqual(task.scenarios);
  });

  it("Scenario: Task without scenarios passes the red gate", async () => {
    // Not "built already", even with `acceptBuilt`: its source files still need the implementer.
    const result = await runGates({ worktree: await worktree("green"), changeId, task: { ...task, scenarios: [] }, mode: "red", acceptBuilt: true, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "red", passed: true });
    const red = checkOf(result, "red");
    expect(red).toMatchObject({ passed: true, missing: [], tests: [], alreadyPassing: [] });
    expect(red.output).toContain("The task has no scenarios");
    expect(red.output).not.toContain("nothing to build");
    expect(red.output).not.toContain("fails while it runs");
  });

  it("does not say that nothing is to build when a missing test, a load error or a timeout explains the failure", async () => {
    const first = { ...task, scenarios: ["Subtracts two numbers"] };
    const nothing = "nothing to build";
    // Without the task's failing test, so that no test of the task fails validly.
    const only = async (test: string) => {
      const dir = await worktree("red");
      await rm(join(dir, SUBTRACT_TEST));
      await addOlder(dir, test);
      return dir;
    };
    const timeout = await runGates({ worktree: await only('it("Scenario: Subtracts two numbers", () => new Promise<void>(() => undefined), 100);\n\nit("adds", () => {\n  expect(1 + 1).toBe(2);\n});'), changeId, task: first, mode: "red", ...TARGET_GATES });
    expect(checkOf(timeout, "red")).toMatchObject({ passed: false, tests: [{ problem: "timeout" }] });
    expect(checkOf(timeout, "red").output).not.toContain(nothing);
    const missing = await runGates({ worktree: await only(PASSES), changeId, task: { ...task, scenarios: [...first.scenarios, "Multiplies two numbers"] }, mode: "red", mayPass: [{ ...declared, file: OLDER_TEST }], ...TARGET_GATES });
    expect(checkOf(missing, "red")).toMatchObject({ passed: false, missing: ["Multiplies two numbers"], tests: [] });
    expect(checkOf(missing, "red").output).not.toContain(nothing);
    const loadError = await worktree("red", "red-load-error");
    await addOlder(loadError, ...task.scenarios.map((title) => passing(`Scenario: ${title}`)));
    const unloaded = await runGates({ worktree: loadError, changeId, task, mode: "red", mayPass: task.scenarios.map((scenario) => ({ ...declared, file: OLDER_TEST, scenario })), ...TARGET_GATES });
    expect(checkOf(unloaded, "red")).toMatchObject({ passed: false, missing: [], tests: [{ problem: "load-error" }] });
    expect(checkOf(unloaded, "red").output).not.toContain(nothing);
  });

  it("after a return, a declared test counts only if its file, scenario and name were accepted before", async () => {
    const names = ["Scenario: Subtracts two numbers (desktop)", "Scenario: Subtracts two numbers (phone)"];
    const dir = await redWith(names.map(passing).join("\n"));
    const run = (acceptedBefore: { file: string; scenario: string; name: string }[]) =>
      runGates({ worktree: dir, changeId, task, mode: "red", mayPass: [declared], acceptedBefore, ...TARGET_GATES });
    const accepted = names.map((name) => ({ file: SUBTRACT_TEST, scenario: "Subtracts two numbers", name }));

    const result = await run(accepted.slice(0, 1));
    expect(result.passed).toBe(false);
    const red = checkOf(result, "red");
    expect(red.tests).toEqual([{ file: SUBTRACT_TEST, name: names[1], problem: "passed" }]);
    expect(red.alreadyPassing).toEqual([{ ...declared, name: names[0] }]);
    expect(red.output).toContain(`Passes already, but must fail until the task is built: ${SUBTRACT_TEST} > Scenario: Subtracts two numbers (phone)`);
    expect(red.output).toContain("declared, but not accepted before the task came back, and must fail again");
    expect(red.output).not.toContain("must be declared");
    expect(red.output).not.toContain("(desktop)");
    expect(red.output).not.toContain("matches no passing test");

    expect(checkOf(await run([]), "red").tests).toHaveLength(2);
    // Control: with both accepted before, the other scenario's failing test is enough.
    expect(await run(accepted)).toMatchObject({ mode: "red", passed: true });
    // An accepted test still has to be declared again, and the hint does not promise that any other may be.
    const undeclared = await runGates({ worktree: dir, changeId, task, mode: "red", acceptedBefore: accepted, ...TARGET_GATES });
    expect(undeclared.passed).toBe(false);
    expect(checkOf(undeclared, "red").output).toContain("only a test accepted before then may be declared");
  });

  it("a fix round ignores the declarations and what was accepted before", async () => {
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "red", fixRound: true, mayPass: [declared, { ...declared, file: OLDER_TEST }], acceptedBefore: [], ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", fixRound: true, passed: true });
    const red = checkOf(result, "red");
    expect(red).not.toHaveProperty("alreadyPassing");
    expect(red.output).not.toContain("eclared");
  });

  it("redacts the accepted tests, then cuts each reason to 500 characters", async () => {
    const title = `Subtracts with ${apiKey}`;
    const reason = `${"x".repeat(495)}${apiKey}`;
    const dir = await redWith(passing(`Scenario: ${title}`));
    const secretTask = { ...task, scenarios: [title, "Refuses non-finite numbers"] };
    const result = await runGates({ worktree: dir, changeId, task: secretTask, mode: "red", mayPass: [{ file: SUBTRACT_TEST, scenario: title, reason }], secrets: [apiKey], ...TARGET_GATES });
    expect(result.passed).toBe(true);
    expect(checkOf(result, "red").alreadyPassing).toEqual([
      { file: SUBTRACT_TEST, name: "Scenario: Subtracts with [redacted]", scenario: "Subtracts with [redacted]", reason: `${"x".repeat(495)}[reda` },
    ]);
    // A cut before the redaction would leave the start of the key.
    expect(JSON.stringify(result)).not.toContain(apiKey.slice(0, 5));
  });

  it("Scenario: Longer title is another scenario's test", async () => {
    const dir = await worktree("red");
    await addOlder(dir, passing("Scenario: Subtracts two numbers in the page"));
    const result = await runGates({ worktree: dir, changeId, task, mode: "red", ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", passed: true });
    // Nor does it prove the shorter scenario.
    const alone = await redWith(passing("Scenario: Subtracts two numbers in the page"));
    expect(checkOf(await runGates({ worktree: alone, changeId, task, mode: "red", ...TARGET_GATES }), "red")).toMatchObject({ passed: false, missing: ["Subtracts two numbers"], tests: [] });
  });

  it("Scenario: Case in brackets belongs to the scenario", async () => {
    const dir = await redWith(["phone", "desktop"].map((name) => failing(`Scenario: Subtracts two numbers (${name})`)).join("\n"));
    const result = await runGates({ worktree: dir, changeId, task, mode: "red", ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", passed: true });
    expect(checkOf(result, "red")).toMatchObject({ missing: [], tests: [] });
  });

  it("gives a test to the scenario with its exact title, not to one that it would be a case of", async () => {
    const both = { ...task, scenarios: [...task.scenarios, "Subtracts two numbers (phone)"] };
    const only = await runGates({ worktree: await redWith(failing("Scenario: Subtracts two numbers (phone)")), changeId, task: both, mode: "red", ...TARGET_GATES });
    expect(checkOf(only, "red")).toMatchObject({ passed: false, missing: ["Subtracts two numbers"], tests: [] });
  });

  it.each(["Subtracts two numbers (phone) (dark)", "Subtracts two numbers (phone) again", "Subtracts two numbers(phone)", "Subtracts two numbers ()"])("does not take %s for a case of the scenario", async (title) => {
    const result = await runGates({ worktree: await redWith(passing(`Scenario: ${title}`)), changeId, task, mode: "red", ...TARGET_GATES });
    expect(checkOf(result, "red")).toMatchObject({ missing: ["Subtracts two numbers"], tests: [] });
  });

  it("Scenario: Weakened test is refused", async () => {
    // factory-build asks for no `acceptBuilt` when a task came back with a patch (factory/worker/test/build.test.ts):
    // corrected tests that all pass without that patch are then refused, by name.
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", passed: false });
    for (const scenario of task.scenarios) expect(checkOf(result, "red").output).toContain(`Passes already, but must fail until the task is built: app/demo/test/subtract.test.ts > subtract Scenario: ${scenario}`);
  });

  it("Scenario: Task built by an earlier task passes on the green gates", async () => {
    // The green overlay: every test of the task passes against code that is already there.
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "red", acceptBuilt: true, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "green", taskId: "1.2", passed: true });
    expect(result.checks.map((entry) => [entry.name, entry.passed])).toEqual([
      ["typecheck", true],
      ["lint", true],
      ["unit", true],
      ["red", true],
      ["spec", true],
      ["coverage", true],
    ]);
    expect(checkOf(result, "red").output).toContain("Built already");
  });

  it("keeps the red gate's verdict when the task's tests fail, or another test fails, even with acceptBuilt", async () => {
    const failing = await runGates({ worktree: await worktree("red"), changeId, task, mode: "red", acceptBuilt: true, ...TARGET_GATES });
    expect(failing).toMatchObject({ mode: "red", passed: true });
    const broken = await runGates({ worktree: await worktree("green", "broken-add"), changeId, task, mode: "red", acceptBuilt: true, ...TARGET_GATES });
    expect(broken).toMatchObject({ mode: "red", passed: false });
    expect(checkOf(broken, "red").tests).toContainEqual({ file: "app/demo/test/add.test.ts", name: "add Scenario: Adds two numbers", problem: "failed" });
  });

  it("Scenario: A broken existing test fails the red gate", async () => {
    const result = await runGates({ worktree: await worktree("red", "broken-add"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    const red = checkOf(result, "red");
    expect(red.passed).toBe(false);
    expect(red.output).toContain("add Scenario: Adds two numbers");
    expect(red.tests).toEqual([{ file: "app/demo/test/add.test.ts", name: "add Scenario: Adds two numbers", problem: "failed" }]);
  });

  it("Scenario: Fix-round test that passes already passes the red gate", async () => {
    // The green overlay: the task's tests name its scenarios and pass against the existing code.
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "red", fixRound: true, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "red", fixRound: true, passed: true });
    const red = checkOf(result, "red");
    expect(red).toMatchObject({ passed: true, missing: [], tests: [] });
    expect(red.output).toContain("fix round");
  });

  it("Scenario: Fix-round red gate still refuses a test that cannot load", async () => {
    const result = await runGates({ worktree: await worktree("red", "red-load-error"), changeId, task, mode: "red", fixRound: true, ...TARGET_GATES });
    expect(result).toMatchObject({ fixRound: true, passed: false });
    const red = checkOf(result, "red");
    expect(red.passed).toBe(false);
    expect(red.output).toContain("app/demo/test/subtract.test.ts");
    expect(red.tests).toContainEqual({ file: "app/demo/test/subtract.test.ts", name: "", problem: "load-error" });
  });

  it("the fix-round red gate still needs every scenario's test and every other test to pass", async () => {
    const withExtra = { ...task, scenarios: [...task.scenarios, "Multiplies two numbers"] };
    const missing = await runGates({ worktree: await worktree("green"), changeId, task: withExtra, mode: "red", fixRound: true, ...TARGET_GATES });
    expect(checkOf(missing, "red")).toMatchObject({ passed: false, missing: ["Multiplies two numbers"] });
    const broken = await runGates({ worktree: await worktree("red", "broken-add"), changeId, task, mode: "red", fixRound: true, ...TARGET_GATES });
    expect(checkOf(broken, "red").tests).toEqual([{ file: "app/demo/test/add.test.ts", name: "add Scenario: Adds two numbers", problem: "failed" }]);
    // A run outside a fix round carries no fixRound field.
    expect(await runGates({ worktree: await worktree("red"), changeId, task, mode: "red", ...TARGET_GATES })).not.toHaveProperty("fixRound");
  });

  it("Scenario: A test that only times out fails the red gate", async () => {
    const result = await runGates({ worktree: await redWith(SLOW), changeId, task, mode: "red", acceptBuilt: true, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "red", passed: false });
    expect(result.checks.filter((entry) => !entry.passed).map((entry) => entry.name)).toEqual(["red"]);
    const red = checkOf(result, "red");
    expect(red.tests).toEqual([{ file: "app/demo/test/subtract.test.ts", name: "Scenario: Subtracts two numbers", problem: "timeout" }]);
    expect(red.output).toContain("app/demo/test/subtract.test.ts > Scenario: Subtracts two numbers");
    expect(red.output).toContain("a timeout is not a failure of what the test checks");
    expect(red.output).toContain("Test timed out in 100ms");
  });

  it("Scenario: A hook that times out fails the red gate", async () => {
    const hook = 'describe("slow", () => {\n  beforeEach(never, LIMIT);\n  it("Scenario: Subtracts two numbers", () => {\n    expect(subtract(3, 1)).toBe(2);\n  });\n});';
    const result = await runGates({ worktree: await redWith(hook, "beforeEach, describe, expect, it"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(result.passed).toBe(false);
    const red = checkOf(result, "red");
    expect(red.tests).toEqual([{ file: "app/demo/test/subtract.test.ts", name: "slow Scenario: Subtracts two numbers", problem: "timeout" }]);
    expect(red.output).toContain("slow Scenario: Subtracts two numbers");
    expect(red.output).toContain("Hook timed out in 100ms");
  });

  it("Scenario: A timeout beside a real failure passes the red gate", async () => {
    const both = 'describe("slow", () => {\n  afterEach(never, LIMIT);\n  it("Scenario: Subtracts two numbers", () => {\n    expect(1 + 1).toBe(3);\n  });\n});';
    const result = await runGates({ worktree: await redWith(both, "afterEach, describe, expect, it"), changeId, task, mode: "red", ...TARGET_GATES });
    expect(result.checks.filter((entry) => !entry.passed)).toEqual([]);
    expect(result).toMatchObject({ mode: "red", passed: true });
  });

  it("Scenario: Fix-round test that only times out fails the red gate", async () => {
    const result = await runGates({ worktree: await redWith(SLOW), changeId, task, mode: "red", fixRound: true, ...TARGET_GATES });
    expect(result).toMatchObject({ mode: "red", fixRound: true, passed: false });
    const red = checkOf(result, "red");
    expect(red.tests).toEqual([{ file: "app/demo/test/subtract.test.ts", name: "Scenario: Subtracts two numbers", problem: "timeout" }]);
    expect(red.output).toContain("Scenario: Subtracts two numbers");
    expect(red.output).toContain("timeout");
  });

  it("names the scenarios no test names in the red check", async () => {
    const withExtra = { ...task, scenarios: [...task.scenarios, "Multiplies two numbers"] };
    const result = await runGates({ worktree: await worktree("red"), changeId, task: withExtra, mode: "red", ...TARGET_GATES });
    const red = checkOf(result, "red");
    expect(red).toMatchObject({ passed: false, missing: ["Multiplies two numbers"] });
    expect(red.output).toContain("Multiplies two numbers");
  });

  it("Scenario: Gate output never holds the API key", async () => {
    const result = await runGates({ worktree: await worktree("green", "secret"), changeId, task, mode: "green", secrets: [apiKey], ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    const unit = checkOf(result, "unit");
    expect(unit.passed).toBe(false);
    expect(unit.output).toContain("the key is [redacted]");
    expect(JSON.stringify(result)).not.toContain(apiKey);
  });

  it("Scenario: Gates run without a ledger", async () => {
    for (const name of ["FACTORY_DATABASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
      setEnv(name, undefined);
    }
    // The fixture's test outside the unit test path always fails, so the unit check passes only if it never ran.
    const result = await runGates({ worktree: await worktree("green"), changeId, task, mode: "green", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    const unit = checkOf(result, "unit");
    expect(unit).toMatchObject({ passed: true, exitCode: 0, tests: [] });
    expect(unit.output).toContain("app/demo/test/subtract.test.ts");
    expect(unit.output).not.toContain("factory/demo");
    expect(unit.output).not.toContain("needs the ledger");
  });

  it("Scenario: Sound commit passes the base gates", async () => {
    const result = await runGates({ worktree: await worktree("green"), changeId, mode: "base", toleratedScenarios: [], ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result).toMatchObject({ mode: "base", changeId, passed: true });
    expect(result).not.toHaveProperty("taskId");
    expect(result.checks.map((entry) => [entry.name, entry.passed])).toEqual([
      ["typecheck", true],
      ["lint", true],
      ["unit", true],
    ]);
    expect(checkOf(result, "unit").tests).toEqual([]);
  });

  it("Scenario: Required contract field fails the base gates", async () => {
    const result = await runGates({ worktree: await worktree("required-contract"), changeId, mode: "base", toleratedScenarios: task.scenarios, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    expect(result.checks.map((entry) => entry.name)).toEqual(["typecheck", "lint", "unit"]);
    const typecheck = checkOf(result, "typecheck");
    expect(typecheck.passed).toBe(false);
    expect(typecheck.output).toContain("app/demo/src/entries.ts");
    expect(typecheck.output).toContain("translated");
    const unit = checkOf(result, "unit");
    expect(unit).toMatchObject({ passed: false, tests: [{ file: "app/demo/test/entries.test.ts", name: "lists entries that fit the contract", problem: "failed" }] });
    expect(unit.output).toContain("translated is required");
  });

  it("Scenario: Committed tests of an unbuilt task do not fail the base gates", async () => {
    // The red overlay: task 1.2's tests are committed, its code is still a stub.
    const result = await runGates({ worktree: await worktree("red"), changeId, mode: "base", toleratedScenarios: task.scenarios, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(true);
    const unit = checkOf(result, "unit");
    expect(unit).toMatchObject({ passed: true, exitCode: 1, tests: [] });
    for (const scenario of task.scenarios) expect(unit.output).toContain(`Tolerated, since it is a committed test of an unfinished task: app/demo/test/subtract.test.ts > subtract Scenario: ${scenario}\n`);
  });

  /** Writes `alike.test.ts` with one failing test in a `describe` block. */
  const failingTest = (dir: string, block: string, title: string) =>
    writeFile(join(dir, "app/demo/test/alike.test.ts"), `import { describe, expect, it } from "vitest";\n\ndescribe("${block}", () => {\n  it("${title}", () => {\n    expect(1).toBe(2);\n  });\n});\n`);

  /** The base gates may tolerate "Words are listed", and fail on this test. */
  const expectRefused = async (block: string, title: string) => {
    const dir = await worktree("green");
    await failingTest(dir, block, title);
    const result = await runGates({ worktree: dir, changeId, mode: "base", toleratedScenarios: ["Words are listed"], ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    const unit = checkOf(result, "unit");
    expect(unit).toMatchObject({ passed: false, tests: [{ file: "app/demo/test/alike.test.ts", name: `${block} ${title}`, problem: "failed" }] });
    expect(unit.output).not.toContain("Tolerated");
  };

  it("Scenario: Case in brackets of an unbuilt task does not fail the base gates", async () => {
    const dir = await worktree("green");
    await failingTest(dir, "words", "Scenario: Words are listed (phone)");
    const result = await runGates({ worktree: dir, changeId, mode: "base", toleratedScenarios: ["Words are listed"], ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(true);
    const unit = checkOf(result, "unit");
    expect(unit).toMatchObject({ passed: true, exitCode: 1, tests: [] });
    expect(unit.output).toContain("Tolerated, since it is a committed test of an unfinished task: app/demo/test/alike.test.ts > words Scenario: Words are listed (phone)\n");
  });

  it("Scenario: Title that only begins alike is not tolerated", async () => {
    await expectRefused("words", "Scenario: Words are listed by book");
  });

  it.each([
    ["in a block with a tolerated title", "Scenario: Words are listed", "by book"],
    ["that names a tolerated scenario after other words", "words", "sorted Scenario: Words are listed"],
  ])("the base gates do not tolerate a test %s", async (_what, block, title) => {
    await expectRefused(block, title);
  });

  it("Scenario: Failing test of a finished task fails the base gates", async () => {
    const dir = await worktree("red", "broken-add");
    // Another finished task's scenario, whose title begins with a tolerated one.
    await failingTest(dir, "subtract", "Scenario: Subtracts two numbers of any size");
    const result = await runGates({ worktree: dir, changeId, mode: "base", toleratedScenarios: task.scenarios, ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(false);
    const unit = checkOf(result, "unit");
    expect(unit.passed).toBe(false);
    expect([...(unit.tests ?? [])].sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: "app/demo/test/add.test.ts", name: "add Scenario: Adds two numbers", problem: "failed" },
      { file: "app/demo/test/alike.test.ts", name: "subtract Scenario: Subtracts two numbers of any size", problem: "failed" },
    ]);
  });

  it("the base gates refuse a test file that does not load, even beside tolerated failures", async () => {
    const dir = await worktree("red");
    await writeFile(join(dir, "app/demo/test/broken.test.ts"), 'throw new Error("cannot load");\n');
    const result = await runGates({ worktree: dir, changeId, mode: "base", toleratedScenarios: task.scenarios, ...TARGET_GATES });
    expect(checkOf(result, "unit")).toMatchObject({ passed: false, tests: [{ file: "app/demo/test/broken.test.ts", name: "", problem: "load-error" }] });
  });

  // Vitest's JSON report holds neither error, so only the output tells them from a tolerated failure.
  it.each([
    ["an unhandled error", 'it("passes", () => {\n  void Promise.reject(new Error("stray"));\n});'],
    ["a failing hook", 'describe("hook", () => {\n  afterAll(() => {\n    throw new Error("stray");\n  });\n  it("passes", () => undefined);\n});'],
  ])("the base gates refuse %s, alone or beside tolerated failures", async (_what, body) => {
    for (const overlay of ["green", "red"]) {
      const dir = await worktree(overlay);
      await writeFile(join(dir, "app/demo/test/stray.test.ts"), `import { afterAll, describe, it } from "vitest";\n\n${body}\n`);
      const result = await runGates({ worktree: dir, changeId, mode: "base", toleratedScenarios: task.scenarios, ...TARGET_GATES });
      const unit = checkOf(result, "unit");
      expect(unit, overlay).toMatchObject({ passed: false, exitCode: 1, tests: [] });
      expect(unit.output, overlay).toContain("stray");
      expect(unit.output, overlay).toContain("no failed test explains");
    }
  });

  it("the base gates refuse a unit run with no report", async () => {
    const commands = { ...TARGET_GATES.commands, unit: "node --version" };
    const result = await runGates({ worktree: await worktree("green"), changeId, mode: "base", toleratedScenarios: task.scenarios, ...TARGET_GATES, commands });
    expect(checkOf(result, "unit").passed).toBe(false);
  });

  it("the base gates still name the tolerated tests, redacted, when the output is cut", async () => {
    const dir = await worktree("red");
    const loud = `import { describe, it } from "vitest";\n\ndescribe("with ${apiKey}", () => {\n  it("Scenario: Subtracts two numbers", () => {\n    throw new Error("x\\n".repeat(20_000));\n  });\n});\n`;
    await writeFile(join(dir, "app/demo/test/loud.test.ts"), loud);
    const result = await runGates({ worktree: dir, changeId, mode: "base", toleratedScenarios: task.scenarios, secrets: [apiKey], ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(true);
    expect(checkOf(result, "unit").output).toContain("app/demo/test/loud.test.ts > with [redacted] Scenario: Subtracts two numbers\n");
    expect(JSON.stringify(result)).not.toContain(apiKey);
  });

  it("runs every check with only the fixed environment", async () => {
    setEnv("FACTORY_DATABASE_URL", "postgres://probe:probe@localhost:1/probe");
    setEnv("ANTHROPIC_API_KEY", apiKey);
    setEnv("GATES_PROBE_CANARY", "leaked");
    setEnv("NODE_OPTIONS", "--no-deprecation");
    setEnv("CI", undefined);
    const dir = await worktree("green", "probe");
    const result = await runGates({ worktree: dir, changeId, task, mode: "green", ...TARGET_GATES });
    expect(GatesResult.parse(result)).toEqual(result);
    expect(result.passed).toBe(true);

    for (const check of ["typecheck", "lint", "unit", "spec"]) {
      const env = JSON.parse(await readFile(join(dir, `env-${check}.json`), "utf8")) as Record<string, string>;
      expect(env, check).toMatchObject({ CI: "1", OPENSPEC_TELEMETRY: "0", HOME: process.env["HOME"] });
      // pnpm prepends node_modules/.bin and drops duplicate entries, so compare entries, not strings.
      const entries = new Set((env["PATH"] ?? "").split(":"));
      expect((process.env["PATH"] ?? "").split(":").filter((entry) => !entries.has(entry)), check).toEqual([]);
      for (const leaked of ["FACTORY_DATABASE_URL", "ANTHROPIC_API_KEY", "GATES_PROBE_CANARY", "NODE_OPTIONS"]) {
        expect(env, `${check}: ${leaked}`).not.toHaveProperty(leaked);
      }
    }
  });
});
