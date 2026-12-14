/**
 * Archive (add-acceptance-release, decision 11): the first Release state. The accepted change is
 * archived on its branch by the factory's pinned OpenSpec, as the App's bot, so the default branch
 * never holds a released change that is still active.
 *
 * 1. Accept only a `releasing` work item that holds `test` (the release lock, decision 6).
 * 2. The change branch's head must be the commit the approving review read, which QA tested. If
 *    the head is that commit's archive commit, the archive is done (a repeat). Otherwise the owner
 *    pushed after acceptance: escalate, and `/resume` reviews the new head.
 * 3. In a worktree of the branch at that head: refuse a `tasks.md` with an unticked task, since
 *    `openspec archive --yes` archives it anyway, and a target that pins another OpenSpec.
 * 4. `openspec archive <change-id> --yes` with `TZ=UTC` (the folder's date is the archive's UTC
 *    date), `NO_COLOR=1`, `OPENSPEC_TELEMETRY=0` and stdin closed. A non-zero exit changes nothing
 *    and escalates, quoting the end of its error output.
 * 5. Commit `chore(<change-id>): archive the change` as the bot and push it, never forced.
 *
 * Every escalation pushes nothing and frees `test`.
 *
 * A pull request the factory merged already is done. One merged by hand is archived in a follow-up
 * pull request instead (decision 18): `archive-<change-id>` from the default branch's head, with
 * the archive commit, force-pushed, and a pull request "Archive `<change-id>`" with `Refs #<n>`; an
 * open or merged follow-up is reused, and a default branch with no active folder needs none.
 */
import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { WorkItemRow } from "@ceh/factory-ledger";
import { NotApplicable, type TaskTokens } from "./approval.ts";
import type { ArtifactStore } from "./build-io.ts";
import { escalateWith } from "./escalation.ts";
import { fence } from "./evidence.ts";
import { FACTORY_GIT_IDENTITY, type GitIdentity } from "./git.ts";
import type { HandlerContext, Transition } from "./handler.ts";
import { approvedHead, requireHolder } from "./prepare-test.ts";
import { followUpBranch, releasePullRequest } from "./release-pull-request.ts";
import { recordReleaseStep } from "./release-step.ts";

export const RELEASING = "releasing";

/** The factory's pinned OpenSpec, never one from the target's worktree. */
const OPENSPEC = resolve(import.meta.dirname, "../../../node_modules/.bin/openspec");
const OPENSPEC_PACKAGE = resolve(import.meta.dirname, "../../../node_modules/@fission-ai/openspec/package.json");
/** How much of OpenSpec's error output an escalation quotes: its end. */
const OUTPUT_LIMIT = 4 * 1024;

export interface ArchiveContext extends HandlerContext {
  store: ArtifactStore;
  /** For freeing `test` when the work item escalates. */
  taskTokens: TaskTokens;
  /** A fresh clone of the target's repository, whose `origin` is the forge. */
  repo: string;
  /** The task's home, where the archive's worktree goes. */
  home: string;
  /** The archive commit's author and committer: the App's bot. */
  committer?: GitIdentity;
  /** The OpenSpec binary; the factory's pinned one unless a test gives another. */
  openspec?: string;
}

/** The archive commit's subject. */
export function archiveSubject(changeId: string): string {
  return `chore(${changeId}): archive the change`;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, cwd);
  return stdout.trim();
}

export async function archive(ctx: ArchiveContext, item: WorkItemRow): Promise<Transition> {
  if (item.state !== RELEASING) throw new NotApplicable(`work item ${item.changeId} is ${item.state}, not releasing`);
  await requireHolder(ctx, item);
  await recordReleaseStep(ctx.db, item, { step: "archive" });
  const release = await releasePullRequest(ctx, ctx.repo, item);
  if (release.kind === "factory-merged") return { kind: "advance", workItem: item };
  if (release.kind === "hand-merged") {
    if (release.followUp !== undefined || !release.active) return { kind: "advance", workItem: item };
    return archiveFollowUp(ctx, item, release.pr.number);
  }

  await git(ctx.repo, "fetch", "--quiet", "origin", `+refs/heads/${item.branch}:refs/remotes/origin/${item.branch}`);
  const head = await git(ctx.repo, "rev-parse", `refs/remotes/origin/${item.branch}`);
  const accepted = await approvedHead(ctx, item);
  if (accepted === undefined) throw new NotApplicable(`work item ${item.changeId} has no approving review, so nothing was accepted`);
  if (head !== accepted) {
    if (await isArchiveCommit(ctx.repo, head, item.changeId, accepted)) return { kind: "advance", workItem: item };
    return escalateWith(
      ctx,
      item,
      [
        `The factory did not release \`${item.changeId}\`: the branch \`${item.branch}\` moved after acceptance. Its head is ${head.slice(0, 7)}, and the accepted commit, the one QA tested and Review approved, is ${accepted.slice(0, 7)}.`,
        "Nothing was archived or merged, and `test` is free for the next work item. Reply `/resume` to have the new head reviewed; it is then deployed to `test` and tested again before you accept it.",
      ].join("\n\n"),
      `the branch moved after acceptance: ${head.slice(0, 7)} is not ${accepted.slice(0, 7)}`,
    );
  }

  const worktree = join(ctx.home, "archive");
  await rm(worktree, { recursive: true, force: true });
  await git(ctx.repo, "worktree", "prune");
  await git(ctx.repo, "worktree", "add", "--quiet", "-B", item.branch, worktree, accepted);
  const refused = await archiveIn(ctx, item, worktree);
  if (refused !== undefined) return escalateWith(ctx, item, refusedBody(item, refused), refused.reason);
  await ctx.forge.pushBranch({ worktree, branch: item.branch });
  return { kind: "advance", workItem: item };
}

/** Archives a hand-merged change on `archive-<change-id>` from the default branch's head, and opens its pull request. */
async function archiveFollowUp(ctx: ArchiveContext, item: WorkItemRow, merged: number): Promise<Transition> {
  const branch = followUpBranch(item.changeId);
  const { defaultBranch } = ctx.target;
  const worktree = join(ctx.home, "archive");
  await rm(worktree, { recursive: true, force: true });
  await git(ctx.repo, "worktree", "prune");
  await git(ctx.repo, "worktree", "add", "--quiet", "-B", branch, worktree, `refs/remotes/origin/${defaultBranch}`);
  const refused = await archiveIn(ctx, item, worktree);
  if (refused !== undefined) {
    const body = [
      `The factory did not finish releasing \`${item.changeId}\`: pull request #${String(merged)} was merged by hand, and the factory could not archive the change on \`${defaultBranch}\`.`,
      refused.body,
      `Nothing was pushed or deployed, and \`test\` is free for the next work item. Archive the change on \`${defaultBranch}\` by hand, or fix it there, then reply \`/resume\` to deploy it to production.`,
    ].join("\n\n");
    return escalateWith(ctx, item, body, refused.reason);
  }
  // The factory's own branch: a stale one from a crashed attempt is replaced.
  await ctx.forge.pushCommit({ worktree, commit: await git(worktree, "rev-parse", "HEAD"), branch });
  await ctx.forge.openPullRequest({
    head: branch,
    base: defaultBranch,
    title: `Archive \`${item.changeId}\``,
    body: [
      `Refs #${String(item.issueNumber)}`,
      `Pull request #${String(merged)} of \`${item.changeId}\` was merged by hand, so this archives the change on \`${defaultBranch}\`: its folder moves to \`openspec/changes/archive/\`, and its deltas are merged into \`openspec/specs/\`. The factory merges it once the target's checks pass, then deploys \`${defaultBranch}\` to production.`,
    ].join("\n\n"),
  });
  return { kind: "advance", workItem: item };
}

/** Why the archive was refused, for the comment and the escalation's reason. */
export interface Refusal {
  reason: string;
  body: string;
}

/**
 * Archives the change in the worktree, at the commit it has checked out, and commits it as the
 * bot. Nothing is pushed. Returns why it was refused, with the worktree unchanged.
 */
export async function archiveIn(ctx: Pick<ArchiveContext, "committer" | "openspec">, item: WorkItemRow, worktree: string): Promise<Refusal | undefined> {
  const folder = join(worktree, "openspec", "changes", item.changeId);
  const unticked = uncheckedTasks(await readIfExists(join(folder, "tasks.md")));
  if (unticked.length > 0) {
    return {
      reason: `${String(unticked.length)} unticked task${unticked.length === 1 ? "" : "s"} in tasks.md`,
      body: [`Its \`tasks.md\` has unticked tasks, and a change is archived only when every task is done:`, unticked.map((task) => `- ${task}`).join("\n")].join("\n\n"),
    };
  }
  const ours = await factoryOpenSpecVersion();
  const theirs = targetOpenSpecPin(await readIfExists(join(worktree, "package.json")));
  if (theirs !== undefined && theirs !== ours) {
    return {
      reason: `the target pins OpenSpec ${theirs}, the factory ${ours}`,
      body: `The target's \`package.json\` pins \`@fission-ai/openspec\` ${theirs}, and the factory archives with ${ours}. An archive by another version may merge the deltas differently, so pin the same version in both.`,
    };
  }
  const result = await exec(ctx.openspec ?? OPENSPEC, ["archive", item.changeId, "--yes"], worktree, { TZ: "UTC", NO_COLOR: "1", OPENSPEC_TELEMETRY: "0" }, false);
  if (result.code !== 0) {
    await git(worktree, "reset", "--quiet", "--hard");
    await git(worktree, "clean", "--quiet", "-fd");
    const output = tail(result.stderr.trim() === "" ? result.stdout : result.stderr);
    return {
      reason: `openspec archive exited ${String(result.code)}`,
      body: [`OpenSpec refused to archive it (\`openspec archive ${item.changeId} --yes\` exited ${String(result.code)}), and changed nothing. The end of its output:`, fence(output)].join("\n\n"),
    };
  }
  const identity = ctx.committer ?? FACTORY_GIT_IDENTITY;
  await git(worktree, "add", "-A", "openspec");
  await git(worktree, "-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit", "--quiet", "--message", archiveSubject(item.changeId));
  return undefined;
}

function refusedBody(item: WorkItemRow, refusal: Refusal): string {
  return [
    `The factory did not release \`${item.changeId}\`: it could not archive the change.`,
    refusal.body,
    `Nothing was pushed or merged, and \`test\` is free for the next work item. Fix the change folder on \`${item.branch}\`, then reply \`/resume\`: the new head is reviewed and tested again before you accept it.`,
  ].join("\n\n");
}

/** Whether `commit` is the bot's archive commit of the change on top of `parent`. */
export async function isArchiveCommit(repo: string, commit: string, changeId: string, parent?: string): Promise<boolean> {
  const subject = await git(repo, "log", "-1", "--format=%s", commit);
  if (subject !== archiveSubject(changeId)) return false;
  if (parent === undefined) return true;
  const parents = (await git(repo, "log", "-1", "--format=%P", commit)).split(" ");
  return parents.length === 1 && parents[0] === parent;
}

/** The unticked tasks of a `tasks.md`, as their lines read after the box. */
export function uncheckedTasks(tasks: string | undefined): string[] {
  if (tasks === undefined) return [];
  return [...tasks.matchAll(/^\s*- \[ \] (.+)$/gm)].map((match) => (match[1] ?? "").trim());
}

/** The `@fission-ai/openspec` version a `package.json` pins, if it names one. */
export function targetOpenSpecPin(packageJson: string | undefined): string | undefined {
  if (packageJson === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  for (const field of ["dependencies", "devDependencies"]) {
    const deps: unknown = (parsed as Record<string, unknown>)[field];
    if (typeof deps !== "object" || deps === null) continue;
    const version: unknown = (deps as Record<string, unknown>)["@fission-ai/openspec"];
    if (typeof version === "string") return version;
  }
  return undefined;
}

async function factoryOpenSpecVersion(): Promise<string> {
  const parsed = JSON.parse(await readFile(OPENSPEC_PACKAGE, "utf8")) as { version?: unknown };
  if (typeof parsed.version !== "string") throw new Error("the factory's OpenSpec has no version");
  return parsed.version;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function tail(output: string): string {
  return output.length <= OUTPUT_LIMIT ? output : output.slice(-OUTPUT_LIMIT);
}

interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with stdin closed; rejects on a non-zero exit unless `check` is false. */
function exec(program: string, args: string[], cwd: string, env: Record<string, string> = {}, check = true): Promise<Exec> {
  return new Promise((done, failed) => {
    const child = spawn(program, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", failed);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout, stderr };
      if (check && result.code !== 0) failed(new Error(`${program} ${args.join(" ")} exited ${String(result.code)}: ${stderr.trim()}`));
      else done(result);
    });
  });
}
