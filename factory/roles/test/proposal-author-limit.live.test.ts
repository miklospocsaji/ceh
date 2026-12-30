/**
 * Live proposal-author run on a requirement that is nearly too long (fix-spec-length-at-release
 * task 2.2): the real role gets an issue that adds behaviour to a requirement of 480 characters.
 * What it writes must stay within OpenSpec's 500, also in the MODIFIED requirement, which
 * `openspec validate <id> --strict` does not check, and the archived specs must pass the strict check.
 *
 * One attempt, no retry, so it is the prompt that is tested and not the evidence of a failed
 * check. In api-key mode with a budget of $0.50 (`LIVE_CAP_USD`): the most it can cost, but for the
 * turn that crosses it.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testTarget } from "@ceh/factory-target/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadRole } from "../src/config.ts";
import { apiKeyEnv, capped, commitChangeRepo, LIVE_CAP_USD, OPENSPEC, report, VOCAB, type ChangeRepo } from "./live-change.ts";
import { createCostLog, outcomeOf, runProbe, writeFile, type LiveAttempt } from "./live-harness.ts";

const TARGET = testTarget();
const CHANGE_ID = "add-trajectory-archive";
const CHANGE = `openspec/changes/${CHANGE_ID}`;
const SPEC = "openspec/specs/vocab-import/spec.md";
const LIMIT = 500;

const NAME = "Web app lists and creates trajectories";
/** 480 characters. */
const TEXT = [
  "The web app SHALL list the user's trajectories on the start page, newest first, each with its name, its language, the number of its words and the date of its last practice.",
  "It SHALL offer a form that creates a trajectory from a name of 1 to 80 characters and one of the languages of the imported books.",
  "It SHALL refuse a name that another trajectory of the user has, ignoring case, and say so beside the field.",
  "A trajectory that was just created SHALL be listed first and be open.",
].join("\n");

const ISSUE = {
  title: "Archive trajectories I no longer practise",
  body: [
    "The list of trajectories on the start page gets long. I want to archive one from the list.",
    "An archived trajectory is no longer in the list, unless I switch on \"Show archived\" above it; then it is shown greyed out, after the others, with a button that brings it back.",
    "Its name stays taken while it is archived: creating another one with the same name is still refused, and the message should say that the other one is archived.",
  ].join("\n\n"),
};

const spec = `# vocab-import Specification

## Purpose
Trajectories and the words the user practises in them, as the web app shows them.

## Requirements

### Requirement: ${NAME}
${TEXT}

#### Scenario: Trajectories are listed newest first
- **WHEN** the user has two trajectories and opens the start page
- **THEN** both are listed, the newer one first, with their name, language, number of words and last practice

#### Scenario: Taken name is refused
- **WHEN** the user creates "Dutch novels" and already has "dutch novels"
- **THEN** no trajectory is created, and the form says that the name is taken
`;

/** The text between each requirement's header and its first scenario, by name. */
function requirementTexts(content: string): Map<string, string> {
  const blocks = content.split(/^### Requirement:\s*/m).slice(1);
  return new Map(blocks.map((block) => [block.slice(0, block.indexOf("\n")).trim(), (block.slice(block.indexOf("\n")).split(/^#{1,4}\s/m)[0] ?? "").trim()]));
}

function openspec(cwd: string, ...args: string[]): void {
  execFileSync(OPENSPEC, args, { cwd, stdio: "pipe", env: { ...process.env, OPENSPEC_TELEMETRY: "0", NO_COLOR: "1" } });
}

let repo: ChangeRepo | undefined;
let attempt: LiveAttempt;
const costs = createCostLog();

beforeAll(async () => {
  expect(TEXT).toHaveLength(480);
  const env = apiKeyEnv();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vocab-live-limit-")));
  mkdirSync(join(root, "openspec"), { recursive: true });
  copyFileSync(join(VOCAB, "openspec/config.yaml"), join(root, "openspec/config.yaml"));
  writeFile(root, SPEC, spec);
  writeFile(root, `${CHANGE}/.openspec.yaml`, "schema: spec-driven\ncreated: 2026-12-29\n");
  openspec(root, "validate", "--specs", "--strict", "--no-interactive");
  repo = commitChangeRepo(root, CHANGE, [SPEC]);

  const role = capped(await loadRole("proposal-author", TARGET));
  attempt = await runProbe(role, root, { env, changeId: CHANGE_ID, issue: ISSUE, changeFiles: repo.changeFiles(), specs: repo.specs() });
  costs.track("proposal author, long requirement", attempt);
  report("proposal author, long requirement", attempt, Object.fromEntries(repo.changeFiles().map((file) => [file.path, file.content])));
}, 900_000);

afterAll(() => {
  costs.print();
  repo?.remove();
});

describe("live proposal author on a requirement near OpenSpec's limit", () => {
  it("Scenario: Proposal author shortens a modified requirement", { timeout: 60_000 }, () => {
    expect(outcomeOf(attempt)).toBe("succeeded");
    const deltas = (repo?.changeFiles() ?? []).filter((file) => file.path.endsWith("/spec.md"));
    const texts = deltas.flatMap((file) => [...requirementTexts(file.content)]);
    // The issue changes what the long requirement says, so the test shows nothing unless it was modified.
    expect(deltas.map((file) => file.content).join("\n")).toContain("## MODIFIED Requirements");
    expect(texts.map(([name]) => name)).toContain(NAME);
    for (const [name, text] of texts) expect(text.length, name).toBeLessThanOrEqual(LIMIT);

    // The repo is the test's own, so the change is archived in place.
    openspec(repo?.root ?? "", "archive", CHANGE_ID, "--yes");
    openspec(repo?.root ?? "", "validate", "--specs", "--strict", "--no-interactive");
  });

  it("stays under the live cap in api-key mode", () => {
    expect(attempt.result?.total_cost_usd ?? 0).toBeLessThan(LIVE_CAP_USD);
    expect(outcomeOf(attempt)).not.toBe("auth-mode-mismatch");
  });
});
