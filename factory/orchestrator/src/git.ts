/**
 * Git plumbing for work items: one worktree per change id outside the owner's checkout,
 * commits limited to the change folder, and pushes of the work item's branch.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

export interface GitIdentity {
  name: string;
  email: string;
}

/**
 * The author and committer of factory commits. `.invalid` can never be a real domain, so
 * GitHub never links these commits to someone's account. M2 swaps in the GitHub App's bot.
 */
export const FACTORY_GIT_IDENTITY: GitIdentity = { name: "ceh", email: "factory@ceh.invalid" };

export interface EnsureWorktreeOptions {
  /** The local clone the worktree is added to; its `origin` is the remote. */
  repo: string;
  changeId: string;
  /** The work item's branch, which already exists on the remote. */
  branch: string;
  /** The factory's home directory; defaults to `factoryHome()`. */
  home?: string;
}

export interface CommitChangeOptions {
  worktree: string;
  changeId: string;
  message: string;
  /** Defaults to `FACTORY_GIT_IDENTITY`. */
  identity?: GitIdentity;
}

export interface PushOptions {
  worktree: string;
  branch: string;
}

/** `$FACTORY_HOME`, or `~/.factory` when it is unset or empty. */
export function factoryHome(env: Record<string, string | undefined> = process.env): string {
  const home = env["FACTORY_HOME"];
  return home === undefined || home.trim() === "" ? join(homedir(), ".factory") : home;
}

/** `<home>/worktrees/<change-id>`. */
export function worktreePath(changeId: string, home: string = factoryHome()): string {
  return join(home, "worktrees", changeId);
}

/**
 * Creates the work item's worktree on its branch, at the remote's head, or returns the
 * existing one unchanged, uncommitted work included.
 */
export async function ensureWorktree(options: EnsureWorktreeOptions): Promise<string> {
  const { repo, changeId, branch, home = factoryHome() } = options;
  const path = worktreePath(changeId, home);
  if (await isWorktreeRoot(path)) return path;

  await git(repo, "fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  // Forget worktrees whose directories were deleted, so the path and branch can be reused.
  await git(repo, "worktree", "prune");
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "-B", branch, path, `origin/${branch}`);
  return path;
}

async function isWorktreeRoot(path: string): Promise<boolean> {
  const isDirectory = await stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!isDirectory) return false;
  const top = await git(path, "rev-parse", "--show-toplevel").catch(() => undefined);
  return top !== undefined && top === (await realpath(path));
}

/**
 * Moves an existing worktree to the remote branch's head, for a revision (add-approval-feedback):
 * the owner may have pushed edits since the factory's last commit. Leftovers of an earlier run in
 * the change folder are dropped; the head is the version the owner read.
 */
export async function resetToRemoteHead(worktree: string, branch: string, changeId: string): Promise<string> {
  await git(worktree, "fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  await git(worktree, "reset", "--hard", "--quiet", `origin/${branch}`);
  await git(worktree, "clean", "-fdq", "--", `openspec/changes/${changeId}`);
  return git(worktree, "rev-parse", "HEAD");
}

/** Puts the worktree back to `commit`, its branch included, with no other tracked or untracked file left; git-ignored files stay. */
export async function restoreWorktree(worktree: string, commit: string): Promise<void> {
  await git(worktree, "reset", "--hard", "--quiet", commit);
  await git(worktree, "clean", "-ffdq");
}

/** What differs between `commit` and the worktree: git's status letter (`A`, `M`, `D` or `T`) per path, an untracked file as `A`. */
export async function worktreeChanges(worktree: string, commit: string): Promise<{ status: string; path: string }[]> {
  const fields = (await git(worktree, "diff", "--name-status", "--no-renames", "-z", commit, "--")).split("\0");
  const tracked = fields.flatMap((status, i) => (i % 2 === 0 && status !== "" ? [{ status, path: fields[i + 1] ?? "" }] : []));
  const untracked = (await git(worktree, "ls-files", "-z", "--others", "--exclude-standard")).split("\0").filter((path) => path !== "");
  return [...tracked, ...untracked.map((path) => ({ status: "A", path }))];
}

/** A clone of the forge's repository at a branch's head, removed by `dispose`. */
export interface Checkout {
  worktree: string;
  /** The branch head the clone is at. */
  commit: string;
  dispose(): Promise<void>;
}

/**
 * A fresh clone of the repository at `branch`'s head, in a new directory under `parent`, for a
 * question session (add-approval-feedback): never the work item's worktree, so nothing a run
 * writes is disturbed, and nothing the session sees is uncommitted.
 */
export async function freshCheckout(forge: { clone(directory: string): Promise<void> }, branch: string, parent: string): Promise<Checkout> {
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "question-"));
  const dispose = () => rm(dir, { recursive: true, force: true });
  try {
    const worktree = join(dir, "repo");
    await forge.clone(worktree);
    await git(worktree, "checkout", "--quiet", "-B", branch, `origin/${branch}`);
    return { worktree: await realpath(worktree), commit: await git(worktree, "rev-parse", "HEAD"), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Commits the change folder, and nothing else, on the worktree's branch; returns the commit sha. */
export async function commitChange(options: CommitChangeOptions): Promise<string> {
  const { worktree, changeId, message, identity = FACTORY_GIT_IDENTITY } = options;
  const folder = `openspec/changes/${changeId}`;
  await git(worktree, "add", "--all", "--", folder);
  // With a pathspec, `commit` takes only those paths, whatever else is staged.
  await git(worktree, "-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit", "--message", message, "--", folder);
  return git(worktree, "rev-parse", "HEAD");
}

/** Pushes the branch to `origin`. */
export async function push(options: PushOptions): Promise<void> {
  const { worktree, branch } = options;
  await git(worktree, "push", "origin", `refs/heads/${branch}:refs/heads/${branch}`);
}


export interface CommitPathsOptions {
  worktree: string;
  /** Worktree-relative files or folders; those without changes, or that do not exist, are left out. */
  paths: readonly string[];
  message: string;
  /** Defaults to `FACTORY_GIT_IDENTITY`. */
  identity?: GitIdentity;
}

/**
 * Commits the changes under `paths`, and nothing else, on the worktree's branch. Returns the new
 * commit's sha, or undefined when nothing under `paths` changed.
 */
export async function commitPaths(options: CommitPathsOptions): Promise<string | undefined> {
  const { worktree, paths, message, identity = FACTORY_GIT_IDENTITY } = options;
  const changed = await changedUnder(worktree, paths);
  if (changed.length === 0) return undefined;
  await git(worktree, "add", "--all", "--", ...changed);
  await git(worktree, "-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit", "--message", message, "--", ...changed);
  return git(worktree, "rev-parse", "HEAD");
}

/** Whether any file under `paths` differs from HEAD, untracked ones included. */
export async function hasChangesUnder(worktree: string, paths: readonly string[]): Promise<boolean> {
  return (await changedUnder(worktree, paths)).length > 0;
}

/** The files under `paths` that differ from HEAD, untracked ones included. */
async function changedUnder(worktree: string, paths: readonly string[]): Promise<string[]> {
  const { stdout } = await run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths], { cwd: worktree, encoding: "utf8" });
  // Entries are `XY path`, NUL-separated; a rename adds its source as the next entry.
  const entries = stdout.split("\0").filter((entry) => entry !== "");
  const files: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? "";
    files.push(entry.slice(3));
    if (entry.startsWith("R") || entry.startsWith("C")) i += 1;
  }
  return files;
}

/**
 * The files under `path` that differ between the branch's merge-base with the default branch and
 * the worktree, and exist in it: committed, uncommitted and untracked ones, sorted.
 */
export async function changedFilesSince(worktree: string, defaultBranch: string, path: string): Promise<string[]> {
  await git(worktree, "fetch", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`);
  const mergeBase = await git(worktree, "merge-base", `refs/remotes/origin/${defaultBranch}`, "HEAD");
  const tracked = await git(worktree, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", mergeBase, "--", path);
  const untracked = await git(worktree, "ls-files", "-z", "--others", "--exclude-standard", "--", path);
  return [...new Set([...tracked.split("\0"), ...untracked.split("\0")])].filter((file) => file !== "").sort();
}

/**
 * The branch's own commit (after the default branch) whose message holds the line `trailer`, the
 * newest if there are several; undefined if there is none.
 */
export async function commitWithTrailer(worktree: string, defaultBranch: string, trailer: string): Promise<string | undefined> {
  const commits = await git(worktree, "log", "--format=%H%x00%B%x01", `refs/remotes/origin/${defaultBranch}..HEAD`);
  for (const entry of commits.split("\x01")) {
    const [commit = "", body = ""] = entry.trim().split("\0");
    if (body.split("\n").includes(trailer)) return commit;
  }
  return undefined;
}

/** The git object id of `path` at `commit`, the same for the same content; "absent" when the commit has no such path. */
export async function treeAt(worktree: string, commit: string, path: string): Promise<string> {
  // `<mode> <type> <id>\t<path>`, or nothing.
  const entry = await git(worktree, "ls-tree", commit, "--", path.replace(/\/$/, ""));
  return entry.split(/\s/)[2] ?? "absent";
}

/** The commit the worktree is at. */
export async function headCommit(worktree: string): Promise<string> {
  return git(worktree, "rev-parse", "HEAD");
}

export interface ChangeFileReaderOptions {
  /** The local clone the work item's worktree is added to. */
  repo: string;
  /** The factory's home directory; defaults to `factoryHome()`. */
  home?: string;
}

/**
 * Reads files of a work item's change folder, by their path inside it, from the work item's
 * worktree (created at the branch's head if it does not exist). A missing file is undefined.
 */
export function changeFileReader(options: ChangeFileReaderOptions): (workItem: { changeId: string; branch: string }, path: string) => Promise<string | undefined> {
  return async (workItem, path) => {
    const worktree = await ensureWorktree({ repo: options.repo, changeId: workItem.changeId, branch: workItem.branch, ...(options.home === undefined ? {} : { home: options.home }) });
    try {
      return await readFile(join(worktree, "openspec/changes", workItem.changeId, path), "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return undefined;
      throw error;
    }
  };
}
