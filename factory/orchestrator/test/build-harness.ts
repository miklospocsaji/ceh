/**
 * Test helper for the build loop: a `StepContext` on the work-item fixture with an FsStore, the
 * build roles and a fake classifier, a fake build runner on the same store, and a driver that
 * steps a task and runs the builds it asks for. Shared build steps for task 1.1 of `PLAN`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCheck } from "@ceh/factory-artifacts";
import { findWorkItemByIssue, LedgerRecorder, type WorkItemRow } from "@ceh/factory-ledger";
import { loadRole, type Role } from "@ceh/factory-roles";
import { afterEach, beforeAll, beforeEach } from "vitest";
import { FsStore } from "../../worker/src/store.ts";
import type { ArtifactStore } from "../src/build-io.ts";
import { design, type DesignContext } from "../src/design.ts";
import type { Transition } from "../src/handler.ts";
import type { ReviewContext } from "../src/review.ts";
import { step, type StepContext, type StepResult } from "../src/step.ts";
import { createFakeBuildRunner, type FakeBuildRunner, type FakeBuildStep } from "./fake-build-runner.ts";
import { createFakeRoleRunner, type FakeCall, type FakeStep } from "./fake-role-runner.ts";
import { BOT, CHANGE_ID, ISSUE, type Fixture } from "./work-item-fixture.ts";
import { testTarget } from "@ceh/factory-target/testing";

const REPOSITORY = "miklospocsaji/vocab";

const TARGET = testTarget();

export const TEST_FILE = "app/domain/test/lookups.test.ts";
export const SOURCE = "app/domain/src/lookups.ts";

/** Test author's build of a task: its test file and the stub of its new source file. */
export const testsFor = (test: string, source: string, scenario: string): FakeBuildStep => ({
  files: {
    [test]: `import { expect, it } from "vitest";\nimport { run } from "../src/${source.split("/").at(-1) ?? ""}";\n\nit("Scenario: ${scenario}", () => {\n  expect(run()).toEqual([]);\n});\n`,
    [source]: 'export function run(): never {\n  throw new Error("not implemented");\n}\n',
  },
});
/** Implementer's build of a task: its source file. */
export const codeFor = (source: string): FakeBuildStep => ({ files: { [source]: "export function run(): string[] {\n  return [];\n}\n" } });

export const TESTS = testsFor(TEST_FILE, SOURCE, "Lookups are imported");
export const CODE = codeFor(SOURCE);

/** A test that the red gate accepted as passing already, with its author's reason. */
export type Accepted = NonNullable<GateCheck["alreadyPassing"]>[number];
export const ACCEPTED: Accepted = { file: "app/domain/test/older.test.ts", name: "lookups > Scenario: Lookups are imported", scenario: "Lookups are imported", reason: "The older test covers the parser, which exists." };

/** A test author's build whose red gate passed and accepted `accepted`. */
export const accepting = (build: FakeBuildStep, ...accepted: Accepted[]): FakeBuildStep => ({ ...build, checks: [{ name: "red", passed: true, exitCode: null, durationMs: 1, alreadyPassing: accepted }] });

export const classified = (kind: string, evidence: string): FakeStep => ({ result: { kind, evidence } });

export interface Harness {
  ctx: StepContext;
  build: FakeBuildRunner;
  /** The classifier's calls. */
  classifierCalls: FakeCall[];
}

/** A Review context on the same fixture and store, with the reviewer and the classifier scripted in one fake runner. */
export interface ReviewHarness {
  ctx: ReviewContext;
  /** The reviewer's and the classifier's calls, in order. */
  calls: FakeCall[];
}

export interface BuildHarness {
  /** The FsStore of the current test. */
  store(): ArtifactStore;
  create(builds: FakeBuildStep[], classifications?: FakeStep[], overrides?: Partial<StepContext>): Harness;
  review(steps: FakeStep[], overrides?: Partial<ReviewContext>): ReviewHarness;
}

/** Registers the hooks; call it after `useWorkItemFixture`. */
export function useBuildHarness(f: Fixture): BuildHarness {
  let classifier: Role;
  let testAuthor: Role;
  let implementer: Role;
  let reviewer: Role;
  let root: string;
  let store: ArtifactStore;

  beforeAll(async () => {
    classifier = await loadRole("failure-classifier", TARGET);
    testAuthor = await loadRole("test-author", TARGET);
    implementer = await loadRole("implementer", TARGET);
    reviewer = await loadRole("reviewer", TARGET);
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "factory-build-store-"));
    store = new FsStore(root);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  return {
    store: () => store,
    create(builds, classifications = [], overrides = {}) {
      const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), classifications);
      const ctx: StepContext = {
        db: f.db.pool,
        target: TARGET,
        forge: f.forge,
        runRole: fake.runRole,
        classifier,
        testAuthor,
        implementer,
        store,
        cloneUrl: f.remote,
        repo: f.repo,
        home: f.home,
        committer: BOT,
        ...overrides,
      };
      return { ctx, build: createFakeBuildRunner(overrides.store ?? store, builds), classifierCalls: fake.calls };
    },
    review(steps, overrides = {}) {
      const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
      const ctx: ReviewContext = {
        db: f.db.pool,
        target: TARGET,
        forge: f.forge,
        runRole: fake.runRole,
        reviewer,
        classifier,
        store,
        repo: f.repo,
        home: f.home,
        committer: BOT,
        ...overrides,
      };
      return { ctx, calls: fake.calls };
    },
  };
}

export async function currentWorkItem(f: Fixture): Promise<WorkItemRow> {
  const workItem = await findWorkItemByIssue(f.db.pool, REPOSITORY, ISSUE.number);
  if (workItem === undefined) throw new Error("no work item");
  return workItem;
}

/** Step, then the build it asks for, until a step asks for none; at most `limit` steps. */
export async function buildTask(f: Fixture, h: Harness, taskId: string, limit = 12): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (let i = 0; i < limit; i += 1) {
    const result = await step(h.ctx, await currentWorkItem(f), taskId);
    results.push(result);
    if (result.kind !== "build") return results;
    await h.build.runBuild({ changeId: CHANGE_ID, taskId });
  }
  throw new Error(`task ${taskId} took more than ${String(limit)} steps`);
}

/** Design, with each check it asks for played on a fake build runner, until it moves the work item on; `runner` keeps the checks. */
export async function designWithChecks(f: Fixture, ctx: DesignContext, item: WorkItemRow, checks: FakeBuildStep[]): Promise<{ transition: Transition; runner: FakeBuildRunner }> {
  const runner = createFakeBuildRunner(ctx.store, checks);
  let transition = await design(ctx, item);
  while (transition.kind === "advance" && transition.route === "check-design") {
    await runner.runBuild({ design: true, issueNumber: item.issueNumber });
    transition = await design(ctx, await currentWorkItem(f));
  }
  return { transition, runner };
}
