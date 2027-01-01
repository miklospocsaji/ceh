/**
 * Live run of the revision at acceptance (fix-revise-updates-spec task 4.2): the real proposal author,
 * in its mode for an acceptance `/revise`, through `reviseSpecs`, so the worker's checks and its commit
 * apply. The target is a temporary repository with a local bare remote and the fake forge. Its built
 * change says in every document that a card goes from a swipe of 80px. The owner moves that to 120px,
 * and asks for one thing that no scenario covers.
 *
 * One session at most: `oneSession` refuses a second, so a failed attempt never starts another. It
 * runs in the role's own auth mode with its own limits, and costs at most its budget of $3, but for the
 * turn that crosses it. Needs the local ledger and the credential in `.env.local`. `--silent=false` shows
 * the session's record also when the test passes.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SpecRevisionResult } from "@ceh/factory-artifacts";
import { FakeForge } from "@ceh/factory-forge/testing";
import { LedgerRecorder, listAttempts, listTasks, recordComment, type WorkItemRow } from "@ceh/factory-ledger";
import { createRunner, loadRole, specRevisionLimits, type Recorder, type RunRole } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { describe, expect, it } from "vitest";
import { toolCalls } from "../../roles/test/live-harness.ts";
import { approved } from "../src/approval.ts";
import { changeFileReader, ensureWorktree, resetToRemoteHead } from "../src/git.ts";
import { intake } from "../src/intake.ts";
import { plan } from "../src/plan.ts";
import { proposal } from "../src/proposal.ts";
import { TRIAGE_STATE, triageProgress } from "../src/resume.ts";
import { reviseSpecs } from "../src/revise-specs.ts";
import { createFakeRoleRunner } from "./fake-role-runner.ts";
import { BOT, changedFiles, git, metadata, planPaths, remoteHead, subjectsSince, useWorkItemFixture } from "./work-item-fixture.ts";

const TARGET = testTarget();
const MAX_COST_USD = 3;
const CHANGE_ID = "add-swipe-to-practice-cards";
const CHANGE = `openspec/changes/${CHANGE_ID}`;
const SPEC = `${CHANGE}/specs/practice/spec.md`;
const TASKS = `${CHANGE}/tasks.md`;
const DOCUMENT = "docs/design-system.md";
const ADR = "docs/adr/0003-touch-gestures.md";

const ISSUE = { number: 31, title: "Add swipe to practice cards", body: "On my phone I want to swipe a practice card away sideways to get the next one. A short, accidental movement should not count." };
const REVISE = [
  "The swipe is too short: the card goes when I only want to scroll. It should be 120px.",
  "Also rename the \"Stats\" link in the page's footer to \"Progress\", please.",
].join("\n\n");

/** What the default branch holds before the change. */
const REPOSITORY = {
  "openspec/config.yaml": "schema: spec-driven\n",
  "openspec/specs/practice/spec.md": [
    "# practice Specification",
    "",
    "## Purpose",
    "How the owner practises the words of a trajectory, one card at a time.",
    "",
    "## Requirements",
    "",
    "### Requirement: Cards are practised one at a time",
    "The web app SHALL show one practice card at a time, with a button that shows the next one.",
    "",
    "#### Scenario: Next button shows the next card",
    "- **WHEN** the owner presses \"Next\" on a practice card",
    "- **THEN** the next card is shown",
    "",
  ].join("\n"),
  [ADR]: [
    "# ADR 0003: Touch gestures without a library",
    "",
    "## Decision",
    "",
    "The web app handles touch gestures with pointer events of its own. A sideways swipe counts from 80px, everywhere in the app.",
    "",
  ].join("\n"),
};

/** A line that holds the old number for something else, which the revision must leave alone. */
const COVER = "A book's cover is 80px wide on a phone.";
const DESIGN_SYSTEM = ["# Design system", "", "## Books", "", COVER, "", "## Practice card", "", "- The card follows the finger sideways.", "- It goes from 80px sideways; below that it springs back.", ""].join("\n");

const PROPOSAL = [
  "# Proposal",
  "",
  "## Why",
  "",
  "On a phone the owner wants to get the next practice card with a swipe, without reaching for the button each time.",
  "",
  "## What Changes",
  "",
  "- A practice card that is swiped at least 80px sideways goes, and the next one is shown.",
  "- A shorter swipe leaves the card, so that an accidental movement does not count.",
  "- Out of scope: swiping up or down.",
  "",
  "## Capabilities",
  "",
  "### New Capabilities",
  "",
  "### Modified Capabilities",
  "",
  "- `practice`: cards can be swiped away",
  "",
  "## Impact",
  "",
  "The practice page of the web app.",
  "",
].join("\n");

const TITLES = ["Long swipe shows the next card", "Short swipe leaves the card", "Card follows the finger"] as const;
const DELTA = [
  "## ADDED Requirements",
  "",
  "### Requirement: Practice cards are swiped away",
  "The web app SHALL show the next practice card when the owner swipes the card at least 80px to the left or to the right. A shorter swipe SHALL leave the card where it was.",
  "",
  `#### Scenario: ${TITLES[0]}`,
  "- **WHEN** the owner swipes a practice card 90px to the left and lets go",
  "- **THEN** the next card is shown",
  "",
  `#### Scenario: ${TITLES[1]}`,
  "- **WHEN** the owner swipes a practice card 79px to the left and lets go",
  "- **THEN** the card springs back and stays",
  "",
  "### Requirement: The card moves with the finger",
  "The practice card SHALL follow the finger sideways during a swipe.",
  "",
  `#### Scenario: ${TITLES[2]}`,
  "- **WHEN** the owner drags a practice card 40px to the left and holds it",
  "- **THEN** the card is 40px to the left of its place",
  "",
].join("\n");

const DESIGN = [
  "# Design",
  "",
  "## Decisions",
  "",
  "### One distance for both directions",
  "",
  "`swipeDistance` in `app/domain/src/swipe.ts` is 80px. A card let go at 80px or more goes, one let go at 79px springs back. Left and right do the same.",
  "",
].join("\n");

const PLAN = {
  tasks: [
    { id: "1.1", title: "Decide when a swipe counts", dependsOn: [], files: ["app/domain/src/swipe.ts"], scenarios: [TITLES[0], TITLES[1]], tests: ["app/domain/test/swipe.test.ts"] },
    { id: "1.2", title: "Move the card with the finger", dependsOn: ["1.1"], files: ["app/web/src/PracticeCard.tsx"], scenarios: [TITLES[2]], tests: ["app/web/test/PracticeCard.test.tsx"] },
  ],
};
const tasksMd = (tick: " " | "x"): string =>
  [
    "# Tasks",
    "",
    "## 1. Swipe",
    "",
    ...PLAN.tasks.flatMap((task) => [
      `- [${tick}] ${task.id} ${task.title}`,
      ...(task.dependsOn.length === 0 ? [] : [`  - Depends on: ${task.dependsOn.join(", ")}`]),
      `  - Scenarios: ${task.scenarios.join("; ")}`,
      `  - Files: ${task.files.join(", ")}`,
      `  - Tests: ${task.tests.join(", ")}`,
      ...(task.id === "1.1" ? ["  - Notes: a swipe counts from 80px, so test 79px and 80px."] : []),
    ]),
    "",
  ].join("\n");

/** What the change's branch holds beside the proposal: the design, the ticked plan, the document and the code as built. */
const BUILT = {
  [`${CHANGE}/design.md`]: DESIGN,
  [TASKS]: tasksMd("x"),
  [DOCUMENT]: DESIGN_SYSTEM,
  "app/domain/src/swipe.ts": "/** How far sideways a card is swiped before it goes, in px. */\nexport const swipeDistance = 80;\n\nexport const swipeCounts = (dx: number): boolean => Math.abs(dx) >= swipeDistance;\n",
  "app/domain/test/swipe.test.ts": [
    'import { expect, it } from "vitest";',
    'import { swipeCounts } from "../src/swipe.ts";',
    "",
    `it("Scenario: ${TITLES[0]}", () => { expect(swipeCounts(-90)).toBe(true); });`,
    `it("Scenario: ${TITLES[1]}", () => { expect(swipeCounts(-79)).toBe(false); });`,
    "",
  ].join("\n"),
  "app/web/src/PracticeCard.tsx": "export const PracticeCard = ({ word, dx }: { word: string; dx: number }) => <article style={{ transform: `translateX(${String(dx)}px)` }}>{word}</article>;\n",
};

const f = useWorkItemFixture("revise-live");

/** Commits files to a branch of the remote, from a clone of its own; the new head. */
function push(branch: string, files: Record<string, string>): string {
  const clone = mkdtempSync(join(f.root, "push-"));
  git(f.root, "clone", "--quiet", "--branch", branch, f.remote, clone);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), content);
  }
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", "fixture");
  git(clone, "push", "--quiet", "origin", branch);
  return git(clone, "rev-parse", "HEAD");
}

/** The change, proposed, planned, built and sent back from acceptance with the owner's `/revise`, applied: Triage's turn. */
async function sentBack(): Promise<WorkItemRow> {
  push("master", REPOSITORY);
  git(f.repo, "pull", "--quiet", "origin", "master");
  f.forge = new FakeForge({ remote: f.remote, issues: [ISSUE] });
  const db = f.db.pool;
  const ctx = { db, forge: f.forge, target: TARGET };
  const place = { repo: f.repo, home: f.home, committer: BOT };

  const taken = await intake(ctx, { issueNumber: ISSUE.number });
  if (taken.kind !== "advance") throw new Error(`intake: ${JSON.stringify(taken)}`);
  expect(taken.workItem.changeId).toBe(CHANGE_ID);
  const scripted = createFakeRoleRunner(new LedgerRecorder(db), [
    { files: { "proposal.md": PROPOSAL, ".openspec.yaml": metadata("small"), "specs/practice/spec.md": DELTA }, result: { changeId: CHANGE_ID, capabilities: ["practice"], complexity: "small", summary: "Swipe cards away.", openQuestions: [] } },
    { files: { "tasks.md": tasksMd(" ") }, result: PLAN },
  ]);
  const proposed = await proposal({ ...ctx, ...place, runRole: scripted.runRole, role: await loadRole("proposal-author", TARGET) }, taken.workItem);
  if (proposed.kind !== "advance") throw new Error(`proposal: ${JSON.stringify(proposed)}`);
  const routed = await approved({ ...ctx, readChangeFile: changeFileReader({ repo: f.repo, home: f.home }) }, proposed.workItem);
  if (routed.kind !== "advance") throw new Error(`approved: ${JSON.stringify(routed)}`);
  const planned = await plan({ ...ctx, ...place, runRole: scripted.runRole, planner: await loadRole("planner", TARGET), planPaths: await planPaths() }, routed.workItem);
  if (planned.kind !== "advance") throw new Error(`plan: ${JSON.stringify(planned)}`);

  const built = push(CHANGE_ID, BUILT);
  const item: WorkItemRow = { ...planned.workItem, state: TRIAGE_STATE };
  await db.query("UPDATE tasks SET status = 'done', done_commit = $2 WHERE work_item_id = $1", [item.id, built]);
  await db.query("UPDATE work_items SET state = $2 WHERE id = $1", [item.id, TRIAGE_STATE]);
  await recordComment(db, {
    workItemId: item.id,
    repository: TARGET.repository,
    issueNumber: ISSUE.number,
    githubCommentId: 3101,
    author: TARGET.owner,
    verb: "revise",
    body: `/revise ${REVISE}`,
    outcome: "applied",
    stateMet: "awaiting-acceptance",
  });
  return item;
}

/** Lets one session through, within the agreed cost; a second call throws before anything starts. */
function oneSession(runRole: RunRole): RunRole {
  let started = false;
  return (role, item, evidence) => {
    if (started) throw new Error(`no second session, whatever the first one's failure was: ${evidence?.reason ?? "none"}\n${evidence?.evidence ?? ""}`);
    if (role.maxBudgetUsd > MAX_COST_USD) throw new Error(`the role's budget is $${String(role.maxBudgetUsd)}, more than the agreed $${String(MAX_COST_USD)}`);
    started = true;
    return runRole(role, item, evidence);
  };
}

const pixels = (text: string): number[] => [...text.matchAll(/(\d+) ?px/g)].map((match) => Number(match[1]));
/** The text of one scenario of a delta spec, after its title. */
const scenario = (spec: string, title: string): string => (spec.split(`#### Scenario: ${title}\n`)[1] ?? "").split(/^#/m)[0] ?? "";
const titles = (spec: string): string[] => [...spec.matchAll(/^#### Scenario: (.+)$/gm)].map((match) => match[1] ?? "");
const without = (text: string, line: RegExp): string[] => text.split("\n").filter((entry) => !line.test(entry));

describe("live revision of the specs at acceptance", () => {
  it("moves the owner's limit everywhere, in one commit, and names what the specs do not hold", { timeout: 1_500_000, retry: 0 }, async () => {
    const item = await sentBack();
    const db = f.db.pool;
    const proposalAuthor = await loadRole("proposal-author", TARGET);
    expect(specRevisionLimits().maxBudgetUsd).toBeLessThanOrEqual(MAX_COST_USD);

    const ledger = new LedgerRecorder(db);
    const messages: Parameters<Recorder["record"]>[2][] = [];
    const recorder: Recorder = {
      record: (itemId, role, message, attemptId) => {
        messages.push(message);
        return ledger.record(itemId, role, message, attemptId);
      },
    };
    const worktree = await ensureWorktree({ repo: f.repo, changeId: CHANGE_ID, branch: item.branch, home: f.home });
    const before = await resetToRemoteHead(worktree, item.branch, CHANGE_ID);
    const progress = await triageProgress(db, item.id);
    if (progress === undefined) throw new Error("the ledger has no acceptance /revise");

    // Whatever happens, the record of the one session is printed: it is not run again.
    let outcome: unknown;
    const started = Date.now();
    try {
      outcome = await reviseSpecs({ db, forge: f.forge, target: TARGET, committer: BOT, proposalAuthor, runRole: oneSession(createRunner({ recorder })) }, item, worktree, progress);
    } catch (error) {
      outcome = error instanceof Error ? error.message : error;
    }
    const attempts = (await listAttempts(db, item.id)).filter((attempt) => attempt.state === TRIAGE_STATE);
    const session = messages.findLast((message) => message.type === "result");
    const diff = git(f.remote, "diff", before, `refs/heads/${CHANGE_ID}`);
    console.log(
      [
        `revision: ${String(session?.num_turns ?? "?")} turns, $${(session?.total_cost_usd ?? 0).toFixed(4)} estimated, ${String(Math.round((Date.now() - started) / 1000))} s`,
        `tools: ${toolCalls(messages).map((call) => `${call.name} ${JSON.stringify(call.input["file_path"] ?? call.input["pattern"] ?? "")}`).join(", ")}`,
        `attempts: ${JSON.stringify(attempts.map(({ id, role, outcome: ended, failureReason, result }) => ({ id, role, outcome: ended, failureReason, result })), null, 2)}`,
        `outcome: ${typeof outcome === "string" ? outcome : (outcome as { kind?: string }).kind ?? "?"}`,
        // A refused attempt leaves no diff: its worktree is put back. What it wrote is then only in its calls.
        diff === "" ? `written: ${JSON.stringify(toolCalls(messages).filter((call) => ["Edit", "Write"].includes(call.name)).map((call) => call.input), null, 2)}` : `diff:\n${diff}`,
      ].join("\n"),
    );

    expect(outcome).toMatchObject({ kind: "revised", attempt: { outcome: "succeeded", role: "proposal-author" } });
    expect(attempts).toHaveLength(1);
    const result = SpecRevisionResult.parse(attempts[0]?.result);

    // Soft from here on, so that one run shows everything that is wrong.
    expect.soft(result.changed).toBe(true);
    expect.soft(result.whatChanged).toContain("120");
    expect.soft(result.notInSpecs.join("\n")).toMatch(/footer|Progress/);
    expect.soft(result.staleDocuments.map((document) => document.path)).toContain(ADR);

    // One pushed commit, with the attempt in its trailer, of permitted files only.
    expect.soft(subjectsSince(f, before, CHANGE_ID)).toEqual([`docs(${CHANGE_ID}): revise the specs for the owner's revision`]);
    const commit = remoteHead(f, CHANGE_ID);
    expect.soft(git(f.remote, "log", "-1", "--format=%B", commit).split("\n")).toContain(`Factory-Revision: ${attempts[0]?.id ?? ""}`);
    const documents = [`${CHANGE}/proposal.md`, SPEC, `${CHANGE}/design.md`, TASKS, DOCUMENT];
    expect.soft(changedFiles(f, commit)).toEqual([...documents].sort());

    // 120px stands for the swipe in every document, and nothing says 80px but the cover's width.
    const now = (path: string) => git(f.remote, "show", `${commit}:${path}`);
    for (const path of documents) {
      const values = pixels(now(path).replace(COVER, ""));
      expect.soft(values, path).toContain(120);
      expect.soft(values, path).not.toContain(80);
      expect.soft(values, path).not.toContain(79);
    }
    expect.soft(now(DOCUMENT)).toContain(COVER);

    // The scenarios keep their titles, and their examples stand on the right side of the new limit.
    const spec = now(SPEC);
    expect.soft(titles(spec)).toEqual([...TITLES]);
    expect.soft(Math.min(...pixels(scenario(spec, TITLES[0])))).toBeGreaterThanOrEqual(120);
    expect.soft(Math.max(...pixels(scenario(spec, TITLES[1])))).toBeLessThan(120);
    expect.soft(scenario(spec, TITLES[2]).trim()).toBe(scenario(DELTA, TITLES[2]).trim());

    // The tasks stay, but for the note, and so do their rows.
    expect.soft(without(now(TASKS), /^\s*- Notes:/).join("\n").trim()).toBe(without(tasksMd("x"), /^\s*- Notes:/).join("\n").trim());
    expect.soft((await listTasks(db, item.id)).map((task) => task.status)).toEqual(["done", "done"]);

    expect.soft(session?.total_cost_usd ?? Infinity).toBeLessThanOrEqual(MAX_COST_USD);
  });
});
