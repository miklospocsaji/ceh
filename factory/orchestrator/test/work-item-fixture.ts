/**
 * Test helper for the handlers after Proposal: a temp bare remote with the repository's
 * openspec layout, a local clone, a FakeForge on that remote, the real local ledger, and a work
 * item whose valid proposal (with the given `x-complexity`) is pushed to its branch.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InterimForm } from "@ceh/factory-artifacts";
import { FakeForge } from "@ceh/factory-forge/testing";
import { closeApproval, closeAttempt, LedgerRecorder, migrate, openApproval, openAttempt, setWorkItemState, type WorkItemRow } from "@ceh/factory-ledger";
import { createTestDatabase, type TestDatabase } from "@ceh/factory-ledger/testing";
import { loadRole, type PlanPaths } from "@ceh/factory-roles";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { approved } from "../src/approval.ts";
import { changeFileReader, type GitIdentity } from "../src/git.ts";
import { intake } from "../src/intake.ts";
import { plan } from "../src/plan.ts";
import { proposal } from "../src/proposal.ts";
import { FsStore } from "../../worker/src/store.ts";
import { DESIGN_CHECK_ROLE, type ArtifactStore } from "../src/build-io.ts";
import { CHANGE_FILES, createFakeRoleRunner, validResult, type FakeStep } from "./fake-role-runner.ts";
import { testTarget } from "@ceh/factory-target/testing";
import { mainSpec, requirement } from "./spec-text.ts";

const TARGET = testTarget();

export const CHANGE_ID = "add-import-kindle-vocab-db";
export const CHANGE = `openspec/changes/${CHANGE_ID}`;
export const ISSUE = { number: 12, title: "Import Kindle vocab.db", body: "Import the lookups and books from the Kindle's vocab.db." };

/** The App's bot user, as the worker commits as it. */
export const BOT: GitIdentity = { name: "ceh-app[bot]", email: "123456+ceh-app[bot]@users.noreply.github.com" };

/** A delta spec with two scenarios, so a plan can split them over two tasks. */
export const SPEC = [
  "## ADDED Requirements",
  "",
  "### Requirement: Lookups are imported",
  "The importer SHALL import every lookup in a Kindle vocab.db.",
  "",
  "#### Scenario: Lookups are imported",
  "- **WHEN** the owner uploads a vocab.db",
  "- **THEN** every lookup in it is stored",
  "",
  "### Requirement: Books are imported",
  "The importer SHALL import the book of every lookup.",
  "",
  "#### Scenario: Books are imported",
  "- **WHEN** the owner uploads a vocab.db",
  "- **THEN** every book with a lookup is stored",
  "",
].join("\n");

export const metadata = (complexity: string): string => `schema: spec-driven\ncreated: 2026-11-01\nx-complexity: ${complexity}\n`;

export interface Fixture {
  db: TestDatabase;
  forge: FakeForge;
  root: string;
  remote: string;
  repo: string;
  home: string;
  /** The artifact store Design writes its checks' inputs to. */
  store: ArtifactStore;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
}

function write(dir: string, file: string, content: string): void {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), content);
}

/** Registers the hooks; the returned object's fields are set once `beforeEach` has run. */
export function useWorkItemFixture(label: string): Fixture {
  const f = {} as Fixture;

  beforeAll(async () => {
    f.db = await createTestDatabase(label);
    await migrate(f.db.pool);
    return () => f.db.close();
  });

  beforeEach(() => {
    // Keep the owner's and the system's git config (signing, hooks, identity) out of the tests.
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

    f.root = realpathSync(mkdtempSync(join(tmpdir(), `factory-${label}-`)));
    f.remote = join(f.root, "remote.git");
    f.repo = join(f.root, "repo");
    f.home = join(f.root, "factory-home");
    f.store = new FsStore(join(f.root, "store"));

    git(f.root, "init", "--bare", "-b", "master", f.remote);
    const seed = join(f.root, "seed");
    git(f.root, "clone", f.remote, seed);
    write(seed, "README.md", "# vocab\n");
    write(seed, "openspec/config.yaml", "schema: spec-driven\n");
    write(seed, "openspec/specs/vocab-import/spec.md", mainSpec("vocab-import", [requirement("Imports are listed")]));
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "initial");
    git(seed, "push", "origin", "master");
    git(f.root, "clone", f.remote, f.repo);

    f.forge = new FakeForge({ remote: f.remote, issues: [ISSUE] });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    rmSync(f.root, { recursive: true, force: true });
    await f.db.pool.query("TRUNCATE work_items, attempts, messages, events, approvals, tasks CASCADE");
  });

  return f;
}

/** The proposal author's step for a valid change of the given complexity. */
export function proposalStep(complexity: string): FakeStep {
  return {
    files: { "proposal.md": CHANGE_FILES.proposal, ".openspec.yaml": metadata(complexity), "specs/vocab-import/spec.md": SPEC },
    result: { ...validResult(CHANGE_ID), complexity: ["small", "medium", "large"].includes(complexity) ? complexity : "small" },
  };
}

/** Intake and a valid proposal of the given complexity: the work item is awaiting-proposal-approval. */
export async function proposedWorkItem(f: Fixture, complexity: string): Promise<WorkItemRow> {
  const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
  const created = await intake(ctx, { issueNumber: ISSUE.number });
  if (created.kind !== "advance") throw new Error(`intake did not advance: ${JSON.stringify(created)}`);
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [proposalStep(complexity)]);
  const proposed = await proposal(
    { ...ctx, runRole: fake.runRole, role: await loadRole("proposal-author", TARGET), repo: f.repo, home: f.home, committer: BOT },
    created.workItem,
  );
  if (proposed.kind !== "advance") throw new Error(`proposal did not advance: ${JSON.stringify(proposed)}`);
  return proposed.workItem;
}

export const remoteHead = (f: Fixture, branch = CHANGE_ID): string => git(f.remote, "rev-parse", `refs/heads/${branch}`);

/** The files one commit on the remote changed. */
export const changedFiles = (f: Fixture, commit: string): string[] =>
  git(f.remote, "diff-tree", "--no-commit-id", "--name-only", "-r", commit).split("\n").filter((line) => line !== "").sort();

/** `author name|author email|committer name|committer email` of a commit on the remote. */
export const identityOf = (f: Fixture, commit: string): string => git(f.remote, "log", "-1", "--format=%an|%ae|%cn|%ce", commit);

/** A two-task plan for the fixture's change, and its tasks.md. */
export const TASKS_MD = ["# Tasks", "", "## 1. Import", "", "- [ ] 1.1 Parse the lookups", "- [ ] 1.2 Parse the books", ""].join("\n");
export const PLAN = {
  tasks: [
    {
      id: "1.1",
      title: "Parse the lookups",
      dependsOn: [],
      files: ["app/domain/src/lookups.ts"],
      scenarios: ["Lookups are imported"],
      tests: ["app/domain/test/lookups.test.ts"],
    },
    {
      id: "1.2",
      title: "Parse the books",
      dependsOn: ["1.1"],
      files: ["app/domain/src/books.ts"],
      scenarios: ["Books are imported"],
      tests: ["app/domain/test/books.test.ts"],
    },
  ],
};

/** The planner's step for a plan and its tasks.md. */
export const planStep = (tasksMd = TASKS_MD, result: unknown = PLAN): FakeStep => ({ files: { "tasks.md": tasksMd }, result });

/**
 * A `small` change through Approved and Plan: the work item is in `build`, with PLAN's tasks in the
 * ledger. With `forms`, the ledger holds an accepted design with them, and its passed check, before the plan.
 */
export async function plannedWorkItem(f: Fixture, planner: FakeStep = planStep(), forms: readonly InterimForm[] = []): Promise<WorkItemRow> {
  const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
  const routed = await approved({ ...ctx, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, await proposedWorkItem(f, "small"));
  if (routed.kind !== "advance") throw new Error(`approved did not advance: ${JSON.stringify(routed)}`);
  if (forms.length > 0) {
    const design = await openAttempt(f.db.pool, { workItemId: routed.workItem.id, state: "design", role: "architect" });
    await closeAttempt(f.db.pool, design.id, { outcome: "succeeded", result: { summary: "Browse words.", contracts: forms.map((form) => form.file), adrNeeded: [], openQuestions: [], interimForms: forms } });
    const check = await openAttempt(f.db.pool, { workItemId: routed.workItem.id, state: "design", role: DESIGN_CHECK_ROLE });
    await closeAttempt(f.db.pool, check.id, { outcome: "succeeded" });
  }
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [planner]);
  const planned = await plan(
    { ...ctx, runRole: fake.runRole, planner: await loadRole("planner", TARGET), planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT },
    routed.workItem,
  );
  if (planned.kind !== "advance") throw new Error(`plan did not advance: ${JSON.stringify(planned)}`);
  return planned.workItem;
}

/** A contract with an interim form, which task 1.1 of `finishingWorkItem` finishes. */
export const CONTRACT = "app/contracts/src/browse.ts";
export const FORM: InterimForm = { id: "I1", file: CONTRACT, interim: "`Translated` may be undefined", final: "`Translated` is a boolean", waitsFor: "`listWords` returns it" };
export const FINAL_CONTRACT = "export type Translated = boolean;\n";

/** `plannedWorkItem` whose task 1.1 finishes `form`; the default branch holds CONTRACT, still interim. */
export async function finishingWorkItem(f: Fixture, form: InterimForm = FORM): Promise<WorkItemRow> {
  const seed = join(f.root, "seed");
  write(seed, CONTRACT, "export type Translated = boolean | undefined;\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-m", "contracts");
  git(seed, "push", "origin", "master");
  git(f.repo, "pull", "--quiet", "origin", "master");
  const tasks = PLAN.tasks.map((task) => (task.id === "1.1" ? { ...task, files: [...task.files, form.file], finishes: [form.id] } : task));
  return plannedWorkItem(f, planStep(TASKS_MD, { tasks }), [form]);
}

/** Nine tasks for the fixture's change, whose first is PLAN's, and their tasks.md. */
export const NINE_TASKS = {
  tasks: Array.from({ length: 9 }, (_, index) => {
    const [first, second] = PLAN.tasks;
    const n = index + 1;
    if (n === 1) return first;
    return { ...second, id: `1.${String(n)}`, title: `Parse part ${String(n)}`, files: [`app/domain/src/part${String(n)}.ts`], tests: [`app/domain/test/part${String(n)}.test.ts`] };
  }),
};
export const NINE_TASKS_MD = ["# Tasks", "", "## 1. Import", "", ...NINE_TASKS.tasks.map((task) => `- [ ] ${task?.id ?? ""} ${task?.title ?? ""}`), ""].join("\n");

/**
 * A `large` change in `build` with NINE_TASKS, none done, as one from before the design check
 * (add-interim-contracts): its approved design changed CONTRACT, the architect's result names it and
 * has no `interimForms`, and the ledger has no event of the design and no check.
 */
export async function uncheckedDesignWorkItem(f: Fixture): Promise<WorkItemRow> {
  const ctx = { db: f.db.pool, forge: f.forge, target: TARGET };
  const routed = await approved({ ...ctx, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, await proposedWorkItem(f, "large"));
  if (routed.kind !== "advance") throw new Error(`approved did not advance: ${JSON.stringify(routed)}`);
  const { id } = routed.workItem;
  await setWorkItemState(f.db.pool, id, "design", { from: routed.workItem.state });
  const attempt = await openAttempt(f.db.pool, { workItemId: id, state: "design", role: "architect" });
  const clone = join(f.root, "old-design");
  git(f.root, "clone", "--quiet", "--branch", CHANGE_ID, f.remote, clone);
  write(clone, `${CHANGE}/design.md`, "# Design\n\n## Contracts\n\n`Translated` becomes a required field.\n");
  write(clone, CONTRACT, FINAL_CONTRACT);
  git(clone, "add", "-A");
  git(clone, "commit", "-m", `feat(${CHANGE_ID}): design the change and its contracts`);
  git(clone, "push", "--quiet", "origin", CHANGE_ID);
  await closeAttempt(f.db.pool, attempt.id, { outcome: "succeeded", result: { summary: "Browse words.", contracts: [CONTRACT], adrNeeded: [], openQuestions: [] } });
  const awaiting = await setWorkItemState(f.db.pool, id, "awaiting-design-approval", { from: "design" });
  await openApproval(f.db.pool, { workItemId: id, taskToken: "old-design-token", kind: "design" });
  await closeApproval(f.db.pool, id, TARGET.owner, "approved");

  // The worktree of the proposal does not hold the design: each cloud task has a home of its own.
  rmSync(f.home, { recursive: true, force: true });
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), [planStep(NINE_TASKS_MD, NINE_TASKS)]);
  const planned = await plan({ ...ctx, runRole: fake.runRole, planner: await loadRole("planner", TARGET), planPaths: await planPaths(), repo: f.repo, home: f.home, committer: BOT }, awaiting);
  if (planned.kind !== "advance") throw new Error(`plan did not advance: ${JSON.stringify(planned)}`);
  return planned.workItem;
}

/** The plan paths from the build roles' configs. */
export async function planPaths(): Promise<PlanPaths> {
  return { implementer: (await loadRole("implementer", TARGET)).writable, testAuthor: (await loadRole("test-author", TARGET)).writable };
}

/** The subjects of the commits on the remote branch after `since`, oldest first. */
export const subjectsSince = (f: Fixture, since: string, branch = CHANGE_ID): string[] =>
  git(f.remote, "log", "--reverse", "--format=%s", `${since}..refs/heads/${branch}`).split("\n").filter((line) => line !== "");
