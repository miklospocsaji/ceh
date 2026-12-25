// The interim forms of a design (add-interim-contracts tasks 2.2 and 2.3): the table in design.md, and the ledger's.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeAttempt, createWorkItem, openAttempt } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { changedFilesSince } from "../src/git.ts";
import { interimFormProblems, latestInterimForms, tableIds } from "../src/interim-forms.ts";
import { git, useWorkItemFixture } from "./work-item-fixture.ts";

const HEAD = ["| id | file | interim form | final form | waits for |", "| --- | :--- | --- | --- | --- |"];
const section = (...lines: string[]): string => ["# Design", "", "## Contracts", "", "browse.ts changed.", "", "### Interim forms", "", ...lines, "", "## Risks", "", "| I9 | not a form |", ""].join("\n");
const form = (id: string, file = "app/contracts/src/browse.ts") => ({ id, file, interim: "optional", final: "required", waitsFor: "listWords" });

describe("tableIds", () => {
  it("reads the first column, with or without backticks", () => {
    expect(tableIds(section(...HEAD, "| I1 | a.ts | `a \\| b` | c | d |", "| `I2` | b.ts | a | b | c |"))).toEqual(["I1", "I2"]);
    expect(tableIds(section("id | file", "--- | ---", "I1 | a.ts"))).toEqual(["I1"]);
    expect(tableIds(section(...HEAD, "| I1 | a.ts | a | b | c |").replaceAll("\n", "\r\n"))).toEqual(["I1"]);
  });

  it("reads no forms from a design with no section, or with None.", () => {
    expect(tableIds("# Design\n\n## Contracts\n\nNo contract changes.\n")).toEqual([]);
    expect(tableIds(section("None."))).toEqual([]);
    // Only the section inside `## Contracts` counts, and an example in a code block does not.
    expect(tableIds(`# Design\n\n## Risks\n\n### Interim forms\n\n${HEAD.join("\n")}\n| I1 | a |\n`)).toEqual([]);
    expect(tableIds(section("```", ...HEAD, "| I1 | a |", "```"))).toEqual([]);
  });
});

describe("interimFormProblems", () => {
  const contracts = "app/contracts/src/";
  const changed = ["app/contracts/src/browse.ts"];

  it("reports a malformed and a repeated id in the table", () => {
    const problems = interimFormProblems(section(...HEAD, "| I1 | a |", "| I1 | a |", "| form-2 | a |"), [form("I1")], contracts, changed);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("form-2");
    expect(problems.join("\n")).toMatch(/I1.*more than once/);
  });

  it("refuses a file that is not a plain path to a changed contract", () => {
    const md = section(...HEAD, "| I1 | a |");
    expect(interimFormProblems(md, [form("I1")], contracts, changed)).toEqual([]);
    for (const file of ["app/contracts/src/../../api/src/browse.ts", "/app/contracts/src/browse.ts", "./app/contracts/src/browse.ts", "app/contracts/src/other.ts"]) {
      const problems = interimFormProblems(md, [form("I1", file)], contracts, [...changed, "app/contracts/src/../../api/src/browse.ts"]);
      expect(problems, file).toHaveLength(1);
      expect(problems[0]).toContain(file);
    }
  });
});

describe("with a repository and the ledger", { timeout: 30_000 }, () => {
  const f = useWorkItemFixture("interim-forms");

  it("finds the contract files that differ from the merge-base and still exist, committed or not", async () => {
    const dir = "app/contracts/src";
    const write = (cwd: string, file: string, content: string): void => {
      writeFileSync(join(cwd, dir, file), content);
    };
    const seed = join(f.root, "seed");
    mkdirSync(join(seed, dir), { recursive: true });
    for (const file of ["deleted.ts", "edited.ts", "same.ts", "later.ts"]) write(seed, file, "export {};\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "contracts");
    git(seed, "push", "origin", "master");
    git(f.repo, "pull", "--quiet", "origin", "master");
    git(f.repo, "checkout", "--quiet", "-b", "change");
    // The default branch moves on after the change branched off.
    write(seed, "later.ts", "export const later = 1;\n");
    git(seed, "commit", "-am", "later");
    git(seed, "push", "origin", "master");

    write(f.repo, "committed.ts", "export {};\n");
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-m", "design");
    write(f.repo, "edited.ts", "export const edited = 1;\n");
    write(f.repo, "untracked é.ts", "export {};\n");
    rmSync(join(f.repo, dir, "deleted.ts"));
    writeFileSync(join(f.repo, "app/elsewhere.ts"), "export {};\n");

    expect(await changedFilesSince(f.repo, "master", dir)).toEqual([`${dir}/committed.ts`, `${dir}/edited.ts`, `${dir}/untracked é.ts`]);
  });

  it("reads the forms of the latest accepted design, optionally before an attempt", async () => {
    const db = f.db.pool;
    const { id: workItemId } = await createWorkItem(db, { repository: "miklospocsaji/vocab", issueNumber: 12, changeId: "add-x", branch: "add-x", state: "design" });
    const attempt = async (role: string, end: Parameters<typeof closeAttempt>[2]): Promise<string> => {
      const { id } = await openAttempt(db, { workItemId, state: "design", role });
      await closeAttempt(db, id, end);
      return id;
    };
    const result = (forms?: ReturnType<typeof form>[]) => ({ summary: "s", contracts: [], adrNeeded: [], openQuestions: [], ...(forms === undefined ? {} : { interimForms: forms }) });

    // A small change has no design.
    expect(await latestInterimForms(db, workItemId)).toEqual([]);
    const first = await attempt("architect", { outcome: "succeeded", result: result([form("I1")]) });
    const second = await attempt("architect", { outcome: "succeeded", result: result([form("I2")]) });
    await attempt("architect", { outcome: "failed", failureReason: "error" });
    await attempt("design-check", { outcome: "succeeded" });

    expect(await latestInterimForms(db, workItemId)).toEqual([form("I2")]);
    expect(await latestInterimForms(db, workItemId, second)).toEqual([form("I1")]);
    expect(await latestInterimForms(db, workItemId, first)).toEqual([]);

    // A result stored before interim forms existed has none.
    await attempt("architect", { outcome: "succeeded", result: result() });
    expect(await latestInterimForms(db, workItemId)).toEqual([]);
  });
});
