// The reviewer's input folder (add-reviewer task 4.1): a temp remote with a default branch and a
// change branch, two built tasks, the real local ledger and an FsStore.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { GatesResult, PlanResult } from "@ceh/factory-artifacts";
import { describe, expect, it } from "vitest";
import { ensureWorktree } from "../src/git.ts";
import { removeReviewInput, reviewInputDir, writeReviewInput } from "../src/review.ts";
import { buildTask, CODE, codeFor, currentWorkItem, SOURCE, TESTS, testsFor, useBuildHarness } from "./build-harness.ts";
import { CHANGE_ID, git, ISSUE, plannedWorkItem, remoteHead, useWorkItemFixture } from "./work-item-fixture.ts";
import { testTarget } from "@ceh/factory-target/testing";

const TARGET = testTarget();
const f = useWorkItemFixture("review_input");
const builds = useBuildHarness(f);

/** Both tasks of the fixture's plan, built and ticked. */
async function builtWorkItem() {
  await plannedWorkItem(f);
  const h = builds.create([TESTS, CODE, testsFor("app/domain/test/books.test.ts", "app/domain/src/books.ts", "Books are imported"), codeFor("app/domain/src/books.ts")]);
  expect((await buildTask(f, h, "1.1")).at(-1)?.kind).toBe("done");
  expect((await buildTask(f, h, "1.2")).at(-1)?.kind).toBe("done");
}

/** A commit on the default branch after the change branch left it. */
function advanceMaster(): void {
  const seed = join(f.root, "later");
  git(f.root, "clone", "--quiet", f.remote, seed);
  execFileSync("sh", ["-c", "mkdir -p docs && echo later > docs/later.md"], { cwd: seed });
  git(seed, "add", "-A");
  git(seed, "commit", "-m", "later on master");
  git(seed, "push", "--quiet", "origin", "master");
}

describe("the reviewer's input folder", { timeout: 60_000 }, () => {
  it("Scenario: Reviewer sees the whole repository and what changed", async () => {
    await builtWorkItem();
    advanceMaster();
    const workItem = await currentWorkItem(f);
    const worktree = await ensureWorktree({ repo: f.repo, changeId: CHANGE_ID, branch: CHANGE_ID, home: f.home });
    const { ctx } = builds.review([]);

    const input = await writeReviewInput(ctx, workItem, worktree, 1);

    // Beside the clone and the worktrees, numbered by the reviewer attempt.
    expect(input.dir).toBe(reviewInputDir(f.home, CHANGE_ID, 1));
    expect(input.dir).toBe(join(f.home, "review", CHANGE_ID, "1"));
    expect(input.commit).toBe(remoteHead(f));
    expect(readdirSync(input.dir).sort()).toEqual(["README.md", "diff.patch", "gates", "issue.md", "tasks.json"]);

    // The diff runs from the merge base to the branch head: the change's commits, nothing of master's later commit.
    const diff = readFileSync(join(input.dir, "diff.patch"), "utf8");
    expect(diff).toContain(`+++ b/${SOURCE}`);
    expect(diff).toContain("+++ b/app/domain/src/books.ts");
    expect(diff).toContain(`+++ b/openspec/changes/${CHANGE_ID}/proposal.md`);
    expect(diff).not.toContain("docs/later.md");
    expect(diff).not.toContain("README.md");

    // The live plan, as the planner returned it.
    const tasks = PlanResult.parse(JSON.parse(readFileSync(join(input.dir, "tasks.json"), "utf8")));
    expect(tasks.tasks.map((task) => task.id)).toEqual(["1.1", "1.2"]);
    expect(tasks.tasks[0]).toMatchObject({ title: "Parse the lookups", files: [SOURCE], scenarios: ["Lookups are imported"] });

    // Each task's last passed green gates.
    expect(readdirSync(join(input.dir, "gates")).sort()).toEqual(["1.1.json", "1.2.json"]);
    for (const id of ["1.1", "1.2"]) {
      expect(GatesResult.parse(JSON.parse(readFileSync(join(input.dir, "gates", `${id}.json`), "utf8")))).toMatchObject({ mode: "green", passed: true, taskId: id });
    }

    // The issue, labelled as untrusted; the README names the files, the change folder and the contracts.
    const issue = readFileSync(join(input.dir, "issue.md"), "utf8");
    expect(issue).toContain(ISSUE.title);
    expect(issue).toContain(ISSUE.body);
    expect(issue).toMatch(/untrusted/i);
    const readme = readFileSync(join(input.dir, "README.md"), "utf8");
    for (const text of ["diff.patch", "tasks.json", "gates/", "issue.md", `openspec/changes/${CHANGE_ID}/`, TARGET.contracts]) expect(readme, text).toContain(text);

    // Nothing in the folder is writable.
    const modes = (path: string): number => statSync(path).mode & 0o777;
    expect(modes(input.dir)).toBe(0o555);
    expect(modes(join(input.dir, "gates"))).toBe(0o555);
    for (const file of ["README.md", "diff.patch", "issue.md", "tasks.json", "gates/1.1.json", "gates/1.2.json"]) expect(modes(join(input.dir, file)), file).toBe(0o444);

    // Uploaded to the artifact store under the review's prefix.
    const store = builds.store();
    for (const file of ["README.md", "diff.patch", "issue.md", "tasks.json", "gates/1.1.json", "gates/1.2.json"]) {
      expect(await store.exists(`work-items/${CHANGE_ID}/review/1/input/${file}`), file).toBe(true);
    }
    expect(await store.get(`work-items/${CHANGE_ID}/review/1/input/diff.patch`)).toBe(diff);

    // Removed once the review is done, read-only modes and all.
    await removeReviewInput(input.dir);
    expect(() => statSync(input.dir)).toThrow();
  });

  it("writes a fresh folder for a repeated attempt number", async () => {
    await builtWorkItem();
    const workItem = await currentWorkItem(f);
    const worktree = await ensureWorktree({ repo: f.repo, changeId: CHANGE_ID, branch: CHANGE_ID, home: f.home });
    const { ctx } = builds.review([]);
    const first = await writeReviewInput(ctx, workItem, worktree, 2);
    const again = await writeReviewInput(ctx, workItem, worktree, 2);
    expect(again.dir).toBe(first.dir);
    expect(readdirSync(again.dir).sort()).toEqual(["README.md", "diff.patch", "gates", "issue.md", "tasks.json"]);
    await removeReviewInput(again.dir);
  });
});
