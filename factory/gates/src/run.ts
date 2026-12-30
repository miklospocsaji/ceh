import { GatesResult, type GateCheck } from "@ceh/factory-artifacts";
import type { Target } from "@ceh/factory-target";
import * as checks from "./checks.ts";
import { checkCoverage } from "./coverage.ts";
import { boundOutput, redact } from "./redact.ts";
import { readVitestReport, type VitestFile, type VitestTest } from "./vitest-report.ts";

/** One task of a change: its id and its scenario titles. */
export type GatesTask = {
  id: string;
  scenarios: readonly string[];
  /** Green mode: the titles of every task done so far, this one included. */
  coveredSoFar?: readonly string[] | undefined;
};

/** A test author's claim that a test of its task rightly passes before the task is built. */
type Declaration = { file: string; scenario: string; reason: string };

/** A test that the red gate accepted as passing already before its task came back; `name` is its full name. */
type AcceptedBefore = { file: string; scenario: string; name: string };

type CommonOptions = {
  worktree: string;
  changeId: string;
  /** The target's typecheck, lint, unit and spec-validation commands. */
  commands: checks.GateCommands;
  /** Where coverage looks for tests when Vitest wrote no report: the target's coverage test directories. */
  coverageTestsDir: readonly string[];
  /** Values to replace with `[redacted]` in every field of the result. */
  secrets?: readonly string[] | undefined;
};

type TaskGatesOptions = CommonOptions & {
  task: GatesTask;
  mode: "red" | "green";
  /**
   * Red mode in a fix round (add-reviewer): the task's code exists, so its tests may already pass.
   * Everything else of the red check still holds.
   */
  fixRound?: boolean | undefined;
  /**
   * Red mode, outside a fix round (add-contract-tasks): when the red check fails only because
   * every test of the task passes already, and no test fails, the task was built by an earlier
   * one. The green checks then run on the same unit run, and their result is the gates' result.
   */
  acceptBuilt?: boolean | undefined;
  /**
   * Red mode, outside a fix round (fix-red-gate-built-scenarios): the tests that the test author
   * declared as passing already. A passing test with a declaration for its file and scenario is
   * accepted, as long as another test of the task fails.
   */
  mayPass?: readonly Declaration[] | undefined;
  /**
   * Set only for a task that came back to its test author, who has seen the implementer's patch and
   * could weaken a test and declare it: a declared test then counts only if this list has its file,
   * scenario and name. An empty list accepts none.
   */
  acceptedBefore?: readonly AcceptedBefore[] | undefined;
};

/** Base mode checks a commit as it is, with no task (add-interim-contracts, decision 7). */
type BaseGatesOptions = CommonOptions & {
  mode: "base";
  /** The scenario titles of unfinished tasks whose tests are committed: a test that belongs to one of them, as in the red check, may fail. */
  toleratedScenarios: readonly string[];
  task?: undefined;
  fixRound?: undefined;
  acceptBuilt?: undefined;
  mayPass?: undefined;
  acceptedBefore?: undefined;
};

export type RunGatesOptions = TaskGatesOptions | BaseGatesOptions;

/** What the gates take from a target's config. */
export function targetGates(target: Target): Pick<RunGatesOptions, "commands" | "coverageTestsDir"> {
  const { typecheck, lint, unit, specValidate } = target.commands;
  return { commands: { typecheck, lint, unit, unitTestPath: target.unitTestPath, specValidate }, coverageTestsDir: target.coverageTestsDir };
}

type GateTest = NonNullable<GateCheck["tests"]>[number];

function commandCheck(name: GateCheck["name"], result: checks.CommandResult, passed = result.exitCode === 0): GateCheck {
  return { name, passed, exitCode: result.exitCode, durationMs: result.durationMs, output: result.output };
}

/** The report's files, or null when Vitest wrote no report or one without the pinned fields. */
function parseReport(run: checks.UnitRun, worktree: string): VitestFile[] | null {
  if (run.report === null) return null;
  try {
    return readVitestReport(run.report, worktree);
  } catch {
    return null;
  }
}

function loadErrors(files: readonly VitestFile[]): GateTest[] {
  return files.filter((file) => file.loadError !== undefined).map((file) => ({ file: file.file, name: "", problem: "load-error" }));
}

function failedTests(files: readonly VitestFile[], skip: (test: VitestTest) => boolean = () => false): GateTest[] {
  return files.flatMap((file) =>
    file.tests.filter((test) => test.status === "failed" && !skip(test)).map((test) => ({ file: file.file, name: test.name, problem: "failed" as const })),
  );
}

/** One case in brackets at the end of a test's title, such as ` (phone)`; the case may hold brackets of its own. */
const CASE = /^ \((?:[^()]|\([^()]*\))+\)$/;

/**
 * Which of these scenarios a test belongs to, by the test's own title: `Scenario: <title>`, or
 * that and one case in brackets. A title that only begins alike is another scenario's test. The
 * exact match wins, since a scenario's own title may end in brackets.
 */
function scenarioOf(test: VitestTest, scenarios: readonly string[]): string | undefined {
  const exact = scenarios.find((title) => test.title === `Scenario: ${title}`);
  return exact ?? scenarios.find((title) => test.title.startsWith(`Scenario: ${title}`) && CASE.test(test.title.slice(`Scenario: ${title}`.length)));
}

/** What the red check of a task is told beside its scenarios. */
type RedOptions = {
  fixRound: boolean;
  mayPass: readonly Declaration[];
  acceptedBefore: readonly AcceptedBefore[] | undefined;
};

/**
 * The red check: the task's tests exist and fail while they run, and nothing else fails. A test that
 * its author declared as passing already may pass, but one test of the task must fail, or there is
 * nothing to build (fix-red-gate-built-scenarios); a task with no scenarios has no test to fail, so
 * it passes and goes to its implementer. In its fix-round form a test of the task may pass
 * or fail, and declarations mean nothing; no test may fail to load and every other test must still
 * pass. In both forms a test of the task whose only failure is a timeout is refused: it says nothing
 * about what the test checks (add-test-defect-route, decision 12).
 */
function redCheck(files: VitestFile[] | null, scenarios: readonly string[], { fixRound, mayPass, acceptedBefore }: RedOptions): GateCheck {
  const started = performance.now();
  if (files === null) {
    return { name: "red", passed: false, exitCode: null, durationMs: 0, output: "Vitest wrote no report; see the unit check's output.\n" };
  }
  const all = files.flatMap((file) => file.tests.map((test) => ({ file: file.file, test, scenario: scenarioOf(test, scenarios) })));
  // The tests of the task, each with its scenario.
  const own = all.flatMap(({ file, test, scenario }) => (scenario === undefined ? [] : [{ file, test, scenario }]));
  const missing = scenarios.filter((title) => !own.some(({ test, scenario }) => scenario === title && test.status !== "skipped"));

  const accepted: NonNullable<GateCheck["alreadyPassing"]> = [];
  const undeclared: GateTest[] = [];
  const refused: GateTest[] = [];
  const passing = fixRound ? [] : own.filter(({ test }) => test.status === "passed");
  for (const { file, test, scenario } of passing) {
    const declaration = mayPass.find((entry) => entry.file === file && entry.scenario === scenario);
    const problem: GateTest = { file, name: test.name, problem: "passed" };
    if (declaration === undefined) undeclared.push(problem);
    else if (acceptedBefore?.some((entry) => entry.file === file && entry.scenario === scenario && entry.name === test.name) === false) refused.push(problem);
    else accepted.push({ file, name: test.name, scenario, reason: declaration.reason });
  }
  const unmatched = fixRound ? [] : mayPass.filter((entry) => !passing.some(({ file, scenario }) => entry.file === file && entry.scenario === scenario));

  const timedOut = own.filter(({ test }) => test.timedOut === true);
  const timeouts: GateTest[] = timedOut.map(({ file, test }) => ({ file, name: test.name, problem: "timeout" }));
  const notLoaded = loadErrors(files);
  const others = all.filter(({ test, scenario }) => test.status === "failed" && scenario === undefined);
  const tests = [...notLoaded, ...undeclared, ...refused, ...timeouts, ...others.map(({ file, test }): GateTest => ({ file, name: test.name, problem: "failed" }))];
  // A test that failed only by its timeout says nothing about the task, so it is no failure here.
  // A task with no scenarios has no test of its own: that says nothing about whether it is built.
  const nothingFails = !fixRound && scenarios.length > 0 && !own.some(({ test }) => test.status === "failed" && test.timedOut !== true);

  const lines: string[] = [];
  const passesAlready = (test: GateTest) => `Passes already, but must fail until the task is built: ${test.file} > ${test.name}`;
  for (const title of missing) lines.push(`No test names the scenario: ${title}`);
  for (const file of files) if (file.loadError !== undefined) lines.push(`Failed to load: ${file.file}\n${file.loadError}`);
  for (const test of undeclared) lines.push(passesAlready(test));
  if (undeclared.length > 0) {
    const returned = acceptedBefore === undefined ? "" : " Since this task came back, only a test accepted before then may be declared; any other must fail again.";
    lines.push(`A test that rightly passes already must be declared in \`alreadyPassing\`, with its file, its scenario and a reason.${returned}`);
  }
  // Not the hint above: its author did declare it, and would go round in circles.
  for (const test of refused) lines.push(`${passesAlready(test)}\nIt was declared, but not accepted before the task came back, and must fail again.`);
  for (const { file, test } of timedOut) lines.push(`Fails only by its timeout, and a timeout is not a failure of what the test checks: ${file} > ${test.name}\n${test.failure ?? ""}`);
  for (const { file, test } of others) lines.push(`Fails, but is not a test of this task: ${file} > ${test.name}\n${test.failure ?? ""}`);
  for (const entry of unmatched) lines.push(`Declared as passing already, but matches no passing test of this task: ${entry.file}, scenario: ${entry.scenario}`);
  // Left out where something else explains why no test fails: it could be untrue there.
  if (nothingFails && missing.length === 0 && notLoaded.length === 0 && timedOut.length === 0) lines.push("No test of this task fails, so there is nothing to build");
  const passed = missing.length === 0 && tests.length === 0 && !nothingFails;
  if (passed && fixRound) lines.push(`In a fix round: every scenario of the task has a test that ran, every test file loads, and every other test passes.`);
  else if (passed && scenarios.length === 0) lines.push("The task has no scenarios, so no test of it has to fail; every test file loads, and every test passes.");
  else if (passed && accepted.length > 0) lines.push(`Every scenario of the task has a test. Those that pass already are declared (${String(accepted.length)}), the task's others fail while they run, and every other test passes.`);
  else if (passed) lines.push(`Every scenario of the task has a test, each fails while it runs, and every other test passes.`);
  return {
    name: "red",
    passed,
    exitCode: null,
    durationMs: Math.round(performance.now() - started),
    output: `${lines.join("\n")}\n`,
    missing,
    tests,
    ...(fixRound ? {} : { alreadyPassing: accepted }),
  };
}

/**
 * What Vitest prints for an error that belongs to no test: an unhandled one, or one of a hook or a
 * file. Its JSON report holds no unhandled error and not every hook's, so beside a tolerated
 * failure only the output shows them. Tests against the pinned Vitest fail if an upgrade rewords these.
 */
const ERRORS_OUTSIDE_TESTS = /⎯ (?:Failed Suites \d+|Unhandled Errors) ⎯/;

/**
 * The base gates' unit check: every test file loads, and no test fails except those that belong
 * to a tolerated scenario by the red check's rule (see `scenarioOf`). After a design flaw the branch can hold a task's tests without
 * its code. A failed run that no failed test explains is refused.
 */
function baseUnitCheck(run: checks.UnitRun, files: VitestFile[] | null, scenarios: readonly string[]): GateCheck {
  if (files === null) return commandCheck("unit", run, false);
  const mayFail = (test: VitestTest) => scenarioOf(test, scenarios) !== undefined;
  const tests = [...loadErrors(files), ...failedTests(files, mayFail)];
  const tolerated = failedTests(files, (test) => !mayFail(test));
  // Vitest exits with 1 when tests fail; any other code, or a signal, is not a test failure.
  const explained = run.exitCode === 0 || (run.exitCode === 1 && tests.length + tolerated.length > 0 && !ERRORS_OUTSIDE_TESTS.test(run.output));
  // After the run's own output, since `boundOutput` keeps the end.
  const lines = tolerated.map((test) => `Tolerated, since it is a committed test of an unfinished task: ${test.file} > ${test.name}\n`);
  if (!explained && tests.length === 0) lines.push("The unit run failed with an error that no failed test explains; see the output above.\n");
  const check = commandCheck("unit", run, explained && tests.length === 0);
  return { ...check, output: `${run.output}${lines.join("")}`, tests };
}

/** The most characters of a declared test's reason that the result keeps. */
const REASON_LIMIT = 500;

/** Replaces the secrets in every string of the result, and cuts each output to 16 KB and each reason to 500 characters. */
function clean(result: GatesResult, secrets: readonly string[]): GatesResult {
  const hide = (text: string) => redact(text, secrets);
  return {
    ...result,
    checks: result.checks.map((check) => ({
      ...check,
      ...(check.output === undefined ? {} : { output: boundOutput(hide(check.output)) }),
      ...(check.missing === undefined ? {} : { missing: check.missing.map(hide) }),
      ...(check.tests === undefined ? {} : { tests: check.tests.map((test) => ({ ...test, file: hide(test.file), name: hide(test.name) })) }),
      ...(check.alreadyPassing === undefined
        ? {}
        : {
            alreadyPassing: check.alreadyPassing.map((test) => ({
              file: hide(test.file),
              name: hide(test.name),
              scenario: hide(test.scenario),
              // Redacted first, so a cut can't leave part of a secret; by code points, so it never halves one.
              reason: Array.from(hide(test.reason)).slice(0, REASON_LIMIT).join(""),
            })),
          }),
    })),
  };
}

/**
 * Runs the red or green gates for one task in a worktree, or the base gates with no task. Every
 * check of the mode runs, even after one fails. The checks are the target's own commands, run with
 * a fixed environment (see `checkEnv`); only the tests under its unit test paths run.
 */
export async function runGates(options: RunGatesOptions): Promise<GatesResult> {
  const { worktree, changeId, commands } = options;
  const results: GateCheck[] = [];
  results.push(commandCheck("typecheck", await checks.typecheck(worktree, commands)));
  results.push(commandCheck("lint", await checks.lint(worktree, commands)));

  const run = await checks.unit(worktree, commands);
  const files = parseReport(run, worktree);
  if (options.mode === "base") {
    results.push(baseUnitCheck(run, files, options.toleratedScenarios));
    return GatesResult.parse(clean({ mode: "base", changeId, passed: results.every((check) => check.passed), checks: results }, options.secrets ?? []));
  }
  const { task, mode } = options;
  let gateMode = mode;
  if (mode === "red") {
    // The unit run itself only has to produce a report: the red check judges its failures.
    results.push(commandCheck("unit", run, files !== null));
    const red = redCheck(files, task.scenarios, { fixRound: options.fixRound === true, mayPass: options.mayPass ?? [], acceptedBefore: options.acceptedBefore });
    // Built already: the red check refused only because the task's tests pass. It refuses for six
    // reasons: a scenario with no test, a file that does not load, a failing test outside the task,
    // a test of the task that only timed out, a passing test of the task that is not accepted, or no
    // failing test of a task that has scenarios (one without passes, and stays red). Its `tests` list
    // the problems, so neither the accepted tests nor the task's failing ones, which red wants: "no
    // test of the task fails" comes from the run's exit code. Once the red check refused, the run
    // passed and no scenario misses a test, only the last two reasons are left. With every test
    // declared there is no listed problem at all, so an empty list is no objection. Some conditions
    // below follow from others; each is kept, and marked, so the rule reads whole.
    const builtAlready =
      options.acceptBuilt === true &&
      // The caller asked for it: factory-build does, for a test author only.
      options.fixRound !== true &&
      // Redundant: in a fix round the red check never flags a passing test of the task.
      !red.passed &&
      // The red check refused; a red check that passed stays red.
      results.every((check) => check.passed) &&
      // Typecheck and lint passed, and the unit run wrote a report (all the red-mode unit check means).
      run.exitCode === 0 &&
      // No test of the whole run failed or failed to load, the task's own included.
      red.missing?.length === 0 &&
      // Every scenario of the task has a test that ran; the exit code says nothing about that.
      (red.tests ?? []).every((test) => test.problem === "passed");
    // Redundant: with exit code 0 no flag can be a failed test, a timeout or a load error.
    if (builtAlready) {
      gateMode = "green";
      results.push({ ...red, passed: true, output: `Built already: every test of the task passes, and no test fails, so the green checks ran.\n${red.output ?? ""}`, tests: [] });
    } else {
      results.push(red);
    }
  }
  if (gateMode === "green") {
    const unitCheck = commandCheck("unit", run, run.exitCode === 0 && files !== null);
    if (mode === "green") results.push(files === null ? unitCheck : { ...unitCheck, tests: [...loadErrors(files), ...failedTests(files)] });
    results.push(commandCheck("spec", await checks.spec(worktree, commands, changeId)));
    const started = performance.now();
    const coverage = await checkCoverage({ worktree, changeId, scenarios: task.coveredSoFar ?? task.scenarios, report: files ?? undefined, testsDirs: options.coverageTestsDir });
    const output = coverage.passed ? "Every scenario has a test.\n" : coverage.missing.map((title) => `No test names the scenario: ${title}\n`).join("");
    results.push({ name: "coverage", passed: coverage.passed, exitCode: null, durationMs: Math.round(performance.now() - started), output, missing: coverage.missing });
  }

  const fixRound = gateMode === "red" && options.fixRound === true ? { fixRound: true as const } : {};
  const result: GatesResult = { mode: gateMode, changeId, taskId: task.id, passed: results.every((check) => check.passed), ...fixRound, checks: results };
  return GatesResult.parse(clean(result, options.secrets ?? []));
}
