/**
 * The Forge contract: behaviour every Forge must show, run against GitHubForge (over an
 * emulated GitHub API) and FakeForge alike. `pushBranch` needs a git remote, so each
 * implementation tests it on its own.
 */
import { describe, expect, it } from "vitest";
import { ForgeError, type Forge } from "../src/index.ts";

export interface ContractIssue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
}

/** An issue comment as the forge holds it: someone else's, read back by its id. */
export interface ContractComment {
  id: number;
  issueNumber: number;
  author: string;
  body: string;
}

export interface ContractHarness {
  forge: Forge;
  defaultBranch: string;
  defaultSha: string;
  /** A sha other than `defaultSha` that `setBranch` accepts (a real commit, for a git-backed forge). */
  otherSha: string;
  /** Seeds an issue on the forge's side. */
  addIssue(issue: ContractIssue): void;
  /** Seeds a comment on the forge's side, as if its author had written it. */
  addComment(comment: ContractComment): void;
  /** Seeds a branch head on the forge's side. */
  setBranch(branch: string, sha: string): void;
  /** The comments the forge holds for an issue, in order. */
  comments(issueNumber: number): string[];
  /** The branch head the forge holds, or undefined. */
  branchSha(branch: string): string | undefined;
  /** The pull requests the forge holds, in the order they were opened. */
  pullRequests(): ContractPullRequest[];
}

export interface ContractPullRequest {
  head: string;
  base: string;
  title: string;
  body: string;
}

export function describeForgeContract(name: string, setup: () => ContractHarness): void {
  describe(`${name} meets the Forge contract`, () => {
    describe("getIssue", () => {
      it("returns the issue's number, title, body, state and URL", async () => {
        const h = setup();
        h.addIssue({ number: 12, title: "Import Kindle vocab.db", body: "Read the lookups from vocab.db.\n\n- keep the word", state: "open" });

        const issue = await h.forge.getIssue(12);

        expect(issue).toEqual({
          number: 12,
          title: "Import Kindle vocab.db",
          body: "Read the lookups from vocab.db.\n\n- keep the word",
          state: "open",
          url: expect.stringMatching(/\S/) as unknown,
        });
      });

      it("gives an issue without a body the empty string", async () => {
        const h = setup();
        h.addIssue({ number: 3, title: "Untitled thought", body: null, state: "open" });

        expect((await h.forge.getIssue(3)).body).toBe("");
      });

      it("reports a closed issue as closed", async () => {
        const h = setup();
        h.addIssue({ number: 4, title: "Done already", body: "x", state: "closed" });

        expect((await h.forge.getIssue(4)).state).toBe("closed");
      });

      it("rejects a missing issue with a not-found ForgeError", async () => {
        const h = setup();

        const error = await h.forge.getIssue(404).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ForgeError);
        expect(error).toMatchObject({ kind: "not-found" });
      });
    });

    describe("comment", () => {
      it("posts the body verbatim, in order", async () => {
        const h = setup();
        h.addIssue({ number: 12, title: "Import Kindle vocab.db", body: "x", state: "open" });
        const summary = "## Proposal: `add-import-kindle-vocab-db`\n\n- complexity: medium\n";

        await h.forge.comment(12, summary);
        await h.forge.comment(12, "second");

        expect(h.comments(12)).toEqual([summary, "second"]);
      });

      it("rejects a comment on a missing issue with a not-found ForgeError", async () => {
        const h = setup();

        const error = await h.forge.comment(404, "hello").catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ForgeError);
        expect(error).toMatchObject({ kind: "not-found" });
        expect(h.comments(404)).toEqual([]);
      });
    });

    describe("listComments", () => {
      it("lists every comment on the issue, posted or seeded, oldest first, with its author", async () => {
        const h = setup();
        h.addIssue({ number: 12, title: "Import Kindle vocab.db", body: "x", state: "open" });
        h.addIssue({ number: 13, title: "Another", body: "x", state: "open" });
        expect(await h.forge.listComments(12)).toEqual([]);
        h.addComment({ id: 2_481_516_402, issueNumber: 12, author: "miklospocsaji", body: "/status" });
        await h.forge.comment(12, "QA report\n\n<!-- factory-qa: 41 -->");
        await h.forge.comment(13, "elsewhere");

        const comments = await h.forge.listComments(12);
        expect(comments.map((comment) => comment.body)).toEqual(["/status", "QA report\n\n<!-- factory-qa: 41 -->"]);
        expect(comments[0]).toMatchObject({ id: 2_481_516_402, issueNumber: 12, author: "miklospocsaji" });
        expect(comments[1]?.author.endsWith("[bot]")).toBe(true);
      });

      it("rejects a missing issue with a not-found ForgeError", async () => {
        const h = setup();
        await expect(h.forge.listComments(404)).rejects.toMatchObject({ kind: "not-found" });
      });
    });

    describe("getComment", () => {
      it("returns the comment's id, issue number, author and body", async () => {
        const h = setup();
        h.addIssue({ number: 12, title: "Import Kindle vocab.db", body: "x", state: "open" });
        h.addComment({ id: 2_481_516_402, issueNumber: 12, author: "miklospocsaji", body: "/approve\r\nLooks good." });

        const comment = await h.forge.getComment(2_481_516_402);

        expect(comment).toEqual({
          id: 2_481_516_402,
          issueNumber: 12,
          author: "miklospocsaji",
          body: "/approve\r\nLooks good.",
          createdAt: expect.any(Date) as unknown,
        });
      });

      it("rejects a missing comment with a not-found ForgeError", async () => {
        const h = setup();

        const error = await h.forge.getComment(404).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ForgeError);
        expect(error).toMatchObject({ kind: "not-found" });
      });
    });

    describe("branchExists", () => {
      it("is true for the default branch and a pushed branch, false otherwise", async () => {
        const h = setup();
        h.setBranch("fix-something", h.otherSha);

        expect(await h.forge.branchExists(h.defaultBranch)).toBe(true);
        expect(await h.forge.branchExists("fix-something")).toBe(true);
        expect(await h.forge.branchExists("add-import-kindle-vocab-db")).toBe(false);
      });
    });

    describe("branchHead", () => {
      it("is the branch's head commit, or undefined for a branch that does not exist", async () => {
        const h = setup();
        h.setBranch("fix-something", h.otherSha);

        expect(await h.forge.branchHead(h.defaultBranch)).toBe(h.defaultSha);
        expect(await h.forge.branchHead("fix-something")).toBe(h.otherSha);
        expect(await h.forge.branchHead("add-import-kindle-vocab-db")).toBeUndefined();
      });
    });

    describe("createBranch", () => {
      it("creates the branch at the default branch's head", async () => {
        const h = setup();

        const result = await h.forge.createBranch("add-import-kindle-vocab-db");

        expect(result).toEqual({ created: true, sha: h.defaultSha });
        expect(h.branchSha("add-import-kindle-vocab-db")).toBe(h.defaultSha);
        expect(await h.forge.branchExists("add-import-kindle-vocab-db")).toBe(true);
        expect(h.branchSha(h.defaultBranch)).toBe(h.defaultSha);
      });

      it("is a no-op if the branch exists, leaving its head where it is", async () => {
        const h = setup();
        h.setBranch("add-import-kindle-vocab-db", h.otherSha);

        const result = await h.forge.createBranch("add-import-kindle-vocab-db");

        expect(result).toEqual({ created: false, sha: h.otherSha });
        expect(h.branchSha("add-import-kindle-vocab-db")).toBe(h.otherSha);
      });

      it("is a no-op the second time it is called for a branch", async () => {
        const h = setup();

        await h.forge.createBranch("add-import-kindle-vocab-db");
        const again = await h.forge.createBranch("add-import-kindle-vocab-db");

        expect(again).toEqual({ created: false, sha: h.defaultSha });
      });
    });

    describe("pull requests", () => {
      const opened: ContractPullRequest = {
        head: "add-import-kindle-vocab-db",
        base: "",
        title: "add-import-kindle-vocab-db: Import Kindle vocab.db",
        body: "Closes #12\n\n- [x] 1.1 Parse the words",
      };

      it("opens a pull request from a branch to the default branch, and finds it by its head", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const request = { ...opened, base: h.defaultBranch };

        expect(await h.forge.findPullRequest(opened.head)).toBeUndefined();
        const pr = await h.forge.openPullRequest(request);

        expect(pr).toEqual({ ...request, number: expect.any(Number) as unknown, url: expect.stringMatching(/\S/) as unknown });
        expect(await h.forge.findPullRequest(opened.head)).toEqual(pr);
        expect(await h.forge.findPullRequest("add-something-else")).toBeUndefined();
        expect(h.pullRequests()).toEqual([request]);
      });

      it("rejects a second pull request for the same head with a ForgeError, keeping the first", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const request = { ...opened, base: h.defaultBranch };
        const first = await h.forge.openPullRequest(request);

        const error = await h.forge.openPullRequest({ ...request, title: "again" }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ForgeError);
        expect(error).toMatchObject({ kind: "failed" });
        expect(h.pullRequests()).toEqual([request]);
        expect(await h.forge.findPullRequest(opened.head)).toEqual(first);
      });

      it("posts a COMMENT review on a pull request and lists it as the bot's, in order", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const pr = await h.forge.openPullRequest({ ...opened, base: h.defaultBranch });
        expect(await h.forge.listReviews(pr.number)).toEqual([]);

        const first = await h.forge.createReview({ number: pr.number, body: "Approved with one minor finding.\n\n<!-- factory-review: 7 -->", event: "COMMENT" });
        await h.forge.createReview({ number: pr.number, body: "Second.", event: "COMMENT" });

        expect(first).toMatchObject({ id: expect.any(Number) as unknown, state: "COMMENTED", body: "Approved with one minor finding.\n\n<!-- factory-review: 7 -->" });
        const reviews = await h.forge.listReviews(pr.number);
        expect(reviews.map((review) => [review.body, review.state])).toEqual([
          ["Approved with one minor finding.\n\n<!-- factory-review: 7 -->", "COMMENTED"],
          ["Second.", "COMMENTED"],
        ]);
        expect(reviews[0]).toEqual(first);
        expect(reviews.every((review) => review.author === reviews[0]?.author && review.author.endsWith("[bot]"))).toBe(true);
      });

      it("rejects a review on a pull request that does not exist with a not-found ForgeError", async () => {
        const h = setup();
        const error = await h.forge.createReview({ number: 4242, body: "x", event: "COMMENT" }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ForgeError);
        expect(error).toMatchObject({ kind: "not-found" });
        await expect(h.forge.listReviews(4242)).rejects.toMatchObject({ kind: "not-found" });
      });

      it("rejects a pull request from a branch that does not exist", async () => {
        const h = setup();

        const error = await h.forge.openPullRequest({ ...opened, base: h.defaultBranch }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ForgeError);
        expect(h.pullRequests()).toEqual([]);
      });

      it("reads an open pull request by its number: its state, head and URL (add-acceptance-release)", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const pr = await h.forge.openPullRequest({ ...opened, base: h.defaultBranch });

        expect(await h.forge.getPullRequest(pr.number)).toEqual({
          number: pr.number,
          head: opened.head,
          base: h.defaultBranch,
          url: pr.url,
          state: "open",
          merged: false,
          mergeCommitSha: null,
          headSha: h.otherSha,
          headRef: opened.head,
          baseRef: h.defaultBranch,
          title: opened.title,
          body: opened.body,
        });
        await expect(h.forge.getPullRequest(4242)).rejects.toMatchObject({ kind: "not-found" });
      });

      it("rewrites a pull request's body, and nothing else", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const pr = await h.forge.openPullRequest({ ...opened, base: h.defaultBranch });

        await h.forge.updatePullRequest(pr.number, { body: "Closes #12\n\n- [x] 1.1 Parse the words\n- [x] 1.2 Store them" });

        expect(await h.forge.findPullRequest(opened.head)).toEqual({ ...pr, body: "Closes #12\n\n- [x] 1.1 Parse the words\n- [x] 1.2 Store them" });
        expect((await h.forge.getPullRequest(pr.number)).body).toBe("Closes #12\n\n- [x] 1.1 Parse the words\n- [x] 1.2 Store them");
        await expect(h.forge.updatePullRequest(4242, { body: "x" })).rejects.toMatchObject({ kind: "not-found" });
      });

      it("merges a pull request with a merge commit onto its base, guarded by its head", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const pr = await h.forge.openPullRequest({ ...opened, base: h.defaultBranch });

        const merged = await h.forge.mergePullRequest(pr.number, { sha: h.otherSha, title: "Merge #12: add-import-kindle-vocab-db" });

        expect(merged.sha).toMatch(/^[0-9a-f]{40}$/);
        expect(h.branchSha(h.defaultBranch)).toBe(merged.sha);
        expect(await h.forge.getPullRequest(pr.number)).toMatchObject({ state: "closed", merged: true, mergeCommitSha: merged.sha, headSha: h.otherSha });
        // A merged pull request is found by its head, once it is no longer open (add-acceptance-release, decision 17).
        expect(await h.forge.findPullRequest(opened.head)).toBeUndefined();
        expect(await h.forge.findMergedPullRequest(opened.head)).toMatchObject({ number: pr.number, merged: true, mergeCommitSha: merged.sha });
        expect(await h.forge.findMergedPullRequest("add-something-else")).toBeUndefined();
        expect(await h.forge.findPullRequest(opened.head)).toBeUndefined();
      });

      it("refuses to merge a pull request whose head moved, merging nothing", async () => {
        const h = setup();
        h.setBranch(opened.head, h.otherSha);
        const pr = await h.forge.openPullRequest({ ...opened, base: h.defaultBranch });
        // Someone pushed after the commit the merge was meant for.
        h.setBranch(opened.head, h.defaultSha);

        const error = await h.forge.mergePullRequest(pr.number, { sha: h.otherSha, title: "Merge" }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ForgeError);
        expect(error).toMatchObject({ kind: "failed", status: 409 });
        expect(h.branchSha(h.defaultBranch)).toBe(h.defaultSha);
        expect(await h.forge.getPullRequest(pr.number)).toMatchObject({ state: "open", merged: false, mergeCommitSha: null });
        expect(await h.forge.findMergedPullRequest(opened.head)).toBeUndefined();
      });

      it("reads a commit with no checks as having none", async () => {
        const h = setup();
        expect(await h.forge.commitChecks(h.defaultSha)).toEqual([]);
      });
    });
  });
}
