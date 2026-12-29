/**
 * The archived check (fix-spec-length-at-release, decisions 3 and 5): whether the specs pass
 * OpenSpec's strict check once a change is archived. `openspec validate <change> --strict` does not
 * tell: it leaves the length of MODIFIED requirements alone, and passes a delta that the archive
 * would refuse. Both checks here run the factory's pinned OpenSpec, never one from the worktree.
 */
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { exec, outputEnd, type Exec } from "./exec.ts";

const OPENSPEC = resolve(import.meta.dirname, "../../../node_modules/.bin/openspec");
const ENV = { NO_COLOR: "1", OPENSPEC_TELEMETRY: "0" };

/** `openspec archive <id> --yes` in `cwd`; the archive folder's date is the UTC one. */
export function openspecArchive(cwd: string, changeId: string, openspec = OPENSPEC): Promise<Exec> {
  return exec(openspec, ["archive", changeId, "--yes"], cwd, { ...ENV, TZ: "UTC" }, false);
}

/**
 * The problems of the specs as they are once the change is archived; undefined if there are none.
 * The change is archived in a temporary copy of the worktree's `openspec/`. Only specs that the
 * change has deltas for count: another spec's problem is not the author's to fix.
 */
export async function archivedSpecProblems(input: { worktree: string; changeId: string; openspec?: string }): Promise<string | undefined> {
  const copy = await mkdtemp(join(tmpdir(), "factory-archived-specs-"));
  try {
    await cp(join(input.worktree, "openspec"), join(copy, "openspec"), { recursive: true });
    const changed = await specFolders(join(copy, "openspec/changes", input.changeId, "specs"));
    const archived = await openspecArchive(copy, input.changeId, input.openspec);
    if (archived.code !== 0) return `OpenSpec would refuse to archive the change (\`openspec archive\` exited ${String(archived.code)}):\n${outputEnd(archived).trim()}`;
    const problems = (await specProblems(copy, input.openspec)).filter((problem) => changed.includes(problem.capability));
    if (problems.length === 0) return undefined;
    return `Once the change is archived, its specs fail OpenSpec's strict check:\n${renderSpecProblems(problems)}`;
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

export interface SpecProblem {
  capability: string;
  text: string;
}

export function renderSpecProblems(problems: SpecProblem[]): string {
  return problems.map((problem) => `- ${problem.capability}: ${problem.text}`).join("\n");
}

/** Every problem of the main specs under `cwd` that OpenSpec's strict check fails on. */
export async function specProblems(cwd: string, openspec = OPENSPEC): Promise<SpecProblem[]> {
  const result = await exec(openspec, ["validate", "--specs", "--strict", "--json", "--no-interactive"], cwd, ENV, false);
  if (result.code === 0) return [];
  const problems: SpecProblem[] = [];
  for (const { id, issues } of failedSpecs(result.stdout)) {
    const requirements = readRequirements(await readFile(join(cwd, "openspec/specs", id, "spec.md"), "utf8"));
    for (const issue of issues) problems.push({ capability: id, text: describe(issue, requirements) });
  }
  // A failure that names no problem must never pass for a success.
  if (problems.length === 0) throw new Error(`openspec validate --specs exited ${String(result.code)} and named no problem: ${outputEnd(result).trim()}`);
  return problems;
}

interface Issue {
  path: string;
  message: string;
}

/** The invalid specs of an `openspec validate --json` report, without its INFO notes, which never fail one. */
function failedSpecs(stdout: string): { id: string; issues: Issue[] }[] {
  let report: { items?: { id: string; valid: boolean; issues: (Issue & { level: string })[] }[] };
  try {
    report = JSON.parse(stdout) as typeof report;
  } catch {
    return [];
  }
  return (report.items ?? []).filter((item) => !item.valid).map((item) => ({ id: item.id, issues: item.issues.filter((issue) => issue.level !== "INFO") }));
}

/** A too long requirement by its name, length and OpenSpec's limit; anything else by OpenSpec's path and message. */
function describe(issue: Issue, requirements: Requirement[]): string {
  const index = /^requirements\[(\d+)\]/.exec(issue.path)?.[1];
  const requirement = index === undefined ? undefined : requirements[Number(index)];
  const limit = /very long \(>(\d+) characters\)/.exec(issue.message)?.[1];
  if (requirement !== undefined && limit !== undefined) {
    return `"${requirement.name}" has ${String(requirement.length)} characters, and at most ${limit} are allowed.`;
  }
  return `${requirement === undefined ? "" : `"${requirement.name}", `}\`${issue.path}\`: ${issue.message}`;
}

interface Requirement {
  name: string;
  /** The characters between its header and its first scenario, trimmed. */
  length: number;
}

/** A main spec's requirements in order; headers inside a code fence are not read, as OpenSpec does. */
function readRequirements(spec: string): Requirement[] {
  const found: { name: string; text: string[]; open: boolean }[] = [];
  let fenced = false;
  for (const line of spec.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const name = fenced ? undefined : /^### Requirement:\s*(.+?)\s*$/i.exec(line)?.[1];
    const last = found.at(-1);
    if (name !== undefined) found.push({ name, text: [], open: true });
    else if (last !== undefined && !fenced && /^#{1,6}\s/.test(line)) last.open = false;
    else if (last?.open === true) last.text.push(line);
  }
  return found.map(({ name, text }) => ({ name, length: text.join("\n").trim().length }));
}

/** The capabilities with a `spec.md` under a change's `specs/`, as paths below it. */
async function specFolders(specs: string): Promise<string[]> {
  const entries = await readdir(specs, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile() && entry.name === "spec.md").map((entry) => relative(specs, dirname(join(entry.parentPath, entry.name))));
}
