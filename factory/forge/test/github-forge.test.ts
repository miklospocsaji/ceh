import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForgeError, GitHubForge, type GitHubForgeOptions, type RunGit } from "../src/index.ts";
import { FakeGitHubApi } from "./fake-github-api.ts";
import { describeForgeContract } from "./forge-contract.ts";

const OWNER = "miklospocsaji";
const REPO = "vocab";
const TOKEN = "gho_fakeTokenForTests0123456789abcdefXYZ";
const DEFAULT_BRANCH = "main";
const DEFAULT_SHA = "0123456789abcdef0123456789abcdef01234567";

function setup(overrides: Partial<GitHubForgeOptions> = {}) {
  const api = new FakeGitHubApi({ owner: OWNER, repo: REPO, token: TOKEN, defaultBranch: DEFAULT_BRANCH, defaultSha: DEFAULT_SHA });
  const logged: string[] = [];
  const log = {
    debug: (m: string) => logged.push(m),
    info: (m: string) => logged.push(m),
    warn: (m: string) => logged.push(m),
    error: (m: string) => logged.push(m),
  };
  const forge = new GitHubForge({ owner: OWNER, repo: REPO, token: TOKEN, fetch: api.fetch, log, ...overrides });
  return { api, forge, logged };
}

const issue = (number: number, title = "Import Kindle vocab.db", body: string | null = "Read vocab.db") => ({ number, title, body, state: "open" as const });

describeForgeContract("GitHubForge", () => {
  const { api, forge } = setup();
  return {
    forge,
    defaultBranch: DEFAULT_BRANCH,
    defaultSha: DEFAULT_SHA,
    otherSha: "1111111111111111111111111111111111111111",
    addIssue: (i) => api.issues.set(i.number, i),
    addComment: (c) => api.issueComments.set(c.id, { ...c, createdAt: "2026-11-16T20:00:00Z" }),
    setBranch: (branch, sha) => api.branches.set(branch, sha),
    comments: (n) => api.comments.get(n) ?? [],
    branchSha: (branch) => api.branches.get(branch),
    pullRequests: () => api.pullRequests.map(({ head, base, title, body }) => ({ head, base, title, body })),
  };
});

describe("GitHubForge", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never touches the network: every call goes through the injected fetch", async () => {
    const globalFetch = vi.fn(() => Promise.reject(new Error("network used")));
    vi.stubGlobal("fetch", globalFetch);
    const { api, forge } = setup();
    api.issues.set(12, issue(12));

    await forge.getIssue(12);
    await forge.comment(12, "hi");
    await forge.branchExists("add-x");
    await forge.createBranch("add-x");

    expect(globalFetch).not.toHaveBeenCalled();
    expect(api.requests.length).toBeGreaterThanOrEqual(4);
  });

  it("calls the repository's endpoints with the token as the Authorization header", async () => {
    const { api, forge } = setup();
    api.issues.set(12, issue(12));

    await forge.getIssue(12);
    await forge.comment(12, "hello");

    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /repos/${OWNER}/${REPO}/issues/12`, `POST /repos/${OWNER}/${REPO}/issues/12/comments`]);
    expect(api.requests.every((r) => r.authorization === `token ${TOKEN}`)).toBe(true);
    expect(api.requests[1]?.body).toEqual({ body: "hello" });
  });

  it("creates the branch from the head of the repository's default branch, whatever it is called", async () => {
    const { api, forge } = setup();

    await forge.createBranch("add-x");

    expect(api.requests.find((r) => r.method === "POST")).toMatchObject({
      path: `/repos/${OWNER}/${REPO}/git/refs`,
      body: { ref: "refs/heads/add-x", sha: DEFAULT_SHA },
    });
  });

  it("treats a branch created by someone else between the check and the create as existing", async () => {
    const { api, forge } = setup();
    const racedSha = "2222222222222222222222222222222222222222";
    api.intercept = (request) => {
      if (request.method !== "POST" || !request.path.endsWith("/git/refs")) return undefined;
      api.branches.set("add-x", racedSha);
      return new Response(JSON.stringify({ message: "Reference already exists" }), { status: 422, headers: { "content-type": "application/json" } });
    };

    expect(await forge.createBranch("add-x")).toEqual({ created: false, sha: racedSha });
  });

  it("opens pull requests and finds open ones by head through the pulls endpoints", async () => {
    const { api, forge } = setup();
    api.branches.set("add-x", "3333333333333333333333333333333333333333");

    await forge.findPullRequest("add-x");
    await forge.openPullRequest({ head: "add-x", base: DEFAULT_BRANCH, title: "add-x", body: "Closes #12" });
    const found = await forge.findPullRequest("add-x");

    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /repos/${OWNER}/${REPO}/pulls`,
      `POST /repos/${OWNER}/${REPO}/pulls`,
      `GET /repos/${OWNER}/${REPO}/pulls`,
    ]);
    expect(api.requests[0]?.query).toMatchObject({ head: `${OWNER}:add-x`, state: "open" });
    expect(api.requests[1]?.body).toEqual({ head: "add-x", base: DEFAULT_BRANCH, title: "add-x", body: "Closes #12" });
    expect(api.requests.every((r) => r.authorization === `token ${TOKEN}`)).toBe(true);
    expect(found).toEqual({ number: 100, url: `https://github.com/${OWNER}/${REPO}/pull/100`, head: "add-x", base: DEFAULT_BRANCH, title: "add-x", body: "Closes #12" });
  });

  it("posts and lists reviews through the pull request reviews endpoints, with the event COMMENT", async () => {
    const { api, forge } = setup();
    api.branches.set("add-x", "1111111111111111111111111111111111111111");
    const pr = await forge.openPullRequest({ head: "add-x", base: DEFAULT_BRANCH, title: "t", body: "b" });
    api.requests.length = 0;

    await forge.createReview({ number: pr.number, body: "Review body", event: "COMMENT" });
    const reviews = await forge.listReviews(pr.number);

    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`POST /repos/${OWNER}/${REPO}/pulls/${String(pr.number)}/reviews`, `GET /repos/${OWNER}/${REPO}/pulls/${String(pr.number)}/reviews`]);
    expect(api.requests[0]?.body).toEqual({ body: "Review body", event: "COMMENT" });
    expect(reviews).toEqual([{ id: expect.any(Number) as unknown, author: "ceh-app[bot]", body: "Review body", state: "COMMENTED" }]);
  });

  it("reads, rewrites and merges a pull request through the pulls endpoints, merging with a merge commit guarded by the head (add-acceptance-release)", async () => {
    const { api, forge } = setup();
    api.branches.set("add-x", "3333333333333333333333333333333333333333");
    const pr = await forge.openPullRequest({ head: "add-x", base: DEFAULT_BRANCH, title: "add-x", body: "" });
    api.requests.length = 0;

    await forge.getPullRequest(pr.number);
    await forge.updatePullRequest(pr.number, { body: "new body" });
    const merged = await forge.mergePullRequest(pr.number, { sha: "3333333333333333333333333333333333333333", title: "Merge #12" });

    const path = `/repos/${OWNER}/${REPO}/pulls/${String(pr.number)}`;
    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET ${path}`, `PATCH ${path}`, `PUT ${path}/merge`]);
    expect(api.requests[1]?.body).toEqual({ body: "new body" });
    expect(api.requests[2]?.body).toEqual({ sha: "3333333333333333333333333333333333333333", merge_method: "merge", commit_title: "Merge #12" });
    expect(merged.sha).toBe(api.branches.get(DEFAULT_BRANCH));
  });

  it("rejects a merge GitHub refuses, such as for a protection rule, with its message and status", async () => {
    const { api, forge } = setup();
    api.branches.set("add-x", "3333333333333333333333333333333333333333");
    const pr = await forge.openPullRequest({ head: "add-x", base: DEFAULT_BRANCH, title: "add-x", body: "" });
    api.intercept = (request) =>
      request.method === "PUT" ? new Response(JSON.stringify({ message: "Required status check \"check\" is expected." }), { status: 405, headers: { "content-type": "application/json" } }) : undefined;

    const error = await forge.mergePullRequest(pr.number, { sha: "3333333333333333333333333333333333333333", title: "Merge" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "failed", status: 405 });
    expect((error as Error).message).toContain('Required status check "check" is expected.');
  });

  it("finds no pull request once the open one is closed", async () => {
    const { api, forge } = setup();
    api.branches.set("add-x", "3333333333333333333333333333333333333333");
    await forge.openPullRequest({ head: "add-x", base: DEFAULT_BRANCH, title: "add-x", body: "" });
    for (const pr of api.pullRequests) pr.state = "closed";

    expect(await forge.findPullRequest("add-x")).toBeUndefined();
  });

  it("rejects a pull request number as not-found, since it is not an issue", async () => {
    const { api, forge } = setup();
    api.issues.set(7, { ...issue(7), pullRequest: true });

    const error = await forge.getIssue(7).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "not-found" });
  });

  it("reads a comment by its id from the issue comments endpoint, taking the issue number from its issue URL", async () => {
    const { api, forge } = setup();
    api.issueComments.set(2_481_516_402, { id: 2_481_516_402, issueNumber: 12, author: OWNER, body: "/status", createdAt: "2026-11-16T20:00:00Z" });

    const comment = await forge.getComment(2_481_516_402);

    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /repos/${OWNER}/${REPO}/issues/comments/2481516402`]);
    expect(api.requests[0]?.authorization).toBe(`token ${TOKEN}`);
    expect(comment).toEqual({ id: 2_481_516_402, issueNumber: 12, author: OWNER, body: "/status", createdAt: new Date("2026-11-16T20:00:00Z") });
  });

  it("never puts the token into a failed getComment's error", async () => {
    const { api, forge } = setup();
    api.intercept = () => new Response(JSON.stringify({ message: `Server Error for ${TOKEN}` }), { status: 500, headers: { "content-type": "application/json" } });

    const error = await forge.getComment(7).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "failed", status: 500 });
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it("rejects a bad token with an unauthorized ForgeError", async () => {
    const { api, forge } = setup({ token: "gho_wrong" });
    api.issues.set(12, issue(12));

    const error = await forge.getIssue(12).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "unauthorized", status: 401 });
  });

  it("rejects a server error with a failed ForgeError that carries the status", async () => {
    const { api, forge } = setup();
    api.intercept = () => new Response(JSON.stringify({ message: "Server Error" }), { status: 500, headers: { "content-type": "application/json" } });

    const error = await forge.comment(12, "hi").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "failed", status: 500 });
  });

  it("never logs or exposes the token, not even in errors", async () => {
    const { api, forge, logged } = setup();
    api.issues.set(12, issue(12));

    await forge.getIssue(12);
    await forge.comment(12, "hi");
    await forge.createBranch("add-x");
    api.intercept = () => new Response(JSON.stringify({ message: "Server Error" }), { status: 500, headers: { "content-type": "application/json" } });
    const error = await forge.getIssue(12).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line).not.toContain(TOKEN);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect(inspect(forge, { depth: Infinity, showHidden: true })).not.toContain(TOKEN);
    expect(JSON.stringify(forge)).not.toContain(TOKEN);
  });
});

describe("GitHubForge.pushBranch", () => {
  interface GitCall {
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }

  function recordingGit() {
    const calls: GitCall[] = [];
    const git: RunGit = (args, options) => {
      calls.push({ args, ...options });
      return Promise.resolve();
    };
    return { calls, git };
  }

  beforeEach(() => {
    // Keep the owner's and the system's git config (credential helpers above all) out of the tests.
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("pushes the branch to the repository's plain HTTPS URL, with no token in the URL or the arguments", async () => {
    const { calls, git } = recordingGit();
    const { forge } = setup({ git });

    await forge.pushBranch({ worktree: "/work/add-x", branch: "add-x" });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.cwd).toBe("/work/add-x");
    const args = call?.args ?? [];
    expect(args.slice(args.indexOf("push"))).toEqual(["push", `https://github.com/${OWNER}/${REPO}.git`, "refs/heads/add-x:refs/heads/add-x"]);
    for (const arg of args) expect(arg).not.toContain(TOKEN);
    expect(call?.env["GIT_TERMINAL_PROMPT"]).toBe("0");
  });

  it("supplies the token only through its own credential helper, after clearing inherited ones", async () => {
    const { calls, git } = recordingGit();
    const { forge } = setup({ git });

    await forge.pushBranch({ worktree: "/work/add-x", branch: "add-x" });

    const call = calls[0];
    expect(call).toBeDefined();
    if (call === undefined) return;
    const config = call.args.slice(0, call.args.indexOf("push"));
    const helpers = config.filter((arg) => arg.startsWith("credential.helper="));
    expect(helpers[0]).toBe("credential.helper=");
    expect(helpers).toHaveLength(2);

    // Ask git itself, with the same config and environment, what credentials it would send.
    const filled = execFileSync("git", [...config, "credential", "fill"], {
      env: call.env,
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
    });
    expect(filled).toContain("username=x-access-token\n");
    expect(filled).toContain(`password=${TOKEN}\n`);
  });

  it("rejects a failed push with a failed ForgeError that does not contain the token", async () => {
    const git: RunGit = () => Promise.reject(new Error("remote: Permission denied\nfatal: unable to access"));
    const { forge } = setup({ git });

    const error = await forge.pushBranch({ worktree: "/work/add-x", branch: "add-x" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "failed" });
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain(TOKEN);
  });

  it("really pushes with the default git runner (to a local file remote, so no network)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-forge-")));
    try {
      const run = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
      const remote = join(root, "hosts", OWNER, `${REPO}.git`);
      mkdirSync(remote, { recursive: true });
      run(remote, "init", "--bare", "-b", DEFAULT_BRANCH);
      const worktree = join(root, "work");
      run(root, "init", "-b", "add-x", worktree);
      writeFileSync(join(worktree, "README.md"), "# vocab\n");
      run(worktree, "add", "-A");
      run(worktree, "commit", "-m", "initial");
      const sha = run(worktree, "rev-parse", "HEAD");
      const { forge } = setup({ gitBaseUrl: `file://${join(root, "hosts")}` });

      await forge.pushBranch({ worktree, branch: "add-x" });

      expect(run(remote, "rev-parse", "refs/heads/add-x")).toBe(sha);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("GitHubForge.pushCommit (add-test-deploy task 4.2)", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  function recordingGit() {
    const calls: { args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
    const git: RunGit = (args, options) => {
      calls.push({ args, ...options });
      return Promise.resolve();
    };
    return { calls, git };
  }

  beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("forces one commit onto the one branch it is given, and nothing else", async () => {
    const { calls, git } = recordingGit();
    const { forge } = setup({ git });

    await forge.pushCommit({ worktree: "/work/test", commit: SHA, branch: "test" });

    expect(calls).toHaveLength(1);
    const args = calls[0]?.args ?? [];
    // The force is the refspec's `+`, which applies to that ref alone: no flag that forces every ref.
    expect(args.slice(args.indexOf("push"))).toEqual(["push", "--no-verify", `https://github.com/${OWNER}/${REPO}.git`, `+${SHA}:refs/heads/test`]);
    for (const flag of ["--force", "-f", "--mirror", "--all", "--tags", "--prune", "--delete"]) expect(args).not.toContain(flag);
    for (const arg of args) expect(arg).not.toContain(TOKEN);
    expect(calls[0]?.cwd).toBe("/work/test");
  });

  it.each([
    ["a branch that is a refspec", SHA, "master:refs/heads/test"],
    ["a branch with a glob", SHA, "refs/heads/*"],
    ["a branch with a leading +", SHA, "+test"],
    ["a branch with ..", SHA, "a..b"],
    ["a commit that is not a full sha", "HEAD", "test"],
    ["a commit with a refspec", `${SHA}:refs/heads/master`, "test"],
  ])("refuses %s, running no git", async (_what, commit, branch) => {
    const { calls, git } = recordingGit();
    const { forge } = setup({ git });

    await expect(forge.pushCommit({ worktree: "/work/test", commit, branch })).rejects.toBeInstanceOf(ForgeError);
    expect(calls).toEqual([]);
  });

  it("rejects a failed push with a failed ForgeError that does not contain the token", async () => {
    const git: RunGit = () => Promise.reject(new Error(`remote: Permission denied to x-access-token:${TOKEN}\nfatal: unable to access`));
    const { forge } = setup({ git });

    const error = await forge.pushCommit({ worktree: "/work/test", commit: SHA, branch: "test" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "failed" });
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain(TOKEN);
  });

  it("really replaces the branch's history on a local file remote, leaving every other branch as it was", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-forge-")));
    try {
      const run = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
      const remote = join(root, "hosts", OWNER, `${REPO}.git`);
      mkdirSync(remote, { recursive: true });
      run(remote, "init", "--bare", "-b", DEFAULT_BRANCH);
      const worktree = join(root, "work");
      run(root, "init", "-b", DEFAULT_BRANCH, worktree);
      writeFileSync(join(worktree, "README.md"), "# vocab\n");
      run(worktree, "add", "-A");
      run(worktree, "commit", "-m", "initial");
      const base = run(worktree, "rev-parse", "HEAD");
      run(worktree, "push", remote, `${DEFAULT_BRANCH}:refs/heads/${DEFAULT_BRANCH}`, `${DEFAULT_BRANCH}:refs/heads/test`);
      // test moves on with an old change, then gets a commit that does not descend from it.
      run(worktree, "commit", "--allow-empty", "-m", "old change");
      run(worktree, "push", remote, `${DEFAULT_BRANCH}:refs/heads/test`);
      run(worktree, "checkout", "--detach", base);
      run(worktree, "commit", "--allow-empty", "-m", "new change");
      const fresh = run(worktree, "rev-parse", "HEAD");
      const { forge } = setup({ gitBaseUrl: `file://${join(root, "hosts")}` });

      await forge.pushCommit({ worktree, commit: fresh, branch: "test" });

      expect(run(remote, "rev-parse", "refs/heads/test")).toBe(fresh);
      expect(run(remote, "rev-parse", `refs/heads/${DEFAULT_BRANCH}`)).toBe(base);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("GitHubForge.clone", () => {
  interface GitCall {
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }

  function recordingGit() {
    const calls: GitCall[] = [];
    const git: RunGit = (args, options) => {
      calls.push({ args, ...options });
      return Promise.resolve();
    };
    return { calls, git };
  }

  beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("clones the repository's plain HTTPS URL without blobs, with the token only in its credential helper", async () => {
    const { calls, git } = recordingGit();
    const { forge } = setup({ git });

    await forge.clone("/tmp/task/repo");

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    if (call === undefined) return;
    expect(call.cwd).toBe("/tmp/task");
    const at = call.args.indexOf("clone");
    expect(call.args.slice(at)).toEqual(["clone", "--filter=blob:none", `https://github.com/${OWNER}/${REPO}.git`, "/tmp/task/repo"]);
    for (const arg of call.args) expect(arg).not.toContain(TOKEN);
    expect(call.env["GIT_TERMINAL_PROMPT"]).toBe("0");

    const config = call.args.slice(0, at);
    const helpers = config.filter((arg) => arg.startsWith("credential.helper="));
    expect(helpers[0]).toBe("credential.helper=");
    expect(helpers).toHaveLength(2);
    const filled = execFileSync("git", [...config, "credential", "fill"], {
      env: call.env,
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
    });
    expect(filled).toContain(`password=${TOKEN}\n`);
  });

  it("rejects a failed clone with a failed ForgeError that does not contain the token", async () => {
    const git: RunGit = () => Promise.reject(new Error(`fatal: Authentication failed for 'https://x-access-token:${TOKEN}@github.com/'`));
    const { forge } = setup({ git });

    const error = await forge.clone("/tmp/task/repo").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ kind: "failed" });
    expect((error as Error).message).toMatch(/cloning .*failed/);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain(TOKEN);
  });

  it("really clones with the default git runner (from a local file remote), and stores no credential in the clone", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-forge-")));
    try {
      const run = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
      const remote = join(root, "hosts", OWNER, `${REPO}.git`);
      mkdirSync(remote, { recursive: true });
      run(remote, "init", "--bare", "-b", DEFAULT_BRANCH);
      // Partial clones need the server to allow filters.
      run(remote, "config", "uploadpack.allowFilter", "true");
      const seed = join(root, "seed");
      run(root, "clone", remote, seed);
      writeFileSync(join(seed, "README.md"), "# vocab\n");
      run(seed, "add", "-A");
      run(seed, "commit", "-m", "initial");
      run(seed, "push", "origin", DEFAULT_BRANCH);
      const { forge } = setup({ gitBaseUrl: `file://${join(root, "hosts")}` });
      const clone = join(root, "clone");

      await forge.clone(clone);

      expect(run(clone, "rev-parse", "HEAD")).toBe(run(remote, "rev-parse", `refs/heads/${DEFAULT_BRANCH}`));
      expect(run(clone, "remote", "get-url", "origin")).toBe(`file://${remote}`);
      expect(run(clone, "config", "--local", "--list")).not.toContain("credential");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
