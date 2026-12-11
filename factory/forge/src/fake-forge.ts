/**
 * Test helper: an in-memory Forge for orchestrator tests. It passes the same contract tests
 * as GitHubForge. `pushBranch` really pushes to the worktree's `origin`, which in tests is
 * a temp bare repo, so no credentials are involved.
 *
 * With the `remote` option, branches live in that git repository instead of in memory, so
 * a branch Intake creates can be fetched by a worktree, as on the real forge. Issues, comments
 * and pull requests stay in memory either way. A pull request is merged with a real merge commit
 * in the remote, by the factory (`mergePullRequest`) or as if by the owner (`mergeByHand`), or
 * closed unmerged (`closePullRequest`); its checks are what `setChecks` gave. Comments can be
 * seeded with an author (`addComment`), and the ones the factory posts are its bot's; both can be
 * read back by id.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  ForgeError,
  type CommitCheck,
  type CreatedBranch,
  type Forge,
  type MergeOptions,
  type PullRequestStatus,
  type NewPullRequest,
  type NewReview,
  type PullRequest,
  type PullRequestReview,
  type Issue,
  type IssueComment,
  type PushBranchOptions,
  type PushCommitOptions,
  pushCommitProblem,
} from "./forge.ts";

export interface FakeIssue {
  number: number;
  title: string;
  /** `null` is an issue without a body, as GitHub returns it. */
  body?: string | null;
  state?: "open" | "closed";
}

export interface FakeForgeOptions {
  /** Defaults to `master`. */
  defaultBranch?: string;
  /** The default branch's head; defaults to a fixed fake sha. */
  defaultSha?: string;
  issues?: FakeIssue[];
  /**
   * A git repository (a temp bare repo in tests) that plays the forge's repository. When
   * set, branches live in it, and `defaultSha` is ignored.
   */
  remote?: string;
  /** The author of the comments the factory posts; defaults to `ceh-app[bot]`. */
  botLogin?: string;
}

export interface FakeIssueComment {
  /** Defaults to the next free id. */
  id?: number;
  issueNumber: number;
  author: string;
  body: string;
  createdAt?: Date;
}

export interface FakeComment {
  issueNumber: number;
  body: string;
}

const FAKE_SHA = "fa4efa4efa4efa4efa4efa4efa4efa4efa4efa4e";

const execFileAsync = promisify(execFile);

/** Git's "no old value": `update-ref <ref> <new> <ZERO>` creates the ref only if it does not exist. */
const ZERO_SHA = "0000000000000000000000000000000000000000";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

export class FakeForge implements Forge {
  /** Every comment posted, in order. */
  readonly comments: FakeComment[] = [];
  /** Every pull request opened, in order. */
  readonly pullRequests: PullRequest[] = [];
  /** Every force-push of `pushCommit`, in order (add-test-deploy). */
  readonly forcedPushes: { branch: string; commit: string }[] = [];
  /** Every review posted, by pull request number, in order (add-reviewer). */
  readonly reviews = new Map<number, PullRequestReview[]>();
  /** Every merge, by the factory or by hand, in order (add-acceptance-release). */
  readonly merges: { number: number; sha: string; byHand: boolean }[] = [];
  #nextReviewId = 1;
  /** Closed pull requests, by number: merged with this commit, or null when closed unmerged. */
  readonly #closed = new Map<number, string | null>();
  /** The checks `setChecks` gave, by commit. */
  readonly #checks = new Map<string, CommitCheck[]>();

  readonly #defaultBranch: string;
  readonly #issues = new Map<number, Issue>();
  readonly #branches = new Map<string, string>();
  readonly #remote: string | undefined;
  readonly #botLogin: string;
  /** Seeded and posted comments, by id. */
  readonly #issueComments = new Map<number, IssueComment>();
  #nextCommentId = 1;

  constructor(options: FakeForgeOptions = {}) {
    this.#defaultBranch = options.defaultBranch ?? "master";
    this.#remote = options.remote;
    this.#botLogin = options.botLogin ?? "ceh-app[bot]";
    if (this.#remote === undefined) this.#branches.set(this.#defaultBranch, options.defaultSha ?? FAKE_SHA);
    for (const issue of options.issues ?? []) this.addIssue(issue);
  }

  addIssue(issue: FakeIssue): void {
    this.#issues.set(issue.number, {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      state: issue.state ?? "open",
      url: `https://forge.invalid/issues/${String(issue.number)}`,
    });
  }

  /** Sets a branch head directly, as if someone else had pushed it. */
  setBranch(branch: string, sha: string): void {
    if (this.#remote === undefined) this.#branches.set(branch, sha);
    else execFileSync("git", ["update-ref", `refs/heads/${branch}`, sha], { cwd: this.#remote, stdio: "ignore" });
  }

  /** The branch head, or undefined when the branch does not exist. */
  branchSha(branch: string): string | undefined {
    if (this.#remote === undefined) return this.#branches.get(branch);
    try {
      return execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: this.#remote, encoding: "utf8" }).trim();
    } catch {
      return undefined;
    }
  }

  getIssue(issueNumber: number): Promise<Issue> {
    const issue = this.#issues.get(issueNumber);
    return issue === undefined ? Promise.reject(notFound(issueNumber)) : Promise.resolve({ ...issue });
  }

  comment(issueNumber: number, body: string): Promise<void> {
    if (!this.#issues.has(issueNumber)) return Promise.reject(notFound(issueNumber));
    this.comments.push({ issueNumber, body });
    this.addComment({ issueNumber, author: this.#botLogin, body });
    return Promise.resolve();
  }

  /** Seeds a comment as if its author had written it; throws for an issue it does not have. */
  addComment(comment: FakeIssueComment): IssueComment {
    if (!this.#issues.has(comment.issueNumber)) throw notFound(comment.issueNumber);
    const id = comment.id ?? this.#nextCommentId++;
    const stored: IssueComment = { id, issueNumber: comment.issueNumber, author: comment.author, body: comment.body, createdAt: comment.createdAt ?? new Date() };
    this.#issueComments.set(id, stored);
    return { ...stored };
  }

  /** Every comment on the issue, seeded or posted, in the order they arrived. */
  issueComments(issueNumber: number): IssueComment[] {
    return [...this.#issueComments.values()].filter((c) => c.issueNumber === issueNumber).map((c) => ({ ...c }));
  }

  getComment(commentId: number): Promise<IssueComment> {
    const found = this.#issueComments.get(commentId);
    if (found === undefined) return Promise.reject(new ForgeError(`comment ${String(commentId)} not found`, "not-found", 404));
    return Promise.resolve({ ...found });
  }

  listComments(issueNumber: number): Promise<IssueComment[]> {
    if (!this.#issues.has(issueNumber)) return Promise.reject(notFound(issueNumber));
    return Promise.resolve(this.issueComments(issueNumber));
  }

  async branchExists(branch: string): Promise<boolean> {
    return (await this.#headOf(branch)) !== undefined;
  }

  branchHead(branch: string): Promise<string | undefined> {
    return this.#headOf(branch);
  }

  async createBranch(branch: string): Promise<CreatedBranch> {
    const existing = await this.#headOf(branch);
    if (existing !== undefined) return { created: false, sha: existing };
    if (this.#remote === undefined) {
      const sha = this.#branches.get(this.#defaultBranch) ?? FAKE_SHA;
      this.#branches.set(branch, sha);
      return { created: true, sha };
    }
    const sha = await this.#headOf(this.#defaultBranch);
    if (sha === undefined) throw new ForgeError(`default branch ${this.#defaultBranch} not found in ${this.#remote}`, "failed");
    try {
      await git(this.#remote, "update-ref", `refs/heads/${branch}`, sha, ZERO_SHA);
    } catch {
      // Created in the meantime: leave it where it is, as GitHub does.
      const now = await this.#headOf(branch);
      if (now !== undefined) return { created: false, sha: now };
      throw new ForgeError(`creating branch ${branch} failed`, "failed");
    }
    return { created: true, sha };
  }

  async pushBranch(options: PushBranchOptions): Promise<void> {
    const { worktree, branch } = options;
    try {
      await git(worktree, "push", "origin", `refs/heads/${branch}:refs/heads/${branch}`);
      // With a remote, the push itself moved the branch there.
      if (this.#remote === undefined) this.#branches.set(branch, await git(worktree, "rev-parse", `refs/heads/${branch}`));
    } catch (error) {
      throw new ForgeError(`pushing branch ${branch} failed: ${error instanceof Error ? error.message : String(error)}`, "failed");
    }
  }

  /** Force-pushes to the worktree's `origin`; refuses the default branch, as the factory never forces it. */
  async pushCommit(options: PushCommitOptions): Promise<void> {
    const { worktree, commit, branch } = options;
    const problem = branch === this.#defaultBranch ? `${branch} is the default branch` : pushCommitProblem(options);
    if (problem !== undefined) throw new ForgeError(`refusing to force-push: ${problem}`, "failed");
    try {
      await git(worktree, "push", "--no-verify", "origin", `+${commit}:refs/heads/${branch}`);
      if (this.#remote === undefined) this.#branches.set(branch, commit);
    } catch (error) {
      throw new ForgeError(`force-pushing to branch ${branch} failed: ${error instanceof Error ? error.message : String(error)}`, "failed");
    }
    this.forcedPushes.push({ branch, commit });
  }

  /** Clones the `remote`; without one there is no repository to clone. */
  async clone(directory: string): Promise<void> {
    if (this.#remote === undefined) throw new ForgeError("FakeForge has no remote to clone", "failed");
    try {
      await git(dirname(directory), "clone", "--quiet", this.#remote, directory);
    } catch (error) {
      throw new ForgeError(`cloning into ${directory} failed: ${error instanceof Error ? error.message : String(error)}`, "failed");
    }
  }

  /** Refuses, as GitHub does, a head or base that does not exist and a head with an open pull request. */
  async openPullRequest(request: NewPullRequest): Promise<PullRequest> {
    if ((await this.#headOf(request.head)) === undefined || (await this.#headOf(request.base)) === undefined) {
      throw new ForgeError(`opening a pull request from ${request.head} into ${request.base} failed: no such branch`, "failed", 422);
    }
    if (this.pullRequests.some((pr) => pr.head === request.head && !this.#closed.has(pr.number))) {
      throw new ForgeError(`opening a pull request from ${request.head} failed: one is open already`, "failed", 422);
    }
    const number = 100 + this.pullRequests.length;
    const pr: PullRequest = { ...request, number, url: `https://forge.invalid/pull/${String(number)}` };
    this.pullRequests.push(pr);
    return { ...pr };
  }

  /** The open pull request from `head`. */
  findPullRequest(head: string): Promise<PullRequest | undefined> {
    const found = this.pullRequests.find((pr) => pr.head === head && !this.#closed.has(pr.number));
    return Promise.resolve(found === undefined ? undefined : { ...found });
  }

  async findMergedPullRequest(head: string): Promise<PullRequestStatus | undefined> {
    const merged = this.pullRequests.filter((pr) => pr.head === head && (this.#closed.get(pr.number) ?? null) !== null).at(-1);
    return merged === undefined ? undefined : this.getPullRequest(merged.number);
  }

  async getPullRequest(number: number): Promise<PullRequestStatus> {
    const pr = this.pullRequests.find((candidate) => candidate.number === number);
    if (pr === undefined) throw pullNotFound(number);
    const mergeCommitSha = this.#closed.get(number) ?? null;
    return { ...pr, state: this.#closed.has(number) ? "closed" : "open", merged: mergeCommitSha !== null, mergeCommitSha, headSha: (await this.#headOf(pr.head)) ?? "", headRef: pr.head, baseRef: pr.base };
  }

  updatePullRequest(number: number, update: { body: string }): Promise<void> {
    const pr = this.pullRequests.find((candidate) => candidate.number === number);
    if (pr === undefined) return Promise.reject(pullNotFound(number));
    pr.body = update.body;
    return Promise.resolve();
  }

  /** As GitHub: 409 when the head is not `sha`, 405 when the pull request is closed. */
  async mergePullRequest(number: number, options: MergeOptions): Promise<{ sha: string }> {
    const pr = this.pullRequests.find((candidate) => candidate.number === number);
    if (pr === undefined) throw pullNotFound(number);
    if (this.#closed.has(number)) throw new ForgeError(`merging pull request #${String(number)} failed: Pull Request is not mergeable`, "failed", 405);
    if ((await this.#headOf(pr.head)) !== options.sha) throw new ForgeError(`merging pull request #${String(number)} failed: Head branch was modified. Review and try the merge again.`, "failed", 409);
    return this.#merge(pr, options.title, false);
  }

  /** Merges an open pull request as the owner would on GitHub: no guard, a merge commit on its base. */
  async mergeByHand(number: number): Promise<{ sha: string }> {
    const pr = this.pullRequests.find((candidate) => candidate.number === number);
    if (pr === undefined || this.#closed.has(number)) throw pullNotFound(number);
    return this.#merge(pr, `Merge pull request #${String(number)} from ${pr.head}`, true);
  }

  /** Closes an open pull request unmerged, as the owner would. */
  closePullRequest(number: number): void {
    if (!this.pullRequests.some((pr) => pr.number === number) || this.#closed.has(number)) throw pullNotFound(number);
    this.#closed.set(number, null);
  }

  /** The checks `commitChecks` serves for a commit, newest first. */
  setChecks(sha: string, checks: CommitCheck[]): void {
    this.#checks.set(sha, checks.map((check) => ({ ...check })));
  }

  commitChecks(sha: string): Promise<CommitCheck[]> {
    return Promise.resolve((this.#checks.get(sha) ?? []).map((check) => ({ ...check })));
  }

  /** A merge commit of the head onto the base: real in the remote, made up in memory. */
  async #merge(pr: PullRequest, title: string, byHand: boolean): Promise<{ sha: string }> {
    let sha: string;
    if (this.#remote === undefined) {
      sha = `${String(pr.number).padStart(4, "0")}${"ab".repeat(18)}`;
      this.#branches.set(pr.base, sha);
    } else {
      const work = await mkdtemp(join(tmpdir(), "fake-forge-merge-"));
      try {
        const clone = join(work, "clone");
        await git(work, "clone", "--quiet", "--branch", pr.base, this.#remote, clone);
        await git(clone, "fetch", "--quiet", "origin", `refs/heads/${pr.head}`);
        await git(clone, "-c", "user.name=ceh-app[bot]", "-c", "user.email=ceh-app[bot]@users.noreply.github.com", "-c", "commit.gpgsign=false", "merge", "--no-ff", "--quiet", "--message", title, "FETCH_HEAD");
        sha = await git(clone, "rev-parse", "HEAD");
        await git(clone, "push", "--quiet", "origin", `HEAD:refs/heads/${pr.base}`);
      } catch (error) {
        throw new ForgeError(`merging pull request #${String(pr.number)} failed: ${error instanceof Error ? error.message : String(error)}`, "failed", 405);
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
    this.#closed.set(pr.number, sha);
    this.merges.push({ number: pr.number, sha, byHand });
    return { sha };
  }

  /** Posts a review as the bot; a pull request it does not hold is not-found, as on GitHub. */
  createReview(review: NewReview): Promise<PullRequestReview> {
    if (!this.pullRequests.some((pr) => pr.number === review.number)) return Promise.reject(pullNotFound(review.number));
    const posted: PullRequestReview = { id: this.#nextReviewId++, author: this.#botLogin, body: review.body, state: "COMMENTED" };
    this.reviews.set(review.number, [...(this.reviews.get(review.number) ?? []), posted]);
    return Promise.resolve({ ...posted });
  }

  listReviews(number: number): Promise<PullRequestReview[]> {
    if (!this.pullRequests.some((pr) => pr.number === number)) return Promise.reject(pullNotFound(number));
    return Promise.resolve((this.reviews.get(number) ?? []).map((review) => ({ ...review })));
  }

  async #headOf(branch: string): Promise<string | undefined> {
    if (this.#remote === undefined) return this.#branches.get(branch);
    return git(this.#remote, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => undefined);
  }
}

function pullNotFound(number: number): ForgeError {
  return new ForgeError(`pull request #${String(number)} not found`, "not-found", 404);
}

function notFound(issueNumber: number): ForgeError {
  return new ForgeError(`issue #${String(issueNumber)} not found`, "not-found", 404);
}
