/**
 * Archive (add-acceptance-release task 6.1): the accepted change archived on its branch by the
 * factory's pinned OpenSpec, as the App's bot, or an escalation that frees `test`.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { environmentStatus } from "@ceh/factory-ledger";
import { describe, expect, it } from "vitest";
import { archive, archiveSubject, type ArchiveContext } from "../src/archive.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { changeIdOf, pushChange, TARGET, useDeployFixture } from "./deploy-fixture.ts";
import { acceptedWorkItem, current, freshClone, overlongOnceArchived, OVERLONG_REQUIREMENT, remoteFiles, remoteHead } from "./release-fixture.ts";
import { mainSpec, requirement, requirementText } from "./spec-text.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("archive");
const CHANGE = changeIdOf(40);
let clones = 0;

function context(overrides: Partial<ArchiveContext> = {}): ArchiveContext {
  clones += 1;
  return { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, repo: freshClone(f, `clone-${String(clones)}`), home: `${f.home}-${String(clones)}`, committer: BOT, ...overrides };
}

const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (issueNumber: number) => f.forge.comments.filter((comment) => comment.issueNumber === issueNumber).map((comment) => comment.body);
const utcDate = () => new Date().toISOString().slice(0, 10);

describe("archive (task 6.1)", { timeout: 60_000 }, () => {
  it("Scenario: Accepted change is archived on its branch", async () => {
    const { workItem, head } = await acceptedWorkItem(f, 40);
    const before = utcDate();

    const transition = await archive(context(), workItem);

    expect(transition).toMatchObject({ kind: "advance" });
    const archived = remoteHead(f, CHANGE);
    expect(git(f.remote, "rev-parse", `${archived}^`)).toBe(head);
    expect(git(f.remote, "log", "-1", "--format=%s|%an|%ae", archived)).toBe(`${archiveSubject(CHANGE)}|${BOT.name}|${BOT.email}`);
    const files = remoteFiles(f, CHANGE);
    expect(files.filter((path) => path.startsWith(`openspec/changes/${CHANGE}/`))).toEqual([]);
    const folder = files.find((path) => path.startsWith("openspec/changes/archive/") && path.endsWith(`-${CHANGE}/proposal.md`));
    expect([`openspec/changes/archive/${before}-${CHANGE}/proposal.md`, `openspec/changes/archive/${utcDate()}-${CHANGE}/proposal.md`]).toContain(folder);
    expect(files).toContain("openspec/specs/things/spec.md");
    expect(await current(f, 40)).toMatchObject({ state: "releasing" });
    expect(commentsOn(40)).toEqual([]);
  });

  it("names the archive folder by the UTC date in any time zone", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    // 14 hours ahead of UTC: its date is the next day's for 14 hours of every day.
    const zone = process.env["TZ"];
    process.env["TZ"] = "Pacific/Kiritimati";
    try {
      const before = utcDate();
      await archive(context(), workItem);
      const dates = [before, utcDate()];
      const folder = remoteFiles(f, CHANGE).find((path) => path.endsWith(`-${CHANGE}/proposal.md`)) ?? "";
      expect(dates.map((date) => `openspec/changes/archive/${date}-${CHANGE}/proposal.md`)).toContain(folder);
    } finally {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    }
  });

  it("runs OpenSpec with TZ=UTC, NO_COLOR=1, no telemetry and stdin closed", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    const seen = join(f.root, "openspec-env.txt");
    const fake = join(f.root, "fake-openspec");
    // `cat` ends at once only when stdin is closed; an open pipe would hang until the test's timeout.
    writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\nenv | grep -E '^(TZ|NO_COLOR|OPENSPEC_TELEMETRY)=' | sort > '${seen}'\necho "$@" >> '${seen}'\necho 'refused for the test' >&2\nexit 1\n`);
    chmodSync(fake, 0o755);

    await archive(context({ openspec: fake }), workItem);

    const { readFileSync } = await import("node:fs");
    expect(readFileSync(seen, "utf8")).toBe(`NO_COLOR=1\nOPENSPEC_TELEMETRY=0\nTZ=UTC\narchive ${CHANGE} --yes\n`);
  });

  it("Scenario: Branch moved after acceptance escalates", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);
    await acceptedWorkItem(f, 41);
    expect((await status()).queue.map((entry) => entry.issueNumber)).toEqual([41]);
    const pushed = pushChange(f, 40, "app/domain/src/late.ts", "export const late = true;\n");

    const transition = await archive(context(), workItem);

    expect(transition).toMatchObject({ kind: "escalate" });
    expect(remoteHead(f, CHANGE)).toBe(pushed);
    expect(f.forge.merges).toEqual([]);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    expect((await status()).holder?.issueNumber).toBe(41);
    const [comment] = commentsOn(40);
    expect(comment).toContain(pushed.slice(0, 7));
    expect(comment).toMatch(/moved after/);
    expect(comment).toMatch(/`\/resume` .*review/);
  });

  it("Scenario: Repeated archive adds no commit", async () => {
    const { workItem } = await acceptedWorkItem(f, 40);

    expect(await archive(context(), workItem)).toMatchObject({ kind: "advance" });
    const once = remoteHead(f, CHANGE);
    expect(await archive(context(), await current(f, 40))).toMatchObject({ kind: "advance" });

    expect(remoteHead(f, CHANGE)).toBe(once);
    const subjects = git(f.remote, "log", "--format=%s", CHANGE).split("\n");
    expect(subjects.filter((subject) => subject === archiveSubject(CHANGE))).toHaveLength(1);
  });

  it("Scenario: Unfinished tasks are not archived", async () => {
    const { workItem, head } = await acceptedWorkItem(f, 40, { tasks: "## 1. Things\n\n- [x] 1.1 Show the thing\n- [ ] 1.2 List the things\n- [ ] 1.3 Rename them\n" });

    const transition = await archive(context(), workItem);

    expect(transition).toMatchObject({ kind: "escalate" });
    expect(remoteHead(f, CHANGE)).toBe(head);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment).toContain("1.2 List the things");
    expect(comment).toContain("1.3 Rename them");
    expect(comment).not.toContain("1.1");
  });

  it("Scenario: Archive refused by OpenSpec escalates", async () => {
    const modified = "## MODIFIED Requirements\n\n### Requirement: Nothing like it\nThe app SHALL do nothing.\n\n#### Scenario: Nothing\n- **WHEN** anything\n- **THEN** nothing\n";
    const { workItem, head } = await acceptedWorkItem(f, 40, { files: { [`openspec/changes/${CHANGE}/specs/missing/spec.md`]: modified } });

    const transition = await archive(context(), workItem);

    expect(transition).toMatchObject({ kind: "escalate" });
    expect(remoteHead(f, CHANGE)).toBe(head);
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment).toMatch(/OpenSpec/);
    expect(comment).toMatch(/missing/);
  });

  it("Scenario: Archived specs that fail the strict check are not pushed", async () => {
    // The second spec is none of the change's, but the target's own check would fail on it too.
    const other = { "openspec/specs/other/spec.md": mainSpec("other", [requirement("Other things", requirementText(600))]) };
    const { workItem, head } = await acceptedWorkItem(f, 40, { files: { ...overlongOnceArchived(CHANGE), ...other } });

    const transition = await archive(context(), workItem);

    expect(transition).toMatchObject({ kind: "escalate" });
    expect(remoteHead(f, CHANGE)).toBe(head);
    expect(remoteFiles(f, CHANGE)).toContain(`openspec/changes/${CHANGE}/proposal.md`);
    expect(await current(f, 40)).toMatchObject({ state: "escalated", stoppedIn: "releasing" });
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment).toContain(`trajectories: "${OVERLONG_REQUIREMENT}" has 512 characters`);
    expect(comment).toContain('other: "Other things" has 600 characters');
    expect(comment).toMatch(/Fix the change folder .*`\/resume`/);
  });

  it("refuses to archive when the target pins another OpenSpec, naming both versions", async () => {
    const pkg = JSON.stringify({ name: "vocab", devDependencies: { "@fission-ai/openspec": "1.9.0" } });
    const { workItem, head } = await acceptedWorkItem(f, 40, { files: { "package.json": pkg } });

    const transition = await archive(context(), workItem);

    expect(transition).toMatchObject({ kind: "escalate" });
    expect(remoteHead(f, CHANGE)).toBe(head);
    const [comment] = commentsOn(40);
    expect(comment).toContain("1.9.0");
    expect(comment).toContain("1.15.0");
  });

  it("archives when the target pins the same OpenSpec", async () => {
    const pkg = JSON.stringify({ name: "vocab", devDependencies: { "@fission-ai/openspec": "1.15.0" } });
    const { workItem } = await acceptedWorkItem(f, 40, { files: { "package.json": pkg } });

    expect(await archive(context(), workItem)).toMatchObject({ kind: "advance" });
  });

  it("refuses a work item that is not releasing, or does not hold test", async () => {
    const { workItem } = await acceptedWorkItem(f, 40, { holdTest: false });

    await expect(archive(context(), workItem)).rejects.toThrow(/does not hold the test environment/);
    await expect(archive(context(), { ...workItem, state: "qa" })).rejects.toThrow(/not releasing/);
  });
});
