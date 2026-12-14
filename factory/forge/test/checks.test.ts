// The checks a merge waits for (add-acceptance-release task 2.4; design.md, decision 12 and
// "Forge"): `commitChecks` on GitHub's check runs and commit statuses, and `checkVerdict`, which
// picks a named check's newest run or status. The combined status is never read.
import { describe, expect, it } from "vitest";
import { checkVerdict, GitHubForge, type CommitCheck } from "../src/index.ts";
import { FakeForge } from "../src/testing.ts";
import { FakeGitHubApi, type ApiCheckRun, type ApiStatus } from "./fake-github-api.ts";

const OWNER = "miklospocsaji";
const REPO = "vocab";
const TOKEN = "gho_fakeTokenForTests0123456789abcdefXYZ";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const JOB = "https://github.com/miklospocsaji/vocab/actions/runs/1/job/2";

function setup(): { api: FakeGitHubApi; forge: GitHubForge } {
  const api = new FakeGitHubApi({ owner: OWNER, repo: REPO, token: TOKEN, defaultBranch: "master", defaultSha: SHA });
  return { api, forge: new GitHubForge({ owner: OWNER, repo: REPO, token: TOKEN, fetch: api.fetch }) };
}

/** A check run as GitHub returns it (task 1.1: vocab's `check`, from GitHub Actions). */
function run(id: number, status: ApiCheckRun["status"], conclusion: ApiCheckRun["conclusion"] = null, name = "check"): ApiCheckRun {
  return { id, name, status, conclusion, html_url: `${JOB}/${String(id)}`, started_at: `2026-12-11T20:${String(id).padStart(2, "0")}:00Z` };
}

function status(id: number, state: ApiStatus["state"], context = "check"): ApiStatus {
  return { id, context, state, target_url: `https://ci.invalid/${String(id)}`, created_at: `2026-12-11T20:${String(id).padStart(2, "0")}:00Z` };
}

describe("GitHubForge.commitChecks", () => {
  it("reads the commit's check runs and statuses, newest first, and never its combined status", async () => {
    const { api, forge } = setup();
    api.checkRuns.set(SHA, [run(1, "completed", "success")]);

    const checks = await forge.commitChecks(SHA);

    expect(checks).toEqual([{ name: "check", source: "check-run", state: "success", url: `${JOB}/1` }]);
    const paths = api.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toEqual([`GET /repos/${OWNER}/${REPO}/commits/${SHA}/check-runs`, `GET /repos/${OWNER}/${REPO}/commits/${SHA}/statuses`]);
    expect(api.requests[0]?.query).toMatchObject({ filter: "all" });
  });

  it("a commit with no statuses whose combined state is pending, while its named check run succeeded, can be merged", async () => {
    const { api, forge } = setup();
    // As on vocab's master (task 1.1): the combined status says pending with no status at all.
    api.combinedState = "pending";
    api.checkRuns.set(SHA, [run(1, "completed", "success")]);

    expect(checkVerdict(await forge.commitChecks(SHA), "check")).toEqual({ name: "check", state: "success", url: `${JOB}/1` });
    expect(api.requests.some((r) => r.path.endsWith("/status"))).toBe(false);
  });

  it.each<[string, ApiCheckRun, CommitCheck["state"]]>([
    ["queued", run(1, "queued"), "pending"],
    ["in progress", run(1, "in_progress"), "pending"],
    ["succeeded", run(1, "completed", "success"), "success"],
    ["neutral", run(1, "completed", "neutral"), "success"],
    ["skipped", run(1, "completed", "skipped"), "success"],
    ["failed", run(1, "completed", "failure"), "failure"],
    ["cancelled", run(1, "completed", "cancelled"), "failure"],
    ["timed out", run(1, "completed", "timed_out"), "failure"],
    ["waiting for an action", run(1, "completed", "action_required"), "failure"],
  ])("maps a check run that is %s", async (_what, checkRun, state) => {
    const { api, forge } = setup();
    api.checkRuns.set(SHA, [checkRun]);
    expect((await forge.commitChecks(SHA))[0]?.state).toBe(state);
  });

  it.each<[ApiStatus["state"], CommitCheck["state"]]>([
    ["pending", "pending"],
    ["success", "success"],
    ["failure", "failure"],
    ["error", "failure"],
  ])("maps a commit status that is %s", async (state, expected) => {
    const { api, forge } = setup();
    api.statuses.set(SHA, [status(1, state)]);
    expect(await forge.commitChecks(SHA)).toEqual([{ name: "check", source: "status", state: expected, url: "https://ci.invalid/1" }]);
  });

  it("lists check runs newest first, so a re-run comes before the run it replaced", async () => {
    const { api, forge } = setup();
    api.checkRuns.set(SHA, [run(3, "completed", "failure"), run(7, "completed", "success"), run(5, "completed", "success", "lint")]);

    expect((await forge.commitChecks(SHA)).map((check) => [check.name, check.url])).toEqual([
      ["check", `${JOB}/7`],
      ["lint", `${JOB}/5`],
      ["check", `${JOB}/3`],
    ]);
  });
});

describe("checkVerdict", () => {
  const check = (state: CommitCheck["state"], url: string, source: CommitCheck["source"] = "check-run", name = "check"): CommitCheck => ({ name, source, state, url });

  it("is success when the named check succeeded", () => {
    expect(checkVerdict([check("success", "u1")], "check")).toEqual({ name: "check", state: "success", url: "u1" });
  });

  it("is pending while the named check is pending", () => {
    expect(checkVerdict([check("pending", "u1")], "check")).toEqual({ name: "check", state: "pending", url: "u1" });
  });

  it("is failure when the named check failed, with its link", () => {
    expect(checkVerdict([check("failure", "u1")], "check")).toEqual({ name: "check", state: "failure", url: "u1" });
  });

  it("is missing when no check or status has the name", () => {
    expect(checkVerdict([check("success", "u1", "check-run", "lint")], "check")).toEqual({ name: "check", state: "missing" });
    expect(checkVerdict([], "check")).toEqual({ name: "check", state: "missing" });
  });

  it("takes a commit status of that name as the check", () => {
    expect(checkVerdict([check("success", "u2", "status")], "check")).toEqual({ name: "check", state: "success", url: "u2" });
  });

  it("lets a re-run's newest run decide, failed or succeeded", () => {
    expect(checkVerdict([check("success", "new"), check("failure", "old")], "check")).toEqual({ name: "check", state: "success", url: "new" });
    expect(checkVerdict([check("failure", "new"), check("success", "old")], "check")).toEqual({ name: "check", state: "failure", url: "new" });
    expect(checkVerdict([check("pending", "new"), check("success", "old")], "check")).toEqual({ name: "check", state: "pending", url: "new" });
  });

  it("needs both a check run and a status of the same name to succeed", () => {
    expect(checkVerdict([check("success", "run"), check("failure", "status", "status")], "check")).toEqual({ name: "check", state: "failure", url: "status" });
    expect(checkVerdict([check("pending", "status", "status"), check("success", "run")], "check")).toEqual({ name: "check", state: "pending", url: "status" });
  });
});

describe("FakeForge.commitChecks", () => {
  it("serves the checks a test sets, newest first", async () => {
    const forge = new FakeForge();
    forge.setChecks(SHA, [{ name: "check", source: "check-run", state: "pending", url: "u" }]);
    expect(await forge.commitChecks(SHA)).toEqual([{ name: "check", source: "check-run", state: "pending", url: "u" }]);
    expect(await forge.commitChecks("f".repeat(40))).toEqual([]);
  });
});
