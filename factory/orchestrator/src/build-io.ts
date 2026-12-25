/**
 * What the worker and the build container exchange through the artifact store (add-build-loop
 * design, "Worker states" and "Build task invocation"):
 * - `step` writes a build attempt's `input.json` under the attempt's prefix,
 *   `work-items/<changeId>/tasks/<taskId>/<role>/<n>`, and then points the task's `next.json` at it.
 * - The build reads `next.json` for its role, mode and input key, and writes its outputs next to
 *   the input: `patch.diff`, `gates.json`, `messages.jsonl` and, last, `outcome.json`.
 * A task back with its test author (add-test-defect-route) has `returned` in the input of that
 * session: what failed, the implementer's notes and its patch. The corrected tests are then checked by
 * a `gates-only` build of that patch at the branch head.
 * A design's check (add-interim-contracts, decision 6) has no task and no session: Design writes its
 * `input.json` under `work-items/<changeId>/design/check/<n>` and points
 * `work-items/design-checks/<issue>/next.json` at it, since a new execution has no change id before
 * Plan. The build writes the same outputs beside the input, with an empty patch and no messages.
 * The store is an interface here, so the orchestrator does not depend on the worker: the worker's
 * `FsStore` and `S3Store` both fit it.
 */

export interface ArtifactStore {
  /** Rejects when the key does not exist. */
  get(key: string): Promise<string>;
  put(key: string, body: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

/** A task's next build, or the next design check of an issue's work item. */
export type BuildRequest = { changeId: string; taskId: string } | { design: true; issueNumber: number };

/** Runs the build or design check that the request's `next.json` describes, and resolves when it has ended, whatever its outcome. */
export type RunBuild = (request: BuildRequest) => Promise<void>;

/**
 * `next.json`: which build to run next for a task.
 * - `session`: run `role` on `input`, then its gates.
 * - `gates-only`: apply `patch` at the input's base commit and run the green gates, with no session:
 *   again after a `flaky` failure, or on tests the test author corrected.
 */
export interface NextBuild {
  role: string;
  mode: "session" | "gates-only";
  /** The store key of the attempt's `input.json`. */
  input: string;
  /** The store key of the patch to re-check, for `gates-only`. */
  patch?: string;
}

/**
 * A contract task (add-contract-tasks): a planned task with no source files, whose scenarios the
 * architect's contracts already satisfy. Only the test author builds it, and its tests must pass at once.
 */
export function isContractTask(task: { readonly files: readonly string[] }): boolean {
  return task.files.length === 0;
}

/** The roles the build container runs, each followed by its gates. */
export const BUILD_ROLES: readonly string[] = ["test-author", "implementer"];

/**
 * Which gates follow a build role: red after the test author, so its tests fail first, and green
 * after the implementer, and after the test author of a contract task. Undefined for a role with no gates.
 */
export function buildGateMode(role: string, task: { readonly files: readonly string[] }): "red" | "green" | undefined {
  if (role === "implementer") return "green";
  if (role === "test-author") return isContractTask(task) ? "green" : "red";
  return undefined;
}

/** `work-items/<changeId>/tasks/<taskId>`: everything of one task's builds. */
export function taskPrefix(changeId: string, taskId: string): string {
  return `work-items/${changeId}/tasks/${taskId}`;
}

/** The key of a task's `next.json`. */
export function nextBuildKey(changeId: string, taskId: string): string {
  return `${taskPrefix(changeId, taskId)}/next.json`;
}

/** Parses a `next.json`; throws naming the problem. */
export function parseNextBuild(raw: string): NextBuild {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("next.json is not JSON");
  }
  const value = data as Partial<Record<keyof NextBuild, unknown>> | null;
  if (typeof value !== "object" || value === null) throw new Error("next.json is not an object");
  const { role, mode, input, patch } = value;
  if (typeof role !== "string" || role === "") throw new Error("next.json has no role");
  if (mode !== "session" && mode !== "gates-only") throw new Error("next.json has no valid mode");
  if (typeof input !== "string" || input === "") throw new Error("next.json has no input key");
  if (patch !== undefined && typeof patch !== "string") throw new Error("next.json has an invalid patch key");
  if (mode === "gates-only" && patch === undefined) throw new Error("a gates-only next.json needs a patch key");
  return { role, mode, input, ...(patch === undefined ? {} : { patch }) };
}

/** The role of a design check's attempt, in state `design`: a gates run with no session (add-interim-contracts). */
export const DESIGN_CHECK_ROLE = "design-check";

/** `work-items/<changeId>/design/check/<n>`: one design check's input and outputs. */
export function designCheckPrefix(changeId: string, n: number): string {
  return `work-items/${changeId}/design/check/${String(n)}`;
}

/** The key of the pointer to an issue's next design check. */
export function nextDesignCheckKey(issueNumber: number): string {
  return `work-items/design-checks/${String(issueNumber)}/next.json`;
}

/** A design check's `next.json`: the store key of its `input.json`. */
export interface NextDesignCheck {
  input: string;
}

const DESIGN_CHECK_INPUT = /^work-items\/[a-z0-9]+(?:-[a-z0-9]+)*\/design\/check\/[1-9]\d*\/input\.json$/;

/** Parses a design check's `next.json`; throws naming the problem. */
export function parseNextDesignCheck(raw: string): NextDesignCheck {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("next.json is not JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("next.json is not an object");
  const { input, ...rest } = data as { input?: unknown };
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new Error(`next.json has unknown keys: ${unknown.join(", ")}`);
  if (typeof input !== "string" || !DESIGN_CHECK_INPUT.test(input)) throw new Error("next.json has no design check's input key");
  return { input };
}
