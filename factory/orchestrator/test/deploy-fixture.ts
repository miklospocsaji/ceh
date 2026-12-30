/**
 * Test helper for the test deploy's states (add-test-deploy): on the work-item fixture's bare
 * remote and ledger, work items whose change branch holds one commit and whose latest review
 * approved that head, as OpenPullRequest leaves them; a fake Step Functions client for the task
 * tokens; and an FsStore.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closeAttempt, createWorkItem, openAttempt, type WorkItemRow } from "@ceh/factory-ledger";
import { testTarget } from "@ceh/factory-target/testing";
import { afterEach, beforeEach } from "vitest";
import { FsStore } from "../../worker/src/store.ts";
import type { TaskTokens } from "../src/approval.ts";
import { reviewCommitKey, reviewPrefix } from "../src/review.ts";
import { git, useWorkItemFixture, type Fixture } from "./work-item-fixture.ts";

export const TARGET = testTarget();
/** The test branch the target names. */
export const TEST_BRANCH = TARGET.environments.test.branch;

/** SendTaskSuccess and SendTaskFailure, kept; a token can be made to fail as Step Functions does for a dead one. */
export class FakeTaskTokens implements TaskTokens {
  readonly successes: { taskToken: string; output: string }[] = [];
  readonly failures: { taskToken: string; error: string; cause: string }[] = [];
  readonly errors = new Map<string, Error>();

  succeed(taskToken: string, output: string): Promise<void> {
    const error = this.errors.get(taskToken);
    if (error !== undefined) return Promise.reject(error);
    this.successes.push({ taskToken, output });
    return Promise.resolve();
  }

  fail(taskToken: string, error: string, cause: string): Promise<void> {
    this.failures.push({ taskToken, error, cause });
    return Promise.resolve();
  }
}

export interface DeployFixture extends Fixture {
  store: FsStore;
  tokens: FakeTaskTokens;
}

/** The work-item fixture, issues #40 to #42, a store and the fake tokens. */
export function useDeployFixture(label: string): DeployFixture {
  const f = useWorkItemFixture(label) as DeployFixture;
  let storeRoot: string;
  beforeEach(() => {
    for (const number of [40, 41, 42]) f.forge.addIssue({ number, title: `Issue ${String(number)}` });
    storeRoot = mkdtempSync(join(tmpdir(), "factory-deploy-store-"));
    f.store = new FsStore(storeRoot);
    f.tokens = new FakeTaskTokens();
  });
  afterEach(() => {
    rmSync(storeRoot, { recursive: true, force: true });
  });
  return f;
}

export const changeIdOf = (issueNumber: number): string => `add-thing-${String(issueNumber)}`;

/**
 * Pushes a change branch for the issue: the default branch plus one commit that adds `file`.
 * Returns the branch head.
 */
export function pushChange(f: Fixture, issueNumber: number, file = `app/domain/src/thing-${String(issueNumber)}.ts`, content = `export const thing = ${String(issueNumber)};\n`): string {
  const branch = changeIdOf(issueNumber);
  const clone = mkdtempSync(join(f.root, `change-${String(issueNumber)}-`));
  git(f.root, "clone", "--quiet", f.remote, clone);
  const exists = git(clone, "ls-remote", "--heads", "origin", branch) !== "";
  git(clone, "checkout", "--quiet", "-B", branch, exists ? `origin/${branch}` : "origin/master");
  mkdirSync(dirname(join(clone, file)), { recursive: true });
  writeFileSync(join(clone, file), content);
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", `change of #${String(issueNumber)}`);
  git(clone, "push", "--quiet", "origin", branch);
  return git(clone, "rev-parse", "HEAD");
}

/** Pushes a commit to the default branch, as a merge of something else would. Returns its head. */
export function pushDefault(f: Fixture, file: string, content: string): string {
  const clone = mkdtempSync(join(f.root, "master-"));
  git(f.root, "clone", "--quiet", "--branch", "master", f.remote, clone);
  mkdirSync(dirname(join(clone, file)), { recursive: true });
  writeFileSync(join(clone, file), content);
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", `master: ${file}`);
  git(clone, "push", "--quiet", "origin", "master");
  return git(clone, "rev-parse", "HEAD");
}

/** Records an approving review of `head`, with its `commit.txt`, as Review leaves it. */
export async function approveHead(f: DeployFixture, item: WorkItemRow, head: string): Promise<void> {
  const reviews = await f.db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM attempts WHERE work_item_id = $1 AND role = 'reviewer'", [item.id]);
  const prefix = reviewPrefix(item.changeId, (reviews.rows[0]?.n ?? 0) + 1);
  const attempt = await openAttempt(f.db.pool, { workItemId: item.id, state: "review", role: "reviewer", storePrefix: prefix });
  await f.store.put(reviewCommitKey(prefix), `${head}\n`);
  await closeAttempt(f.db.pool, attempt.id, { outcome: "succeeded", result: { verdict: "approve", findings: [] } });
}

/** The scenarios of the delta spec `reviewedWorkItem` pushes, in order. */
export const CHANGE_SCENARIOS = ["Thing is shown", "Thing is listed", "Thing is renamed on mobile"];

/** What a reviewed change holds beside its proposal and code. */
export interface ChangeOptions {
  /** The scenario titles of the delta spec's requirements, one list per requirement; CHANGE_SCENARIOS unless given. */
  requirements?: readonly (readonly string[])[];
  /** Further files of the change, such as the tests that name its scenarios. */
  files?: Readonly<Record<string, string>>;
}

/** Pushes the change's `proposal.md` and one delta spec, as the planner's branch holds them. Returns the head. */
export function pushChangeFolder(f: Fixture, issueNumber: number, options: ChangeOptions = {}): string {
  const folder = `openspec/changes/${changeIdOf(issueNumber)}`;
  pushChange(f, issueNumber, `${folder}/proposal.md`, `# Proposal\n\nShow the thing of #${String(issueNumber)}.\n`);
  for (const [file, content] of Object.entries(options.files ?? {})) pushChange(f, issueNumber, file, content);
  const spec = [
    "## Purpose",
    "The things of the app, which its user sees, lists and renames.",
    "",
    "## ADDED Requirements",
    "",
    ...(options.requirements ?? [CHANGE_SCENARIOS]).flatMap((titles, index) => [
      `### Requirement: Things are shown${index === 0 ? "" : ` ${String(index + 1)}`}`,
      "The app SHALL show the thing.",
      "",
      ...titles.flatMap((title) => [`#### Scenario: ${title}`, "- **WHEN** the user opens the app", "- **THEN** the thing is there", ""]),
    ]),
  ].join("\n");
  return pushChange(f, issueNumber, `${folder}/specs/things/spec.md`, spec);
}

/** A work item of the issue in `state`, its change pushed and its head approved by Review. */
export async function reviewedWorkItem(f: DeployFixture, issueNumber: number, state = "pr-open", change: ChangeOptions = {}): Promise<WorkItemRow> {
  pushChange(f, issueNumber);
  const head = pushChangeFolder(f, issueNumber, change);
  const changeId = changeIdOf(issueNumber);
  const item = await createWorkItem(f.db.pool, { repository: TARGET.repository, issueNumber, changeId, branch: changeId, state });
  await approveHead(f, item, head);
  return item;
}
