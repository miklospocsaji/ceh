/**
 * The archived check (fix-spec-length-at-release, decision 3), on small `openspec/` folders with
 * the factory's real pinned OpenSpec.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archivedSpecProblems } from "../src/archived-specs.ts";
import { delta, mainSpec, requirement, requirementText } from "./spec-text.ts";

const CHANGE_ID = "add-trajectory-names";
const CHANGE = `openspec/changes/${CHANGE_ID}`;
const NAME = "Web app lists and creates trajectories";

let root: string;
let worktree: string;
let temp: string;

function write(path: string, content: string): void {
  const full = join(worktree, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** Every file under the worktree with its content. */
function snapshot(): Record<string, string> {
  const files = readdirSync(worktree, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(files.map((entry) => join(entry.parentPath, entry.name)).sort().map((path) => [path, readFileSync(path, "utf8")]));
}

const problems = (openspec?: string) => archivedSpecProblems({ worktree, changeId: CHANGE_ID, ...(openspec === undefined ? {} : { openspec }) });

function fakeOpenspec(script: string): string {
  const path = join(root, "fake-openspec");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "factory-archived-specs-")));
  worktree = join(root, "worktree");
  temp = join(root, "tmp");
  mkdirSync(temp, { recursive: true });
  // The check's temporary copies land here, so a leftover shows.
  vi.stubEnv("TMPDIR", temp);
  write("openspec/config.yaml", "schema: spec-driven\n");
  write("openspec/specs/trajectories/spec.md", mainSpec("trajectories", [requirement("Trajectories have a name"), requirement(NAME)]));
  write(`${CHANGE}/.openspec.yaml`, "schema: spec-driven\ncreated: 2026-12-29\n");
  write(`${CHANGE}/proposal.md`, "# Proposal\n\n## Why\n\nTrajectories need names that the owner can read.\n\n## What Changes\n\n- Trajectories get a name.\n");
});

afterEach(() => {
  expect(readdirSync(temp)).toEqual([]);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("archivedSpecProblems", { timeout: 60_000 }, () => {
  it("finds none in a change whose archived specs pass, and leaves the worktree as it was", async () => {
    write(`${CHANGE}/specs/trajectories/spec.md`, delta("MODIFIED", [requirement(NAME, requirementText(500))]));
    const before = snapshot();

    expect(await problems()).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });

  it("names a too long MODIFIED requirement with its capability, length and the limit", async () => {
    write(`${CHANGE}/specs/trajectories/spec.md`, delta("MODIFIED", [requirement(NAME, requirementText(512))]));

    expect(await problems()).toContain(`trajectories: "${NAME}" has 512 characters, and at most 500 are allowed.`);
  });

  it("names the right requirement when a fenced example before it holds a requirement header", async () => {
    const fenced = `${requirementText(100)}\n\n\`\`\`\n### Requirement: Only an example\n\`\`\``;
    write("openspec/specs/trajectories/spec.md", mainSpec("trajectories", [requirement("Trajectories have a name", fenced), requirement(NAME)]));
    write(`${CHANGE}/specs/trajectories/spec.md`, delta("MODIFIED", [requirement(NAME, requirementText(512))]));

    expect(await problems()).toContain(`"${NAME}" has 512 characters`);
  });

  it("checks a capability that the change creates", async () => {
    // A new spec's purpose under 50 characters fails strict validation once archived.
    write(`${CHANGE}/specs/names/spec.md`, `## Purpose\nNames.\n\n${delta("ADDED", [requirement("Names are short")])}`);

    const found = await problems();
    expect(found).toMatch(/^- names: /m);
    expect(found).toMatch(/purpose/i);

    write(`${CHANGE}/specs/names/spec.md`, `## Purpose\nNames of trajectories, which the owner reads and changes.\n\n${delta("ADDED", [requirement("Names are short")])}`);
    expect(await problems()).toBeUndefined();
  });

  it("quotes OpenSpec when it would refuse the archive", async () => {
    write(`${CHANGE}/specs/trajectories/spec.md`, delta("MODIFIED", [requirement("Nothing like it")]));

    expect(await problems()).toMatch(/MODIFIED failed for header .*Nothing like it.* not found/);
  });

  it("leaves out a spec that the change has no delta for", async () => {
    write("openspec/specs/other/spec.md", mainSpec("other", [requirement("Other things", requirementText(600))]));
    write(`${CHANGE}/specs/trajectories/spec.md`, delta("MODIFIED", [requirement(NAME)]));

    expect(await problems()).toBeUndefined();
  });

  it("accepts a change with no delta specs", async () => {
    write(`${CHANGE}/.openspec.yaml`, "schema: spec-driven\ncreated: 2026-12-29\nskip_specs: true\n");

    expect(await problems()).toBeUndefined();
  });

  it("removes its temporary folder when it fails in the middle", async () => {
    // `archive` passes, and the check's output is no report.
    const fake = fakeOpenspec(`[ "$1" = archive ] && exit 0\necho 'Segmentation fault' >&2\nexit 139`);

    await expect(problems(fake)).rejects.toThrow(/Segmentation fault/);
    // afterEach checks that the temporary folder is empty.
    await expect(problems(join(root, "no-such-openspec"))).rejects.toThrow(/ENOENT/);
  });
});
