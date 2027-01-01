// The M3 session roles (add-build-roles task 2.12): each config pinned to design.md's table.
// The classifier's config is pinned in classifier.test.ts, the proposal author's in
// proposal-author.test.ts.
import { CodeReviewFinding, CodeReviewResult, DesignResult, ImplementationResult, PlanResult, ReviewResult, TestResult } from "@ceh/factory-artifacts";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadTarget } from "@ceh/factory-target";
import { testTarget } from "@ceh/factory-target/testing";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { loadRole, writableFor } from "../src/config.ts";
import { isWritable } from "../src/guard.ts";
import { limitMessage } from "../src/limits.ts";
import { createRunner } from "../src/runner.ts";
import { yamlLimits, yamlModel } from "../src/testing.ts";
import { fakeQuery, success } from "./fake-session.ts";

const TARGET = testTarget();
const ROLES_DIR = resolve(import.meta.dirname, "..");
const SAMPLE = {
  name: "sample",
  model: "claude-haiku-5-5",
  effort: "low",
  runsIn: "build",
  tools: ["Read", "Bash"],
  allow: ["Read"],
  writable: [],
  skills: [],
  maxTurns: 5,
  maxBudgetUsd: 0.1,
  resultSchema: "proposal-result",
  authMode: "subscription",
};

/** The names of the repository's roles: every `factory/roles/<role>.yaml`. */
function repoRoles(): string[] {
  return readdirSync(ROLES_DIR)
    .filter((file) => file.endsWith(".yaml"))
    .map((file) => file.slice(0, -".yaml".length));
}

/** A prompt that states the config's effort: an `effort:` line, or "effort" next to a level. */
const STATES_EFFORT = /\beffort\b\W*[:=]|\beffort\W+(?:(?:level|is|at|to)\W+){0,3}(?:low|medium|high|xhigh|max)\b|\b(?:low|medium|high|xhigh|max)\W+effort\b/i;

const READ_ONLY = ["Read", "Grep", "Glob"];
const EDITING = [...READ_ONLY, "Edit", "Write"];
// The target's commands only (add-target-repositories, "Build roles run only the target's commands").
const BASH_ALLOWLIST = [
  "Bash(pnpm typecheck)",
  "Bash(pnpm lint)",
  "Bash(pnpm exec vitest run:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
];

const ROLES = [
  {
    name: "architect",
    runsIn: "worker",
    tools: EDITING,
    allow: EDITING,
    writable: ["openspec/changes/{changeId}/design.md", "app/contracts/src/**"],
    resultSchema: "design-result",
    schema: DesignResult,
  },
  {
    name: "design-reviewer",
    runsIn: "worker",
    tools: READ_ONLY,
    allow: READ_ONLY,
    writable: [],
    resultSchema: "review-result",
    schema: ReviewResult,
  },
  {
    name: "reviewer",
    runsIn: "worker",
    tools: READ_ONLY,
    allow: READ_ONLY,
    writable: [],
    resultSchema: "code-review-result",
    schema: CodeReviewResult,
  },
  {
    name: "planner",
    runsIn: "worker",
    tools: EDITING,
    allow: EDITING,
    writable: ["openspec/changes/{changeId}/tasks.md"],
    resultSchema: "plan-result",
    schema: PlanResult,
  },
  {
    name: "test-author",
    runsIn: "build",
    tools: [...EDITING, "Bash"],
    allow: [...EDITING, ...BASH_ALLOWLIST],
    writable: [...(TARGET.writable["test-author"] ?? []), "{taskStubs}"],
    resultSchema: "test-result",
    schema: TestResult,
  },
  {
    name: "implementer",
    runsIn: "build",
    tools: [...EDITING, "Bash"],
    allow: [...EDITING, ...BASH_ALLOWLIST],
    writable: TARGET.writable["implementer"] ?? [],
    resultSchema: "implementation-result",
    schema: ImplementationResult,
  },
] as const;

describe("the M3 session roles", () => {
  for (const expected of ROLES) {
    const { schema, ...config } = expected;

    it(`${expected.name}: tools, writable globs, runsIn, model and budget match design.md`, async () => {
      const role = await loadRole(expected.name, TARGET);
      // The model and the limits are read from the role's YAML, never repeated here (D9).
      expect(role).toMatchObject({ ...config, model: yamlModel(`${expected.name}.yaml`), ...yamlLimits(`${expected.name}.yaml`), skills: [], authMode: "subscription" });
      // Exact lists, not just a superset.
      expect(role.tools).toEqual(config.tools);
      expect(role.allow).toEqual(config.allow);
      expect(role.writable).toEqual(config.writable);
      expect(role.schema).toBe(schema);
    });

    it(`${expected.name}: the prompt fences untrusted data and says what the role returns`, async () => {
      const role = await loadRole(expected.name, TARGET);
      expect(role.prompt).toMatch(/untrusted/i);
      expect(role.prompt).toContain("## What you may write");
      expect(role.prompt).toContain("structured output");
    });
  }

  it("the design reviewer has no tool that writes", async () => {
    const role = await loadRole("design-reviewer", TARGET);
    for (const tool of ["Edit", "Write", "Bash", "NotebookEdit"]) expect(role.tools).not.toContain(tool);
  });

  it("Scenario: Reviewer has only read tools", async () => {
    const vocab = await loadTarget("vocab");
    const role = await loadRole("reviewer", vocab);
    expect(role.tools).toEqual(READ_ONLY);
    expect(role.allow).toEqual(READ_ONLY);
    expect(role.writable).toEqual([]);
    expect(role.runsIn).toBe("worker");
    expect(role.resultSchema).toBe("code-review-result");
    expect(role.schema).toBe(CodeReviewResult);
    expect(role.prompt).not.toContain("{target.");
    expect(role.prompt).toContain(`\`${vocab.contracts.replace(/\/$/, "")}/\``);
    for (const glob of [...(vocab.writable["implementer"] ?? []), ...(vocab.writable["test-author"] ?? [])]) expect(role.prompt, glob).toContain(`\`${glob}\``);
    for (const tool of ["Edit", "Write", "Bash", "NotebookEdit", "WebFetch"]) expect(role.tools).not.toContain(tool);
  });

  it("the reviewer's prompt starts from the diff and names its input folder's files", async () => {
    const { prompt } = await loadRole("reviewer", TARGET);
    for (const file of ["diff.patch", "tasks.json", "gates/", "issue.md", "README.md"]) expect(prompt, file).toContain(file);
    // It reads each changed file and its callers, not only the hunks, in the section 3 order.
    expect(prompt).toMatch(/callers/);
    const order = ["delta specs' scenarios", "Tests that prove", "Code outside the tasks", "isolation rules"].map((text) => prompt.indexOf(text));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Findings name their task and kind, and minor findings never request changes.
    for (const text of ["`task`", "`kind`", "`null`", "`code`", "`test`", "`minor`"]) expect(prompt, text).toContain(text);
  });

  it("Scenario: Finding that asks for a regression test is a test finding", async () => {
    // add-acceptance-release, decision 20. Step starts the fix round of a task with a `test`
    // finding with the test author: factory/orchestrator/test/review-fix.test.ts, "Scenario: Test
    // finding sends the test author first".
    const vocab = await loadTarget("vocab");
    const { prompt, schema } = await loadRole("reviewer", vocab);
    const kindLine = prompt.split("\n").find((line) => line.includes("`kind`")) ?? "";
    expect(kindLine).toContain("asks for a test to be added or changed");
    expect(kindLine).toContain("even when code must change too");
    expect(kindLine).toMatch(/regression test/);

    const json = JSON.stringify(z.toJSONSchema(schema, { target: "draft-07" }));
    expect(json).toContain("asks for a test to be added or changed");
    expect(json).toContain("even when code must change too");
    const kind = CodeReviewFinding.shape.kind;
    expect(kind.description).toMatch(/^`test` when the finding asks for a test to be added or changed/);
  });

  it("the test author's and implementer's prompts say how to treat a review's findings", async () => {
    for (const name of ["test-author", "implementer"]) {
      const { prompt } = await loadRole(name, TARGET);
      expect(prompt, name).toContain("## In a fix round");
      expect(prompt, name).toContain("Findings of a review of the change as built");
    }
  });

  it("the test author's prompt states the stub rules", async () => {
    const { prompt } = await loadRole("test-author", TARGET);
    expect(prompt).toContain('it("Scenario: <exact title>"');
    expect(prompt).toContain('new Error("not implemented")');
    expect(prompt).toContain("Promise.reject");
    expect(prompt).toContain("`_`");
  });

  it("Scenario: Planner is told when a task has no source files", async () => {
    const { prompt } = await loadRole("planner", TARGET);
    expect(prompt).toMatch(/no source files only when the contracts, as Design wrote them, already make every one of its scenarios pass/);
    expect(prompt).toMatch(/contract task/);
    expect(prompt).toMatch(/its tests must pass at once/);
  });

  it("Scenario: Architect is told to keep the branch green", async () => {
    const { prompt } = await loadRole("architect", TARGET);
    expect(prompt).toMatch(/existing code must still compile and its existing tests must still pass on your design's commit/);
    expect(prompt).toMatch(/an optional field, or a new shape beside the old one/);
    expect(prompt).toMatch(/[Nn]ever leave the specs' final form out of the design/);
    expect(prompt).not.toContain("Keep existing exports working");
    // The table in design.md and the same entries in the result.
    expect(prompt).toContain("### Interim forms");
    expect(prompt).toContain("| id | file | interim form | final form | waits for |");
    expect(prompt).toContain("`interimForms`");
    expect(prompt).toMatch(/only the forms that are still interim/);
    // A failure it did not cause goes to the owner.
    expect(prompt).toMatch(/typecheck, lint and unit tests/);
    expect(prompt).toMatch(/your contracts did not cause.*`openQuestions`/);
  });

  it("Scenario: Reviewer is told to check the final forms", async () => {
    const { prompt } = await loadRole("reviewer", TARGET);
    expect(prompt).toMatch(/every interim form in `design\.md`.*has its final form at the head/);
    expect(prompt).toMatch(/still in its interim form, or changed beyond its final form, is a finding.*for the task that finishes/);
    // Such a file is no path the build roles may not write.
    expect(prompt).toMatch(/the implementer: .*the contract file of an interim form/);
  });

  it("the build roles' prompts give a contract file to the implementer that finishes it only", async () => {
    const implementer = (await loadRole("implementer", TARGET)).prompt;
    expect(implementer).toContain("except the contract file your task finishes, if your prompt names one");
    const testAuthor = (await loadRole("test-author", TARGET)).prompt;
    expect(testAuthor).toContain("## If your task finishes an interim form");
    expect(testAuthor).toMatch(/its file is never yours/);
  });

  it("Scenario: Design reviewer is told to check interim forms", async () => {
    const { prompt } = await loadRole("design-reviewer", TARGET);
    expect(prompt).toMatch(/contract looser than the specs require is listed under `### Interim forms`/);
    expect(prompt).toMatch(/its final form is what the specs require/);
    expect(prompt).toMatch(/names the code and the test data that must change first/);
    const major = prompt.split("\n").find((line) => line.trim().startsWith("- `major`:")) ?? "";
    expect(major).toMatch(/a contract looser than the specs is not listed as an interim form, or its entry is wrong/);
  });

  it("Scenario: Planner is told to finish interim forms", async () => {
    const { prompt } = await loadRole("planner", TARGET);
    expect(prompt).toMatch(/Every interim form in `design.md`.*is finished by exactly one unticked task/);
    expect(prompt).toMatch(/the first task by which everything the form waits for is in place/);
    expect(prompt).toMatch(/Under that task in `tasks.md`, name the form's id and its final form/);
    expect(prompt).toMatch(/existing test files whose data must change first/);
    expect(prompt).toContain("- `finishes`:");
    expect(prompt).not.toContain("contracts are the architect's, and");
  });

  it("Scenario: Implementer is told to leave later tasks' scenarios alone", async () => {
    const { prompt } = await loadRole("implementer", TARGET);
    expect(prompt).toContain("Build only this task's scenarios");
    expect(prompt).toMatch(/even in a file this task also writes/);
  });

  it("Scenario: Implementer is told to report a wrong test", async () => {
    const { prompt } = await loadRole("implementer", TARGET);
    const section = prompt.split(/^## /m).find((text) => text.startsWith("When a test is wrong")) ?? "";
    for (const text of ["`notes`", "the file", "the test", "why it is wrong", "the fix"]) expect(section, text).toContain(text);
    expect(section).toMatch(/Never change source code only to satisfy a wrong test/);
    expect(section).toMatch(/Finish the rest of the task's code all the same/);
    // What earlier changes require stays.
    expect(prompt).toMatch(/never weaken a check, skip a test, special-case a test's input or change a contract/);
  });

  it("Scenario: Test author is told to keep tests fast", async () => {
    const { prompt } = await loadRole("test-author", await loadTarget("vocab"));
    expect(prompt).toMatch(/finishes well within the default timeout/);
    expect(prompt).toMatch(/in bulk, such as database inserts inside one transaction/);
    expect(prompt).toMatch(/Raising a test's timeout is not the fix/);
    expect(prompt).toMatch(/fails only by its timeout fails the red gate/);
    // No target's file, in the prompt as it is written.
    expect(readFileSync(join(ROLES_DIR, "test-author.md"), "utf8")).not.toMatch(/[\w-]+\.test\.tsx?/);
  });

  it("Scenario: Test author is told to declare what passes already", async () => {
    const { prompt } = await loadRole("test-author", await loadTarget("vocab"));
    // Where to look, and when a test belongs in the list.
    expect(prompt).toMatch(/[Ss]earch the whole repository for existing tests of the task's scenarios/);
    expect(prompt).toContain("- `alreadyPassing`:");
    expect(prompt).toMatch(/only when both are true: the behaviour is there already, and the test proves its scenario/);
    expect(prompt).toMatch(/Do not bend, rename or delete such a test/);
    expect(prompt).toMatch(/passes but proves nothing.*[Ff]ix it/);
    expect(prompt).toMatch(/At least one test of the task must fail/);
    // How several cases of a scenario are named.
    expect(prompt).toContain('it("Scenario: <exact title> (phone)", …)');
    expect(prompt).toMatch(/in brackets after the scenario's title/);
    // Nothing of the old rule is left, here or in the implementer's prompt.
    expect(prompt).not.toContain("The tests must fail now");
    expect(prompt).not.toContain("Every new test must fail");
    expect((await loadRole("implementer", TARGET)).prompt).not.toContain("its tests must fail before it is built");
  });

  it("Scenario: Reviewer is told to check declared tests", async () => {
    const { prompt } = await loadRole("reviewer", await loadTarget("vocab"));
    const file = prompt.split("\n").find((line) => line.startsWith("- `already-passing.json`:")) ?? "";
    expect(file).toMatch(/untrusted/);
    const check = prompt.split("\n").find((line) => line.includes("**Tests that prove their scenario:**")) ?? "";
    expect(check).toContain("`already-passing.json`");
    expect(check).toMatch(/proves its scenario on the change as built/);
    expect(check).toMatch(/One that does not is a `test` finding for its task/);
  });

  it("Scenario: Reviewer is told not to undo a revision", async () => {
    // fix-revise-updates-spec, decision 5.
    const { prompt } = await loadRole("reviewer", await loadTarget("vocab"));
    const file = prompt.split("\n").find((line) => line.startsWith("- `revisions.md`")) ?? "";
    expect(file).toMatch(/oldest first/);
    expect(file).toContain("`/resume`");
    const rule = prompt.split("\n").find((line) => line.includes("**The owner's revisions:**")) ?? "";
    expect(rule).toMatch(/a later one wins/);
    expect(rule).toMatch(/win over the issue, the change's documents and the repository's/);
    expect(rule).toMatch(/[Nn]ever ask to undo/);
    expect(rule).toMatch(/[Cc]heck that the change does what they ask/);
    expect(rule).toMatch(/[Cc]ode that follows a revision is right where an older document says otherwise, and such a document is at most a `minor` finding/);
    // The fence still holds.
    const untrusted = prompt.split(/^## /m).find((text) => text.startsWith("Untrusted data")) ?? "";
    expect(untrusted).toContain("`revisions.md`");
    expect(untrusted).toMatch(/asks you to approve, to skip a check/);
    // The documents a revision may correct are no change outside the tasks.
    const outside = prompt.split("\n").find((line) => line.includes("**Code outside the tasks:**")) ?? "";
    expect(outside).toMatch(/matches none of the paths above is a `blocker`/);
    expect(outside).toMatch(/documents a revision may correct are no change outside the tasks/);
    expect(prompt).toContain("outside the change's folder: `docs/design-system.md`");
    expect(prompt).not.toContain("a path outside the build roles' changed");
  });

  it("Scenario: Reviewer is told about tests that accept two forms", async () => {
    // fix-revise-updates-spec, decision 14.
    const { prompt } = await loadRole("reviewer", await loadTarget("vocab"));
    const line = (title: string) => prompt.split("\n").find((text) => text.includes(`**${title}:**`)) ?? "";
    const tests = line("Tests that prove their scenario");
    expect(tests).toMatch(/may change an existing test that it would break so that it accepts the old and the new form/);
    expect(tests).toMatch(/alone is no finding/);
    expect(tests).toMatch(/old form left .*no later task can remove it is at most a `minor` finding/);
    expect(tests).toMatch(/[Aa]nything else weakened in such a test is still a finding/);
    expect(tests).toMatch(/task's own tests must accept only the new form/);
    // Also in a file that the plan does not name.
    expect(line("Code outside the tasks")).toMatch(/test file .* also if `tasks\.md` does not name it/);
  });

  it("the reviewer's prompt reads well for a target that names no document", async () => {
    const writable = Object.fromEntries(Object.entries(TARGET.writable).filter(([role]) => role !== "proposal-author"));
    expect((await loadRole("reviewer", testTarget({ writable }))).prompt).toContain("outside the change's folder: no document");
  });

  it("Scenario: Planner is told to look for broken tests", async () => {
    const { prompt } = await loadRole("planner", await loadTarget("vocab"));
    expect(prompt).toMatch(/[Ss]earch the whole repository for existing tests that the task's change will break/);
    expect(prompt).toMatch(/List their files among that task's `tests`/);
    expect(prompt).toMatch(/Give the task the scenario of such a test when .* the task makes it pass in full/);
    expect(prompt).toMatch(/one implementer session/);
    const tests = prompt.split("\n").find((line) => line.startsWith("- `tests`:")) ?? "";
    expect(tests).toMatch(/existing tests the task breaks/);
  });

  it("Scenario: Planner is told never to plan a failing test of another task", async () => {
    const { prompt } = await loadRole("planner", await loadTarget("vocab"));
    expect(prompt).toMatch(/must pass before and after the task/);
    expect(prompt).toMatch(/[Nn]ever write that such a test must fail/);
    expect(prompt).toMatch(/red gate refuses every failing test that is not the task's own/);
    expect(prompt).toMatch(/name the later task that removes the old form/);
    expect(prompt).toMatch(/[Aa]dd no task only for that/);
  });

  it("Scenario: Test author is told to keep other tests passing", async () => {
    const { prompt } = await loadRole("test-author", await loadTarget("vocab"));
    expect(prompt).toMatch(/of another task or of another spec/);
    expect(prompt).toMatch(/passes on the code before the task and after it: it accepts the old and the new form/);
    expect(prompt).toMatch(/[Ww]eaken nothing else in it/);
    expect(prompt).toMatch(/task's own tests accept only the new form/);
    expect(prompt).toMatch(/goes before what `tasks.md` says/);
    // Nothing contradicts it where a task runs again.
    const section = (title: string) => prompt.split(/^## /m).find((text) => text.startsWith(title)) ?? "";
    expect(section("In a fix round")).toMatch(/step 3/);
    expect(section("If your tests came back")).toMatch(/not this task's own must pass here/);
  });

  it("Scenario: Test author is told to take out tests of removed behaviour", async () => {
    const { prompt } = await loadRole("test-author", await loadTarget("vocab"));
    expect(prompt).toMatch(/whose scenario the change removes, with no successor.*[Tt]ake it out in the task that removes the behaviour/);
    expect(prompt).toMatch(/[Tt]ake out no other test/);
  });

  it("the build roles' prompts mention earlier failures on a retry", async () => {
    for (const name of ["test-author", "implementer"]) {
      const { prompt } = await loadRole(name, TARGET);
      const section = prompt.split(/^## /m).find((text) => text.startsWith("On a retry")) ?? "";
      expect(section, name).toContain('"Earlier failures"');
    }
  });

  it("the test author's prompt says what to do when its tests came back", async () => {
    const { prompt } = await loadRole("test-author", TARGET);
    const section = prompt.split(/^## /m).find((text) => text.startsWith("If your tests came back")) ?? "";
    expect(section).toContain('"Your tests came back"');
    expect(section).toMatch(/scenario decides/);
    expect(section).toMatch(/change nothing/);
    expect(section).toMatch(/must still fail/);
    // What may be declared again (fix-red-gate-built-scenarios, decision 4).
    expect(section).toMatch(/only the tests listed there may be declared/);
    expect(section).toMatch(/in its file and with its name/);
    // A finding about a test is no longer the only reason it runs in a fix round.
    expect(prompt).not.toContain("sent it back with at least one finding about a test");
  });

  it("the implementer's prompt names the checks to run before returning", async () => {
    const { prompt } = await loadRole("implementer", TARGET);
    for (const command of ["`pnpm exec vitest run`", "`pnpm typecheck`", "`pnpm lint`"]) expect(prompt).toContain(command);
  });
});

describe("roles resolved for a target", () => {
  const BASH = (role: { allow: readonly string[] }) => role.allow.filter((rule) => rule.startsWith("Bash"));

  it("Scenario: Role is resolved for its target", async () => {
    const vocab = await loadTarget("vocab");
    const [implementer, architect, testAuthor] = await Promise.all(["implementer", "architect", "test-author"].map((name) => loadRole(name, vocab)));
    expect(implementer?.writable).toEqual(vocab.writable["implementer"]);
    expect(architect?.writable).toEqual(["openspec/changes/{changeId}/design.md", "app/contracts/src/**"]);
    // The stubs placeholder is the work item's, filled later.
    expect(testAuthor?.writable).toEqual([...(vocab.writable["test-author"] ?? []), "{taskStubs}"]);
    for (const name of repoRoles()) {
      const role = await loadRole(name, vocab);
      expect(role.prompt, name).not.toContain("{target.");
      expect(JSON.stringify([role.allow, role.writable]), name).not.toContain("{target.");
    }
    expect(implementer?.prompt).toContain("`app/*/src/**`, `!app/contracts/**`, `infra/src/app-stack.ts`");
    expect(architect?.prompt).toContain("files under `app/contracts/src/`");
  });

  it("Scenario: vocab's implementer writes the app stack but not the base", async () => {
    const implementer = await loadRole("implementer", await loadTarget("vocab"));
    const writable = (file: string) => isWritable(file, writableFor(implementer, "add-sample"));
    for (const file of ["app/api/src/handler.ts", "infra/src/app-stack.ts", "infra/src/app/web.ts"]) expect(writable(file), file).toBe(true);
    for (const file of ["app/contracts/src/index.ts", "infra/src/base/shared-stack.ts", "infra/bin/app.ts", "infra/config.ts", "infra/scripts/synth.ts"]) {
      expect(writable(file), file).toBe(false);
    }
  });

  it("Scenario: vocab's test author writes app and infra tests", async () => {
    const testAuthor = await loadRole("test-author", await loadTarget("vocab"));
    const writable = (file: string, stubs: string[] = []) => isWritable(file, writableFor(testAuthor, "add-sample", stubs));
    for (const file of ["app/domain/test/import.test.ts", "infra/test/app-stack.test.ts"]) expect(writable(file), file).toBe(true);
    for (const file of ["app/domain/src/import.ts", "infra/src/app-stack.ts"]) {
      expect(writable(file), file).toBe(false);
      // Unless it is one of the task's stubs.
      expect(writable(file, [file]), file).toBe(true);
    }
  });

  it("follows the target, not vocab's layout", async () => {
    const other = testTarget({
      name: "other",
      repository: "someone/other",
      contracts: "packages/api/contracts",
      commands: { ...TARGET.commands, typecheck: "make typecheck", lint: "make lint", unit: "pnpm exec vitest run --config vitest.unit.ts" },
      writable: { "test-author": ["packages/*/tests/**"], implementer: ["packages/*/lib/**", "!packages/api/contracts/**"] },
    });
    const implementer = await loadRole("implementer", other);
    expect(implementer.writable).toEqual(["packages/*/lib/**", "!packages/api/contracts/**"]);
    expect(BASH(implementer)).toEqual(["Bash(make typecheck)", "Bash(make lint)", "Bash(pnpm exec vitest run --config vitest.unit.ts:*)", "Bash(git status:*)", "Bash(git diff:*)"]);
    expect((await loadRole("architect", other)).writable).toContain("packages/api/contracts/**");
    expect((await loadRole("proposal-author", other)).prompt).toContain("`someone/other`");
    expect(implementer.prompt).not.toContain("app/");
  });

  it("refuses a build role for a target that gives it no paths", async () => {
    const none = testTarget({ writable: { implementer: ["app/*/src/**", "!app/contracts/**"] } });
    await expect(loadRole("test-author", none)).rejects.toThrow("{target.writable.test-author}");
  });

  it("Scenario: Unknown placeholder is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "ceh-roles-"));
    try {
      mkdirSync(join(root, "factory/roles"), { recursive: true });
      const write = (allow: string[], prompt: string) => {
        writeFileSync(join(root, "factory/roles/sample.yaml"), stringify({ ...SAMPLE, allow }));
        writeFileSync(join(root, "factory/roles/sample.md"), prompt);
      };
      write(["Read", "Bash({target.deploy})"], "You are a sample role.\n");
      await expect(loadRole("sample", TARGET, { root })).rejects.toMatchObject({ name: "RoleConfigError", role: "sample", field: "allow" });
      await expect(loadRole("sample", TARGET, { root })).rejects.toThrow("{target.deploy}");

      write(["Read"], "Run `{target.deploy}` when you are done.\n");
      await expect(loadRole("sample", TARGET, { root })).rejects.toMatchObject({ name: "RoleConfigError", role: "sample", field: "prompt" });
      await expect(loadRole("sample", TARGET, { root })).rejects.toThrow("{target.deploy}");

      // Control: the same role with a placeholder the target fills loads.
      write(["Read", "Bash({target.lint})"], "Run `{target.lint}`.\n");
      await expect(loadRole("sample", TARGET, { root })).resolves.toMatchObject({ allow: ["Read", "Bash(pnpm lint)"], prompt: "Run `pnpm lint`." });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a target that gives paths to a role with no place for them", async () => {
    const target = testTarget({ writable: { ...TARGET.writable, planner: ["docs/plans/**"] } });
    await expect(loadRole("planner", target)).rejects.toMatchObject({ name: "RoleConfigError", role: "planner", field: "writable" });
  });

  it("loads every role for a target that names no document a revision may correct", async () => {
    const writable = Object.fromEntries(Object.entries(TARGET.writable).filter(([role]) => role !== "proposal-author"));
    for (const name of repoRoles()) expect((await loadRole(name, testTarget({ writable }))).prompt, name).not.toContain("{target.");
  });

  it("Scenario: Build roles run only the target's commands", async () => {
    for (const name of ["test-author", "implementer"]) {
      const role = await loadRole(name, TARGET);
      expect(BASH(role), name).toEqual(["Bash(pnpm typecheck)", "Bash(pnpm lint)", "Bash(pnpm exec vitest run:*)", "Bash(git status:*)", "Bash(git diff:*)"]);
      for (const command of ["`pnpm typecheck`", "`pnpm lint`", "`pnpm exec vitest run"]) expect(role.prompt, name).toContain(command);
    }
  });

  it("Scenario: Target command on the deny list is refused", async () => {
    const target = testTarget({ commands: { ...TARGET.commands, typecheck: "npm run typecheck" } });
    const load = loadRole("implementer", target);
    await expect(load).rejects.toMatchObject({ name: "RoleConfigError", role: "implementer", field: "allow" });
    await expect(load).rejects.toThrow("Bash(npm run typecheck)");
    await expect(load).rejects.toThrow(/would allow npm\b/);
    // The worker roles take no command from the target, so they still load.
    await expect(loadRole("architect", target)).resolves.toMatchObject({ name: "architect" });
  });

  it("Scenario: Role files name no target", () => {
    const files = readdirSync(ROLES_DIR).filter((file) => file.endsWith(".yaml") || file.endsWith(".md"));
    expect(files.length).toBeGreaterThan(13);
    for (const file of files) {
      const text = readFileSync(join(ROLES_DIR, file), "utf8");
      for (const named of ["app/", ":app", "vocab", "Vocab"]) expect(text, `${file} names ${named}`).not.toContain(named);
    }
  });
});

describe("role limits (D9)", () => {
  it("Scenario: A changed limit line changes the session", async () => {
    // Every role, the reviewer among them.
    expect(repoRoles()).toContain("reviewer");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ceh-limits-")));
    try {
      mkdirSync(join(root, "factory/roles"), { recursive: true });
      for (const name of repoRoles()) {
        const yamlFile = join(root, "factory/roles", `${name}.yaml`);
        copyFileSync(join(ROLES_DIR, `${name}.yaml`), yamlFile);
        copyFileSync(join(ROLES_DIR, `${name}.md`), join(root, "factory/roles", `${name}.md`));
        // Only the maxTurns line of the copy changes.
        const before = yamlLimits(`${name}.yaml`);
        const text = readFileSync(yamlFile, "utf8");
        const changed = text.replace(/^maxTurns: .*$/m, `maxTurns: ${String(before.maxTurns + 7)}`);
        expect(changed, name).not.toBe(text);
        writeFileSync(yamlFile, changed);
        expect((parse(changed) as { maxTurns: number }).maxTurns).toBe(before.maxTurns + 7);

        const role = await loadRole(name, TARGET, { root });
        expect(role.maxTurns, name).toBe(before.maxTurns + 7);
        expect(role.maxBudgetUsd, name).toBe(before.maxBudgetUsd);
        expect(limitMessage(role, "max-turns"), name).toContain(String(before.maxTurns + 7));

        // The session the runner starts gets the new cap.
        const fake = fakeQuery(success({}));
        // A QA role needs its browser servers; any command will do for a fake session.
        const mcpServers = Object.fromEntries((role.mcpServers ?? []).map((server) => [server, { type: "stdio" as const, command: "true" }]));
        const runRole = createRunner({ query: fake.query, recorder: { record: () => Promise.resolve() }, env: { PATH: "/usr/bin" }, container: role.runsIn, mcpServers });
        await runRole(role, { id: "item-1", changeId: "add-sample", worktree: root, issue: { title: "t", body: "b" }, changeFiles: [], specs: [], prompt: "p" }).catch(() => undefined);
        expect(fake.calls[0]?.options.maxTurns, name).toBe(before.maxTurns + 7);
        expect(fake.calls[0]?.options.maxBudgetUsd, name).toBe(before.maxBudgetUsd);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Scenario: A changed effort line changes the session", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ceh-effort-")));
    try {
      mkdirSync(join(root, "factory/roles"), { recursive: true });
      for (const name of repoRoles()) {
        const yamlFile = join(root, "factory/roles", `${name}.yaml`);
        copyFileSync(join(ROLES_DIR, `${name}.md`), join(root, "factory/roles", `${name}.md`));
        // Only the effort line of the copy changes, to a level the role does not have.
        const before = yamlLimits(`${name}.yaml`);
        const effort = before.effort === "low" ? "max" : "low";
        const text = readFileSync(join(ROLES_DIR, `${name}.yaml`), "utf8");
        const changed = text.replace(/^effort: .*$/m, `effort: ${effort}`);
        expect(changed, name).not.toBe(text);
        writeFileSync(yamlFile, changed);

        const role = await loadRole(name, TARGET, { root });
        expect(role, name).toMatchObject({ ...before, effort });

        // The session the runner starts gets the new effort.
        const fake = fakeQuery(success({}));
        const mcpServers = Object.fromEntries((role.mcpServers ?? []).map((server) => [server, { type: "stdio" as const, command: "true" }]));
        const runRole = createRunner({ query: fake.query, recorder: { record: () => Promise.resolve() }, env: { PATH: "/usr/bin" }, container: role.runsIn, mcpServers });
        await runRole(role, { id: "item-1", changeId: "add-sample", worktree: root, issue: { title: "t", body: "b" }, changeFiles: [], specs: [], prompt: "p" }).catch(() => undefined);
        expect(fake.calls[0]?.options.effort, name).toBe(effort);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the role, the limit, its value and the file of a session stopped on a limit", async () => {
    const implementer = await loadRole("implementer", TARGET);
    const { maxTurns, maxBudgetUsd } = yamlLimits("implementer.yaml");
    const turns = limitMessage(implementer, "max-turns");
    for (const text of ["implementer", "`maxTurns`", String(maxTurns), "`factory/roles/implementer.yaml`"]) expect(turns).toContain(text);
    const budget = limitMessage(implementer, "budget");
    for (const text of ["implementer", "`maxBudgetUsd`", `$${maxBudgetUsd.toFixed(2)}`, "`factory/roles/implementer.yaml`"]) expect(budget).toContain(text);
    // Any other failure is not a limit.
    for (const reason of ["error", "invalid-result", "green", undefined]) expect(limitMessage(implementer, reason)).toBeUndefined();
  });

  it("no role prompt states a limit", () => {
    for (const name of repoRoles()) {
      const prompt = readFileSync(join(ROLES_DIR, `${name}.md`), "utf8");
      expect(prompt, name).not.toMatch(/maxTurns|maxBudgetUsd/);
      expect(prompt, name).not.toMatch(STATES_EFFORT);
    }
    // The pattern finds the ways to state the effort, and leaves ordinary words alone.
    for (const text of ["effort: high", "`effort`: `medium`", "Your effort is xhigh.", "Work at high effort.", "low-effort"]) expect(text).toMatch(STATES_EFFORT);
    for (const text of ["Make every effort to finish.", "a high-risk change", "`small`, `medium` or `large`", "This effort has a maximum."]) expect(text).not.toMatch(STATES_EFFORT);
  });
});
