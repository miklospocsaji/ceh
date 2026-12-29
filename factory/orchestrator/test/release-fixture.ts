/**
 * Test helper for Release (add-acceptance-release, section 6): on the deploy fixture, a work item
 * accepted by the owner. Its change branch holds a change folder OpenSpec archives (a proposal, a
 * delta spec and a ticked `tasks.md`), Review approved its head, it holds `test` and is
 * `releasing`, and its pull request is open.
 */
import { findWorkItemByIssue, type WorkItemRow } from "@ceh/factory-ledger";
import { acquireTestState } from "../src/acquire-test.ts";
import { approveHead, changeIdOf, pushChange, pushChangeFolder, TARGET, type DeployFixture } from "./deploy-fixture.ts";
import { delta, mainSpec, requirement, requirementText } from "./spec-text.ts";
import { git } from "./work-item-fixture.ts";

export const TICKED_TASKS = "## 1. Things\n\n- [x] 1.1 Show the thing\n- [x] 1.2 List the things\n";

/** The requirement that `overlongOnceArchived` makes too long. */
export const OVERLONG_REQUIREMENT = "Web app lists and creates trajectories";

/** Files of a change that passes its own strict check, and whose requirement has 512 characters once archived, as `vocab` #69's had. */
export function overlongOnceArchived(changeId: string): Record<string, string> {
  return {
    "openspec/specs/trajectories/spec.md": mainSpec("trajectories", [requirement(OVERLONG_REQUIREMENT, requirementText(408))]),
    [`openspec/changes/${changeId}/specs/trajectories/spec.md`]: delta("MODIFIED", [requirement(OVERLONG_REQUIREMENT, requirementText(512))]),
  };
}

export interface Accepted {
  workItem: WorkItemRow;
  /** The pull request's number. */
  pr: number;
  /** The head QA tested and Review approved. */
  head: string;
}

export interface AcceptedOptions {
  /** The change's `tasks.md`; ticked by default. */
  tasks?: string;
  /** More files of the change branch, by path, pushed before Review approves the head. */
  files?: Record<string, string>;
  /** Hold `test` (the default), or not. */
  holdTest?: boolean;
}

export async function acceptedWorkItem(f: DeployFixture, issueNumber: number, options: AcceptedOptions = {}): Promise<Accepted> {
  const changeId = changeIdOf(issueNumber);
  pushChange(f, issueNumber);
  pushChangeFolder(f, issueNumber);
  let head = pushChange(f, issueNumber, `openspec/changes/${changeId}/tasks.md`, options.tasks ?? TICKED_TASKS);
  for (const [path, content] of Object.entries(options.files ?? {})) head = pushChange(f, issueNumber, path, content);
  await f.db.pool.query(
    "INSERT INTO work_items (repository, issue_number, change_id, branch, state, execution_arn) VALUES ($1, $2, $3, $3, 'pr-open', $4)",
    [TARGET.repository, issueNumber, changeId, `arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-${String(issueNumber)}-a1b2c3`],
  );
  let workItem = await current(f, issueNumber);
  await approveHead(f, workItem, head);
  if (options.holdTest !== false) {
    await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, workItem, `token-${String(issueNumber)}`);
  }
  await f.db.pool.query("UPDATE work_items SET state = 'releasing' WHERE id = $1", [workItem.id]);
  workItem = await current(f, issueNumber);
  const pr = await f.forge.openPullRequest({ head: changeId, base: "master", title: `Add thing ${String(issueNumber)}`, body: "" });
  f.forge.comments.length = 0;
  f.tokens.successes.length = 0;
  return { workItem, pr: pr.number, head };
}

export async function current(f: DeployFixture, issueNumber: number): Promise<WorkItemRow> {
  const item = await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
  if (item === undefined) throw new Error(`no work item for #${String(issueNumber)}`);
  return item;
}

/** A fresh clone of the remote, as the worker makes one for each task. */
export function freshClone(f: DeployFixture, name: string): string {
  const dir = `${f.root}/${name}`;
  git(f.root, "clone", "--quiet", f.remote, dir);
  return dir;
}

/** The remote branch's head. */
export function remoteHead(f: DeployFixture, branch: string): string {
  return git(f.remote, "rev-parse", `refs/heads/${branch}`);
}

/** The paths of the remote branch's tree at its head. */
export function remoteFiles(f: DeployFixture, branch: string): string[] {
  return git(f.remote, "ls-tree", "-r", "--name-only", `refs/heads/${branch}`).split("\n");
}
