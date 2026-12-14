/**
 * The Forge: everything the factory needs from the code host. M1 implements it on GitHub
 * with the owner's token (GitHubForge); M2 swaps in GitHub App installation tokens.
 */

export interface Issue {
  number: number;
  title: string;
  /** The issue body; an issue without one has `""`. */
  body: string;
  state: "open" | "closed";
  url: string;
}

/** A comment on an issue, read by its id. */
export interface IssueComment {
  id: number;
  issueNumber: number;
  /** The author's login. */
  author: string;
  body: string;
  createdAt: Date;
}

export interface CreatedBranch {
  /** False when the branch already existed and was left as it was. */
  created: boolean;
  /** The branch head after the call. */
  sha: string;
}

export interface PushBranchOptions {
  /** The work item's worktree, with the branch checked out. */
  worktree: string;
  branch: string;
}

/** A force-push of one commit to one branch (add-test-deploy): the target's `test` branch. */
export interface PushCommitOptions {
  /** A clone that holds the commit. */
  worktree: string;
  /** A full commit sha. */
  commit: string;
  /** A plain branch name; never the default branch. */
  branch: string;
}

/** A plain branch name: no refspec, glob, `..` or leading `+` or `-`. */
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

/** Why a pushCommit is refused before git runs; undefined if it may run. */
export function pushCommitProblem(options: Pick<PushCommitOptions, "commit" | "branch">): string | undefined {
  if (!BRANCH_NAME.test(options.branch) || options.branch.includes("..") || options.branch.endsWith("/") || options.branch.endsWith(".lock")) {
    return `${JSON.stringify(options.branch)} is not a branch name`;
  }
  if (!FULL_SHA.test(options.commit)) return `${JSON.stringify(options.commit)} is not a full commit sha`;
  return undefined;
}

export interface NewPullRequest {
  /** The branch to merge, in the forge's repository. */
  head: string;
  /** The branch to merge into. */
  base: string;
  title: string;
  body: string;
}

export interface PullRequest extends NewPullRequest {
  number: number;
  url: string;
}

/** A pull request as `getPullRequest` reads it (add-acceptance-release): whether it is open, merged, and its head. */
export interface PullRequestStatus extends PullRequest {
  state: "open" | "closed";
  merged: boolean;
  /** The merge commit once it is merged; null otherwise. */
  mergeCommitSha: string | null;
  /** The head branch's commit. */
  headSha: string;
  /** The head branch. */
  headRef: string;
  /** The branch it merges into. */
  baseRef: string;
}

/** A merge by the factory (add-acceptance-release, decision 12): always a merge commit, guarded by the head. */
export interface MergeOptions {
  /** The head the merge is for; the forge refuses the merge if the head is another commit. */
  sha: string;
  /** The merge commit's title. */
  title: string;
}

/**
 * One check run or commit status of a commit, as the merge reads it (add-acceptance-release,
 * "Forge"). A check run that is not `completed` is `pending`; a completed one is `success` for the
 * conclusions `success`, `neutral` and `skipped`, and `failure` otherwise. A status is `pending`,
 * `success`, or `failure` for `failure` and `error`.
 */
export interface CommitCheck {
  /** A check run's name, or a commit status's context. */
  name: string;
  source: "check-run" | "status";
  state: "success" | "pending" | "failure";
  /** Its page: the run's, or the status's target. */
  url: string | undefined;
}

/** What a named check says about a commit; `missing` when no check run or status has the name. */
export type CheckVerdict = { name: string; state: "missing" } | { name: string; state: CommitCheck["state"]; url: string | undefined };

/**
 * The verdict of the check `name` among a commit's checks, listed newest first as `commitChecks`
 * lists them. The newest check run of the name counts (a re-run replaces it), and the newest
 * status of the context; with both, both must succeed, and the worse one is named. The combined
 * status is never read: it is `pending` for a commit with no statuses (add-acceptance-release task 1.1).
 */
export function checkVerdict(checks: readonly CommitCheck[], name: string): CheckVerdict {
  const newest = (["check-run", "status"] as const).flatMap((source) => {
    const found = checks.find((check) => check.name === name && check.source === source);
    return found === undefined ? [] : [found];
  });
  if (newest.length === 0) return { name, state: "missing" };
  const rank = { failure: 0, pending: 1, success: 2 } as const;
  const worst = newest.reduce((a, b) => (rank[b.state] < rank[a.state] ? b : a));
  return { name, state: worst.state, url: worst.url };
}

/** A review to post on a pull request (add-reviewer): the factory posts `COMMENT` reviews only, never an approval. */
export interface NewReview {
  /** The pull request's number. */
  number: number;
  body: string;
  event: "COMMENT";
}

/** A review on a pull request. */
export interface PullRequestReview {
  id: number;
  /** The reviewer's login. */
  author: string;
  body: string;
  /** GitHub's review state: `COMMENTED` for a `COMMENT` review. */
  state: string;
}

export interface Forge {
  /** Rejects with a `not-found` ForgeError when there is no such issue. */
  getIssue(issueNumber: number): Promise<Issue>;
  comment(issueNumber: number, body: string): Promise<void>;
  /** Rejects with a `not-found` ForgeError when there is no such comment. */
  getComment(commentId: number): Promise<IssueComment>;
  /**
   * Every comment on the issue or pull request, oldest first (add-qa-explorer: a repeated CheckQA
   * finds the report it posted by its marker). Rejects with a `not-found` ForgeError when there is
   * no such issue.
   */
  listComments(issueNumber: number): Promise<IssueComment[]>;
  branchExists(branch: string): Promise<boolean>;
  /** The branch's head commit, or undefined when the branch does not exist. */
  branchHead(branch: string): Promise<string | undefined>;
  /** Creates the branch at the default branch's head; a no-op if the branch exists. */
  createBranch(branch: string): Promise<CreatedBranch>;
  /** Pushes the worktree's branch to the forge's repository. */
  pushBranch(options: PushBranchOptions): Promise<void>;
  /**
   * Force-pushes one commit to one branch, replacing its history (add-test-deploy): the only
   * method that forces, and only the branch it is given. Rejects with a ForgeError, running no
   * git, for anything but a branch name and a full sha.
   */
  pushCommit(options: PushCommitOptions): Promise<void>;
  /**
   * Clones the forge's repository into `directory`, which must not exist yet; its parent must.
   * The clone's `origin` is the repository, and no credential is stored in the clone.
   */
  clone(directory: string): Promise<void>;
  /** Opens a pull request; rejects with a ForgeError if one is open for `head` already, or `head` does not exist. */
  openPullRequest(request: NewPullRequest): Promise<PullRequest>;
  /** The open pull request from `head`, if there is one. */
  findPullRequest(head: string): Promise<PullRequest | undefined>;
  /** The newest merged pull request from `head`, if any (add-acceptance-release, decision 17). */
  findMergedPullRequest(head: string): Promise<PullRequestStatus | undefined>;
  /** Posts a review on the pull request; rejects with a `not-found` ForgeError when there is no such pull request. */
  createReview(review: NewReview): Promise<PullRequestReview>;
  /** Every review on the pull request, oldest first; rejects with a `not-found` ForgeError when there is no such pull request. */
  listReviews(number: number): Promise<PullRequestReview[]>;
  /** The pull request by its number, open or closed (add-acceptance-release); rejects with a `not-found` ForgeError when there is none. */
  getPullRequest(number: number): Promise<PullRequestStatus>;
  /** Rewrites the pull request's body; rejects with a `not-found` ForgeError when there is no such pull request. */
  updatePullRequest(number: number, update: { body: string }): Promise<void>;
  /**
   * Merges the pull request with a merge commit, and returns that commit. Rejects with a ForgeError
   * when the forge refuses: status 409 when the head is no longer `sha`, and the forge's message
   * for a conflict or a protection rule.
   */
  mergePullRequest(number: number, options: MergeOptions): Promise<{ sha: string }>;
  /** The commit's check runs and commit statuses, newest first; `checkVerdict` reads a named one. */
  commitChecks(sha: string): Promise<CommitCheck[]>;
}

export type ForgeErrorKind = "not-found" | "unauthorized" | "failed";

/** A failed Forge call. Its message never contains a credential. */
export class ForgeError extends Error {
  override readonly name = "ForgeError";
  readonly kind: ForgeErrorKind;
  /** The HTTP status, when the call reached the forge. */
  readonly status: number | undefined;

  constructor(message: string, kind: ForgeErrorKind, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}
