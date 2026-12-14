/**
 * The Forge on GitHub, through `@octokit/rest`. Locally it authenticates with the owner's
 * token from `gh auth token`; the worker passes a GitHub App token provider (ADR 0009), which
 * is asked for a token before every request and push, so an expiring token is refreshed first.
 *
 * Tokens are held in private fields only, so they never show up in `inspect` or JSON of the
 * forge, and errors are rebuilt as ForgeErrors without the request (and its headers), with
 * every token the forge has used scrubbed from their messages.
 */
import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { Octokit } from "@octokit/rest";
import {
  ForgeError,
  type CommitCheck,
  type CreatedBranch,
  type Forge,
  type ForgeErrorKind,
  type Issue,
  type IssueComment,
  type MergeOptions,
  type NewPullRequest,
  type NewReview,
  type PullRequest,
  type PullRequestReview,
  type PullRequestStatus,
  type PushBranchOptions,
  type PushCommitOptions,
  pushCommitProblem,
} from "./forge.ts";
import type { TokenProvider } from "./github-app.ts";

/** Runs git; GitHubForge uses it only to push. */
export type RunGit = (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<void>;

export interface GitHubForgeLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Who commits the factory's changes; for the App, its bot user. */
export interface GitHubCommitter {
  name: string;
  email: string;
}

export interface GitHubForgeOptions {
  owner: string;
  repo: string;
  /** From `gh auth token` locally (see `ghAuthToken`), or a GitHub App token provider; never logged. */
  token: string | TokenProvider;
  /** Defaults to the global `fetch`; tests inject one so nothing reaches the network. */
  fetch?: typeof fetch;
  /** The REST API root; defaults to `https://api.github.com`. */
  baseUrl?: string;
  /** The git host pushes go to; defaults to `https://github.com`. */
  gitBaseUrl?: string;
  /** Defaults to running `git` as a child process. */
  git?: RunGit;
  /** Receives Octokit's log lines; defaults to discarding them. */
  log?: GitHubForgeLogger;
  /** The identity the factory's commits should carry; exposed as `committer` for the commit step. */
  committer?: GitHubCommitter;
}

/** The environment variable that carries the token to the credential helper, and only to it. */
const TOKEN_VAR = "FACTORY_GITHUB_TOKEN";

/**
 * A git credential helper that answers `get` with the token from the environment. The token
 * never appears in the remote URL, the command line or git's config files.
 */
const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${TOKEN_VAR}"; }; f`;

const silent: GitHubForgeLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

const execFileAsync = promisify(execFile);

const defaultGit: RunGit = async (args, { cwd, env }) => {
  await execFileAsync("git", args, { cwd, env, encoding: "utf8" });
};

export class GitHubForge implements Forge {
  /** The identity for commits pushed through this forge, if one was configured. */
  readonly committer: GitHubCommitter | undefined;
  readonly #owner: string;
  readonly #repo: string;
  readonly #token: TokenProvider;
  /** Every token handed out so far, so errors can be scrubbed of any of them. */
  readonly #seen = new Set<string>();
  readonly #gitBaseUrl: string;
  readonly #git: RunGit;
  readonly #octokit: Octokit;

  constructor(options: GitHubForgeOptions) {
    this.#owner = options.owner;
    this.#repo = options.repo;
    const { token } = options;
    this.#token = typeof token === "string" ? () => Promise.resolve(token) : token;
    if (typeof token === "string") this.#seen.add(token);
    this.committer = options.committer;
    this.#gitBaseUrl = (options.gitBaseUrl ?? "https://github.com").replace(/\/+$/, "");
    this.#git = options.git ?? defaultGit;
    this.#octokit = new Octokit({
      log: options.log ?? silent,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.fetch === undefined ? {} : { request: { fetch: options.fetch } }),
    });
    // A fresh token for every request: the provider caches it and refreshes it before expiry.
    this.#octokit.hook.before("request", async (request) => {
      request.headers.authorization = `token ${await this.#currentToken()}`;
    });
  }

  async getIssue(issueNumber: number): Promise<Issue> {
    const { data } = await this.#call(`reading issue #${String(issueNumber)}`, () =>
      this.#octokit.rest.issues.get({ owner: this.#owner, repo: this.#repo, issue_number: issueNumber }),
    );
    // The issues endpoint also serves pull requests; a work item comes from an issue only.
    if (data.pull_request !== undefined) {
      throw new ForgeError(`#${String(issueNumber)} is a pull request, not an issue`, "not-found", 404);
    }
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      state: data.state === "closed" ? "closed" : "open",
      url: data.html_url,
    };
  }

  async comment(issueNumber: number, body: string): Promise<void> {
    await this.#call(`commenting on issue #${String(issueNumber)}`, () =>
      this.#octokit.rest.issues.createComment({ owner: this.#owner, repo: this.#repo, issue_number: issueNumber, body }),
    );
  }

  /** The issue comments endpoint serves comments on pull requests too; its `issue_url` names the issue or pull request. */
  async getComment(commentId: number): Promise<IssueComment> {
    const { data } = await this.#call(`reading comment ${String(commentId)}`, () =>
      this.#octokit.rest.issues.getComment({ owner: this.#owner, repo: this.#repo, comment_id: commentId }),
    );
    const issueNumber = Number(/\/issues\/(\d+)$/.exec(data.issue_url)?.[1]);
    if (!Number.isSafeInteger(issueNumber)) throw new ForgeError(`comment ${String(commentId)} names no issue`, "failed");
    return { id: data.id, issueNumber, author: data.user?.login ?? "", body: data.body ?? "", createdAt: new Date(data.created_at) };
  }

  async listComments(issueNumber: number): Promise<IssueComment[]> {
    const data = await this.#call(`listing the comments of issue #${String(issueNumber)}`, () =>
      this.#octokit.paginate(this.#octokit.rest.issues.listComments, { owner: this.#owner, repo: this.#repo, issue_number: issueNumber, per_page: 100 }),
    );
    return data.map((comment) => ({ id: comment.id, issueNumber, author: comment.user?.login ?? "", body: comment.body ?? "", createdAt: new Date(comment.created_at) }));
  }

  async branchExists(branch: string): Promise<boolean> {
    return (await this.#branchSha(branch)) !== undefined;
  }

  branchHead(branch: string): Promise<string | undefined> {
    return this.#branchSha(branch);
  }

  async createBranch(branch: string): Promise<CreatedBranch> {
    const existing = await this.#branchSha(branch);
    if (existing !== undefined) return { created: false, sha: existing };

    const { data: repository } = await this.#call("reading the repository", () =>
      this.#octokit.rest.repos.get({ owner: this.#owner, repo: this.#repo }),
    );
    const sha = await this.#branchSha(repository.default_branch);
    if (sha === undefined) throw new ForgeError(`the default branch ${repository.default_branch} does not exist`, "not-found", 404);

    try {
      await this.#call(`creating branch ${branch}`, () =>
        this.#octokit.rest.git.createRef({ owner: this.#owner, repo: this.#repo, ref: `refs/heads/${branch}`, sha }),
      );
      return { created: true, sha };
    } catch (error) {
      // Created by someone else since the check: GitHub answers 422 "Reference already exists".
      if (error instanceof ForgeError && error.status === 422) {
        const raced = await this.#branchSha(branch);
        if (raced !== undefined) return { created: false, sha: raced };
      }
      throw error;
    }
  }

  async pushBranch(options: PushBranchOptions): Promise<void> {
    const { worktree, branch } = options;
    const args = [...this.#credentialArgs(), "push", this.#repositoryUrl(), `refs/heads/${branch}:refs/heads/${branch}`];
    try {
      await this.#git(args, { cwd: worktree, env: await this.#gitEnv() });
    } catch (error) {
      throw new ForgeError(`pushing branch ${branch} failed: ${this.#scrub(messageOf(error))}`, "failed");
    }
  }

  /**
   * `+<commit>:refs/heads/<branch>`: the `+` forces that one ref and no other, so no `--force`.
   * Through the same credential helper as every push.
   */
  async pushCommit(options: PushCommitOptions): Promise<void> {
    const { worktree, commit, branch } = options;
    const problem = pushCommitProblem(options);
    if (problem !== undefined) throw new ForgeError(`refusing to force-push: ${problem}`, "failed");
    const args = [...this.#credentialArgs(), "push", "--no-verify", this.#repositoryUrl(), `+${commit}:refs/heads/${branch}`];
    try {
      await this.#git(args, { cwd: worktree, env: await this.#gitEnv() });
    } catch (error) {
      throw new ForgeError(`force-pushing ${commit.slice(0, 7)} to branch ${branch} failed: ${this.#scrub(messageOf(error))}`, "failed");
    }
  }

  /**
   * A partial clone (`--filter=blob:none`) through the same credential helper as pushes. The
   * helper is given with `git -c`, so it is not written into the clone's config, and the
   * clone's `origin` is the plain HTTPS URL.
   */
  async clone(directory: string): Promise<void> {
    const args = [...this.#credentialArgs(), "clone", "--filter=blob:none", this.#repositoryUrl(), directory];
    try {
      await this.#git(args, { cwd: dirname(directory), env: await this.#gitEnv() });
    } catch (error) {
      throw new ForgeError(`cloning ${this.#owner}/${this.#repo} failed: ${this.#scrub(messageOf(error))}`, "failed");
    }
  }

  /** GitHub answers 422 for a head with an open pull request already, or one that does not exist. */
  async openPullRequest(request: NewPullRequest): Promise<PullRequest> {
    const { data } = await this.#call(`opening a pull request from ${request.head}`, () =>
      this.#octokit.rest.pulls.create({ owner: this.#owner, repo: this.#repo, head: request.head, base: request.base, title: request.title, body: request.body }),
    );
    return toPullRequest(data);
  }

  async findPullRequest(head: string): Promise<PullRequest | undefined> {
    const { data } = await this.#call(`finding the pull request from ${head}`, () =>
      this.#octokit.rest.pulls.list({ owner: this.#owner, repo: this.#repo, head: `${this.#owner}:${head}`, state: "open", per_page: 1 }),
    );
    const [found] = data;
    return found === undefined ? undefined : toPullRequest(found);
  }

  async findMergedPullRequest(head: string): Promise<PullRequestStatus | undefined> {
    const { data } = await this.#call(`finding the merged pull request from ${head}`, () =>
      this.#octokit.rest.pulls.list({ owner: this.#owner, repo: this.#repo, head: `${this.#owner}:${head}`, state: "closed", per_page: 20 }),
    );
    // Newest first; a closed one may be unmerged, which only `pulls.get` says for certain.
    for (const candidate of [...data].sort((a, b) => b.number - a.number)) {
      const pr = await this.getPullRequest(candidate.number);
      if (pr.merged) return pr;
    }
    return undefined;
  }

  async createReview(review: NewReview): Promise<PullRequestReview> {
    const { data } = await this.#call(`posting a review on pull request #${String(review.number)}`, () =>
      this.#octokit.rest.pulls.createReview({ owner: this.#owner, repo: this.#repo, pull_number: review.number, body: review.body, event: review.event }),
    );
    return toReview(data);
  }

  async listReviews(number: number): Promise<PullRequestReview[]> {
    const data = await this.#call(`listing the reviews of pull request #${String(number)}`, () =>
      this.#octokit.paginate(this.#octokit.rest.pulls.listReviews, { owner: this.#owner, repo: this.#repo, pull_number: number, per_page: 100 }),
    );
    return data.map(toReview);
  }

  async getPullRequest(number: number): Promise<PullRequestStatus> {
    const { data } = await this.#call(`reading pull request #${String(number)}`, () => this.#octokit.rest.pulls.get({ owner: this.#owner, repo: this.#repo, pull_number: number }));
    return {
      ...toPullRequest(data),
      state: data.state === "closed" ? "closed" : "open",
      merged: data.merged,
      mergeCommitSha: data.merged ? data.merge_commit_sha : null,
      headSha: data.head.sha,
      headRef: data.head.ref,
      baseRef: data.base.ref,
    };
  }

  async updatePullRequest(number: number, update: { body: string }): Promise<void> {
    await this.#call(`updating pull request #${String(number)}`, () => this.#octokit.rest.pulls.update({ owner: this.#owner, repo: this.#repo, pull_number: number, body: update.body }));
  }

  /** GitHub answers 409 when the head is not `sha`, and 405 when a conflict or a protection rule refuses the merge. */
  async mergePullRequest(number: number, options: MergeOptions): Promise<{ sha: string }> {
    const { data } = await this.#call(`merging pull request #${String(number)}`, () =>
      this.#octokit.rest.pulls.merge({ owner: this.#owner, repo: this.#repo, pull_number: number, sha: options.sha, merge_method: "merge", commit_title: options.title }),
    );
    return { sha: data.sha };
  }

  /** Every check run (`filter=all`, so a replaced run is listed too) and every status, newest first; never the combined status. */
  async commitChecks(sha: string): Promise<CommitCheck[]> {
    const runs = await this.#call(`reading the check runs of ${sha.slice(0, 7)}`, () =>
      this.#octokit.paginate(this.#octokit.rest.checks.listForRef, { owner: this.#owner, repo: this.#repo, ref: sha, filter: "all", per_page: 100 }),
    );
    const statuses = await this.#call(`reading the statuses of ${sha.slice(0, 7)}`, () =>
      this.#octokit.paginate(this.#octokit.rest.repos.listCommitStatusesForRef, { owner: this.#owner, repo: this.#repo, ref: sha, per_page: 100 }),
    );
    // Check run ids grow with each run, so the highest is the newest; GitHub lists statuses newest first.
    const fromRuns = [...runs].sort((a, b) => b.id - a.id).map((run): CommitCheck => ({ name: run.name, source: "check-run", state: checkRunState(run.status, run.conclusion), url: run.html_url ?? undefined }));
    const fromStatuses = [...statuses].sort((a, b) => b.id - a.id).map((status): CommitCheck => ({ name: status.context, source: "status", state: statusState(status.state), url: status.target_url ?? undefined }));
    return [...fromRuns, ...fromStatuses];
  }

  #repositoryUrl(): string {
    return `${this.#gitBaseUrl}/${this.#owner}/${this.#repo}.git`;
  }

  /** An empty helper clears every inherited one (gh's, the OS keychain's), so only ours answers. */
  #credentialArgs(): string[] {
    return ["-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`];
  }

  /** The token reaches git only through the environment of the one command, for our helper. */
  async #gitEnv(): Promise<NodeJS.ProcessEnv> {
    return { ...process.env, [TOKEN_VAR]: await this.#currentToken(), GIT_TERMINAL_PROMPT: "0" };
  }

  async #branchSha(branch: string): Promise<string | undefined> {
    try {
      const { data } = await this.#call(`reading branch ${branch}`, () =>
        this.#octokit.rest.git.getRef({ owner: this.#owner, repo: this.#repo, ref: `heads/${branch}` }),
      );
      return data.object.sha;
    } catch (error) {
      if (error instanceof ForgeError && error.kind === "not-found") return undefined;
      throw error;
    }
  }

  /** Runs an Octokit call, turning any failure into a ForgeError without the request attached. */
  async #call<T>(what: string, request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      const status = statusOf(error);
      const kind: ForgeErrorKind = status === 404 ? "not-found" : status === 401 ? "unauthorized" : "failed";
      throw new ForgeError(`GitHub: ${what} failed: ${this.#scrub(messageOf(error))}`, kind, status);
    }
  }

  async #currentToken(): Promise<string> {
    const token = await this.#token();
    if (token !== "") this.#seen.add(token);
    return token;
  }

  #scrub(text: string): string {
    let result = text;
    for (const token of this.#seen) result = result.replaceAll(token, "[REDACTED]");
    return result;
  }
}

interface PullRequestData {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  head: { ref: string };
  base: { ref: string };
}

function toPullRequest(data: PullRequestData): PullRequest {
  return { number: data.number, url: data.html_url, head: data.head.ref, base: data.base.ref, title: data.title, body: data.body ?? "" };
}

function checkRunState(status: string, conclusion: string | null): CommitCheck["state"] {
  if (status !== "completed") return "pending";
  return conclusion === "success" || conclusion === "neutral" || conclusion === "skipped" ? "success" : "failure";
}

function statusState(state: string): CommitCheck["state"] {
  if (state === "success") return "success";
  return state === "pending" ? "pending" : "failure";
}

function toReview(data: { id: number; user: { login: string } | null; body: string; state: string }): PullRequestReview {
  return { id: data.id, author: data.user?.login ?? "", body: data.body, state: data.state };
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) return undefined;
  return typeof error.status === "number" ? error.status : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
