/**
 * Test helper for Review and fix rounds (add-reviewer): a plan of three tasks (the fixture's two
 * and 2.1), review findings and results, and a work item built through it, ready for Review.
 */
import type { CodeReviewResult } from "@ceh/factory-artifacts";
import { LedgerRecorder, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { expect } from "vitest";
import { approved } from "../src/approval.ts";
import { changeFileReader } from "../src/git.ts";
import { plan } from "../src/plan.ts";
import { buildTask, codeFor, currentWorkItem, testsFor, type BuildHarness } from "./build-harness.ts";
import type { FakeBuildStep } from "./fake-build-runner.ts";
import { createFakeRoleRunner, type FakeStep } from "./fake-role-runner.ts";
import { BOT, PLAN, planPaths, proposedWorkItem, type Fixture } from "./work-item-fixture.ts";

const TARGET = testTarget();

/** A plan of three: the fixture's two tasks and 2.1, which names no scenario. */
export const TASKS3_MD = ["# Tasks", "", "## 1. Import", "", "- [ ] 1.1 Parse the lookups", "- [ ] 1.2 Parse the books", "", "## 2. Report", "", "- [ ] 2.1 Report the import", ""].join("\n");
export const T21 = { id: "2.1", title: "Report the import", dependsOn: ["1.2"], files: ["app/domain/src/report.ts"], scenarios: [] as string[], tests: ["app/domain/test/report.test.ts"] };
export const PLAN3 = { tasks: [...PLAN.tasks, T21] };

export type Finding = CodeReviewResult["findings"][number];

export const finding = (severity: Finding["severity"], task: string | null, kind: Finding["kind"] = "code", summary = `A ${severity} problem in ${task ?? "no task"}.`): Finding => ({
  severity,
  location: `app/domain/src/${task === "1.1" ? "lookups" : task === "1.2" ? "books" : "report"}.ts:3`,
  summary,
  task,
  kind,
});
export const reviewed = (verdict: CodeReviewResult["verdict"], findings: Finding[] = []): FakeStep => ({ result: { verdict, findings } });
export const APPROVE = reviewed("approve");

/** The test author's and the implementer's builds of a plan task. */
export const buildsOf = (task: { files: readonly string[]; tests: readonly string[]; scenarios: readonly string[]; title: string }): FakeBuildStep[] => [
  testsFor(task.tests[0] ?? "", task.files[0] ?? "", task.scenarios[0] ?? task.title),
  codeFor(task.files[0] ?? ""),
];

/** A small change planned with PLAN3, every task built and ticked: the work item is `build`, ready for Review. */
export async function builtWorkItem(f: Fixture, builds: BuildHarness): Promise<WorkItemRow> {
  const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
  const routed = await approved({ ...ctx, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, await proposedWorkItem(f, "small"));
  if (routed.kind !== "advance") throw new Error("approved did not advance");
  const planner = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [{ files: { "tasks.md": TASKS3_MD }, result: PLAN3 }]);
  const planned = await plan({ ...ctx, runRole: planner.runRole, planner: await loadRole("planner", TARGET), planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT }, routed.workItem);
  if (planned.kind !== "advance") throw new Error("plan did not advance");
  const h = builds.create(PLAN3.tasks.flatMap(buildsOf));
  for (const task of PLAN3.tasks) expect((await buildTask(f, h, task.id)).at(-1)?.kind).toBe("done");
  return currentWorkItem(f);
}
