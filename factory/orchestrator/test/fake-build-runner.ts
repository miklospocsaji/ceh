/**
 * Test helper: a scripted fake of the build container (`RunBuild`). Each call plays the next step
 * of the script the way `factory-build` ends a run:
 * - it reads the task's `next.json` and the `input.json` it points at, checked with the build
 *   container's own `BuildInput` schema
 * - it clones `cloneUrl` at `baseCommit` with no token; in `gates-only` mode it applies the given
 *   patch, or ends as `patch-conflict` when that does not apply, otherwise it writes the step's files
 * - it writes `patch.diff`, `gates.json` (unless the step failed before the gates),
 *   `messages.jsonl` (an init and a result message, none in `gates-only` mode) and `outcome.json`
 *   next to the input key; a `noOutcome` step writes nothing, as a crashed build task
 * Every call is kept, with the `next.json` and `input.json` it read.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { BuildOutcome, GatesResult } from "@ceh/factory-artifacts";
import { diffPatch } from "@ceh/factory-roles";
import { init, result } from "../../ledger/test/messages.ts";
import { BuildInput } from "../../worker/src/build.ts";
import { buildGateMode, nextBuildKey, parseNextBuild, type ArtifactStore, type NextBuild, type RunBuild } from "../src/build-io.ts";

export interface FakeBuildStep {
  /** Files to write in the clone, worktree-relative. Ignored in `gates-only` mode. */
  files?: Record<string, string>;
  /** Defaults to `passed`. */
  outcome?: "passed" | "failed";
  /** A failed step's reason; defaults to the gate's mode (`red` or `green`). */
  reason?: NonNullable<BuildOutcome["reason"]>;
  /** The failed check's output, when the gates failed. */
  output?: string;
  /** The checks of `gates.json`, in place of the one the fake makes up. */
  checks?: GatesResult["checks"];
  /** The role's notes. A failed step has a role result only with them, as a session that ended before its gates failed. */
  notes?: string;
  /** What `outcome.json` claims about the diff check; defaults to a passed one. */
  diffCheck?: { passed: boolean; outside: string[] };
  /** The SDK's estimated cost of the session; defaults to 0.4. */
  costUsd?: number;
  /** The test author's red gate found the task built already, so its gates ran green (add-contract-tasks). */
  built?: boolean;
  /** Writes no outcome at all, as a build task that crashed. */
  noOutcome?: boolean;
}

export interface FakeBuildCall {
  taskId: string;
  next: NextBuild;
  input: BuildInput;
}

export interface FakeBuildRunner {
  runBuild: RunBuild;
  calls: FakeBuildCall[];
  /** Appends steps to the script. */
  script(...steps: FakeBuildStep[]): void;
}

/** Reasons a build fails with before its gates run. */
const BEFORE_GATES: readonly string[] = ["max-turns", "budget", "error", "no-result", "invalid-result", "invalid-change", "auth-mode-mismatch", "config", "diff-check", "patch-conflict"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
}

/** Applies the patch to the clone as `factory-build` does; false when it does not apply. An empty patch changes nothing. */
function applies(clone: string, patchFile: string): boolean {
  if (readFileSync(patchFile, "utf8") === "") return true;
  try {
    git(clone, "apply", patchFile);
    return true;
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return false;
    throw error;
  }
}

export function createFakeBuildRunner(store: ArtifactStore, steps: FakeBuildStep[] = []): FakeBuildRunner {
  const calls: FakeBuildCall[] = [];
  const queue = [...steps];

  const runBuild: RunBuild = async ({ changeId, taskId }) => {
    const next = parseNextBuild(await store.get(nextBuildKey(changeId, taskId)));
    const input = BuildInput.parse(JSON.parse(await store.get(next.input)));
    calls.push({ taskId, next, input });
    let scripted = queue.shift();
    if (scripted === undefined) throw new Error(`fake build runner: call ${String(calls.length)} has no scripted step`);
    if (scripted.noOutcome === true) return;

    const prefix = posix.dirname(next.input);
    const key = (file: string) => `${prefix}/${file}`;
    const mode = scripted.built === true ? "green" : (buildGateMode(next.role, input.task) ?? "green");
    const gatesOnly = next.mode === "gates-only";

    const root = mkdtempSync(join(tmpdir(), "fake-build-"));
    try {
      const clone = join(root, "work");
      git(root, "clone", "--quiet", "--no-checkout", "--branch", input.branch, "--", input.cloneUrl, clone);
      git(clone, "checkout", "--quiet", "--detach", input.baseCommit);
      if (gatesOnly) {
        const patchFile = join(root, "patch.diff");
        writeFileSync(patchFile, await store.get(next.patch ?? ""));
        if (!applies(clone, patchFile)) scripted = { outcome: "failed", reason: "patch-conflict" };
      } else {
        for (const [path, content] of Object.entries(scripted.files ?? {})) {
          mkdirSync(dirname(join(clone, path)), { recursive: true });
          writeFileSync(join(clone, path), content);
        }
      }

      const failed = scripted.outcome === "failed";
      const reason = failed ? (scripted.reason ?? mode) : undefined;
      const gatesRan = !(reason !== undefined && BEFORE_GATES.includes(reason));
      const gatesKey = key("gates.json");
      if (gatesRan) {
        const gates: GatesResult = {
          mode,
          changeId,
          taskId,
          passed: !failed,
          checks: scripted.checks ?? [
            {
              name: mode === "red" ? "red" : "unit",
              passed: !failed,
              exitCode: mode === "red" ? null : failed ? 1 : 0,
              durationMs: 10,
              ...(failed ? { output: scripted.output ?? `${mode} gate failed` } : {}),
            },
          ],
        };
        await store.put(gatesKey, `${JSON.stringify(gates, null, 2)}\n`);
      }

      const patchKey = key("patch.diff");
      const messagesKey = key("messages.jsonl");
      await store.put(patchKey, await diffPatch(clone, input.baseCommit));
      const messages = gatesOnly ? [] : [init("none"), result({ input: 2000, output: 800, cacheRead: 100, cacheCreation: 50 }, scripted.costUsd ?? 0.4)];
      await store.put(messagesKey, messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
      const outcome = {
        role: next.role,
        outcome: failed ? "failed" : "passed",
        ...(reason === undefined ? {} : { reason }),
        ...(gatesOnly || (failed && scripted.notes === undefined)
          ? {}
          : { roleResult: next.role === "test-author" ? { tests: [], stubs: [], notes: scripted.notes ?? "" } : { summary: "Implemented the task.", notes: scripted.notes ?? "" } }),
        diffCheck: scripted.diffCheck ?? { passed: reason !== "diff-check", outside: reason === "diff-check" ? ["package.json"] : [] },
        ...(gatesRan ? { gates: gatesKey } : {}),
        patch: patchKey,
        messages: messagesKey,
        baseCommit: input.baseCommit,
      };
      await store.put(key("outcome.json"), `${JSON.stringify(outcome, null, 2)}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  return { runBuild, calls, script: (...more) => queue.push(...more) };
}
