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
  /** Posts a review on the pull request; rejects with a `not-found` ForgeError when there is no such pull request. */
  createReview(review: NewReview): Promise<PullRequestReview>;
  /** Every review on the pull request, oldest first; rejects with a `not-found` ForgeError when there is no such pull request. */
  listReviews(number: number): Promise<PullRequestReview[]>;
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
