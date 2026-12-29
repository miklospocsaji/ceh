/**
 * `factory-build <role> --input <key> [--patch <key>]`: one build role's attempt in the build
 * container (ADR 0011; add-build-roles design.md, "The build container"). Every dependency is
 * passed in; `build-main.ts` wires in the real ones.
 *
 * `factory-build build --change <id> --task <id>` is the same attempt as the cloud's Build state
 * starts it (add-build-loop design, "Build task invocation"): the role, input key and, for a
 * gates-only run, patch key come from the task's `next.json`, which `step` wrote.
 *
 * `factory-build build --issue <n> --design` is a design's check (add-interim-contracts, decision 6),
 * as the state machine's CheckDesign starts it: the input key comes from the issue's pointer, which
 * Design wrote. It takes steps 1 to 3, then runs the `base` gates on the commit, with no session and
 * no role, and writes the outputs of step 7 with an empty patch and no messages.
 *
 * 1. Refuse to start (exit 2) if the environment holds any factory credential other than the
 *    model credential. The error names the variable, never its value.
 * 2. Read `input.json` from the store; check it, load its target (which must be the image's,
 *    `FACTORY_TARGET`), and check that the role runs in the build container.
 * 3. Clone the branch with no token into `<home>/work`, check out `baseCommit`, have the clone
 *    ignore Vitest's report folder (fix-red-gate-built-scenarios, decision 7), and run the target's
 *    install command there, online, with no credential in its environment.
 * 4. Run the role, recording its messages to `messages.jsonl` rather than the ledger.
 * 5. Run the diff check against `baseCommit`, from the input and never from the clone's HEAD.
 * 6. If the session and the diff check passed, run the gates: red after the test author, green
 *    after the implementer and after the test author of a contract task, a task with no source
 *    files (add-contract-tasks), with the model credential's value redacted. The red gate gets the
 *    tests that the test author declared as passing already (fix-red-gate-built-scenarios).
 * 7. Write `patch.diff`, `gates.json` (if the gates ran), `messages.jsonl` and, last,
 *    `outcome.json`, next to the input key. The model credential's value is redacted from what the
 *    role returned, since its notes can reach other roles and the issue (add-test-defect-route).
 *
 * With `--patch` (the implementer only; add-build-loop design, "Gates-only re-run"), steps 3 to 7
 * run with no session: the given patch is applied at `baseCommit` in place of step 4, and
 * `messages.jsonl` is empty. A patch that does not apply there is a failed outcome with the reason
 * `patch-conflict`, no gates and an empty patch (add-test-defect-route, decision 4).
 *
 * A task that came back to its test author (add-test-defect-route) has `returned` in its input: the
 * session's prompt holds it, and corrected tests that all pass are refused, not taken as a task
 * built already, unless the implementer's patch was empty. Under the same condition, a declared
 * test may pass only if the red gate had accepted it before the task came back
 * (fix-red-gate-built-scenarios, decision 4).
 *
 * A task that finishes an interim form of a contract (add-interim-contracts) has `finishes` in its
 * input: the prompt holds the forms, the implementer's guard and diff check allow their contract
 * files, and its test author's tests may always pass at once, since an implementer runs either way.
 * The worker checks the patch again against its own ledger.
 *
 * Exit 0 when the outcome is written, whether it passed or failed; 1 on a crash, with no outcome;
 * 2 on bad input.
 */
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import { parseArgs, promisify } from "node:util";
import { BuildOutcome, CodeReviewFinding, InterimForm, PlanResult, QaBuildFindings, TestResult, type GatesResult } from "@ceh/factory-artifacts";
import { redact, redactValue, runGates as defaultRunGates, targetGates, type RunGatesOptions } from "@ceh/factory-gates";
import {
  AttemptFailed,
  diffCheck,
  diffPatch,
  isContractFile,
  JsonlRecorder,
  RoleConfigError,
  renderTaskPrompt,
  writableFor,
  type PromptArtifact,
  type Recorder,
  type Role,
  type RunRole,
} from "@ceh/factory-roles";
import { BUILD_ROLES, buildGateMode, DESIGN_CHECK_ROLE, grantedContractFiles, nextBuildKey, nextDesignCheckKey, parseNextBuild, parseNextDesignCheck } from "@ceh/factory-orchestrator";
import { commandArgs, TargetConfigError, type Target } from "@ceh/factory-target";
import { z } from "zod";
import { checkKey, InvalidStoreKey, type ArtifactStore } from "./store.ts";

const run = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

export const BUILD_EXIT = { ok: 0, error: 1, invalid: 2 } as const;

export const BUILD_USAGE = "Usage: factory-build <role> --input <key> [--patch <key>]\n       factory-build build --change <change id> --task <task id>\n       factory-build build --issue <n> --design\n";

/** Factory credentials other than the model credential: the build container refuses to start with any of them (ADR 0011). */
export const FACTORY_CREDENTIALS = [
  "FACTORY_GITHUB_APP_PRIVATE_KEY",
  "FACTORY_GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "FACTORY_LEDGER_SECRET",
  "FACTORY_DATABASE_URL",
  "FACTORY_WEBHOOK_SECRET",
] as const;

/** The model credentials, whose values are redacted from the gates' output and from errors. */
export const MODEL_CREDENTIALS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;

/** Vitest's JSON reporter writes `.vitest/json/output.json`; only the clone's root folder is ignored. */
const VITEST_REPORTS = "/.vitest/";
const TASK_STUBS = "{taskStubs}";
/** The target a build image was built for, set by its `build.Dockerfile`. */
const TARGET_VAR = "FACTORY_TARGET";
const ROLE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** The positional that reads the attempt from the task's next.json. */
const FROM_NEXT = "build";
/** A change id (kebab-case, as Intake derives it) and a plan's task id. */
const CHANGE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ISSUE_NUMBER = /^[1-9]\d{0,9}$/;
const TASK_ID = /^\d{1,4}(\.\d{1,4}){1,4}$/;

/** One failed attempt: the gate result, the classification or the diff check. */
const Failure = z.strictObject({ reason: z.string().min(1), evidence: z.string() });

/** `input.json`: what the worker hands one build container run. */
export const BuildInput = z.strictObject({
  /** The target the work item belongs to: a folder under `targets/` in the image. */
  target: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "a target name"),
  changeId: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/, "a change id"),
  branch: z.string().min(1),
  baseCommit: z.string().regex(/^[0-9a-f]{40}$/, "a full commit SHA"),
  /** Cloned with no token. */
  cloneUrl: z.string().min(1),
  task: PlanResult.shape.tasks.element,
  /** The role's last failed attempt and, in `earlier`, up to 3 before it (fix-red-gate-built-scenarios, decision 6). */
  evidence: Failure.extend({ earlier: z.array(Failure).max(3).optional() }).optional(),
  /** Green gates: the scenario titles of every task done so far, this one included. */
  coveredSoFar: z.array(z.string()).optional(),
  /** The text of the `/resume` that started the execution, for the first build after it (add-work-item-resume). */
  ownerGuidance: z.string().min(1).optional(),
  /** In a fix round (add-reviewer): the findings of the review that reopened this task. */
  reviewFindings: z.array(CodeReviewFinding).optional(),
  /** In a QA fix round (add-qa-explorer): the failed scenarios and findings of the QA run that reopened this task. */
  qaFindings: QaBuildFindings.optional(),
  /** In a fix round: the red gate runs in its fix-round form. */
  fixRound: z.literal(true).optional(),
  /**
   * For the test author, when its tests were labelled `test-defect` (add-test-defect-route): the
   * implementer's failed attempt, bounded, and the tests that the red gate had accepted as passing
   * already before it (fix-red-gate-built-scenarios). Inputs written before that field lack it.
   */
  returned: z
    .strictObject({
      evidence: z.string(),
      notes: z.string(),
      patch: z.string(),
      alreadyPassing: z.array(z.strictObject({ file: z.string(), scenario: z.string(), name: z.string() })).optional(),
    })
    .optional(),
  /** The interim forms the task finishes, by the accepted plan and design (add-interim-contracts). */
  finishes: z.array(InterimForm).min(1).optional(),
});
export type BuildInput = z.infer<typeof BuildInput>;

/** A design check's `input.json` (add-interim-contracts, decision 6): a commit to run the `base` gates on, with no task or role. */
export const DesignCheckInput = z.strictObject({
  target: BuildInput.shape.target,
  changeId: BuildInput.shape.changeId,
  branch: BuildInput.shape.branch,
  baseCommit: BuildInput.shape.baseCommit,
  cloneUrl: BuildInput.shape.cloneUrl,
  /** The scenario titles of unfinished tasks whose tests are committed: a test that belongs to one of them (its exact title, or that and one case in brackets) may fail. */
  toleratedScenarios: z.array(z.string().min(1)),
});
export type DesignCheckInput = z.infer<typeof DesignCheckInput>;

export interface BuildDeps {
  env: Record<string, string | undefined>;
  store: ArtifactStore;
  /** The run's home: the clone goes to `<home>/work`. */
  home: string;
  /** The role runner around the run's recorder; the container is `build` only when `FACTORY_CONTAINER=build`. */
  createRunRole: (options: { recorder: Recorder; container: "worker" | "build" }) => RunRole;
  /** Loads a target's config from the image. */
  loadTarget: (name: string) => Promise<Target>;
  /** Loads a role, resolved for the target. */
  loadRole: (name: string, target: Target) => Promise<Role>;
  /** Installs the clone's dependencies; defaults to the target's install command, with no credential. */
  install?: (worktree: string, command: string) => Promise<void>;
  /** Defaults to the gates of add-build-gates. */
  runGates?: (options: RunGatesOptions) => Promise<GatesResult>;
  /** Makes the attempt's patch; defaults to `diffPatch`. */
  makePatch?: (worktree: string, baseCommit: string) => Promise<string>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Why the build container must not start, naming each factory credential set (never its value); undefined if none is. */
export function credentialRefusal(env: Record<string, string | undefined>): string | undefined {
  const present = FACTORY_CREDENTIALS.filter((name) => env[name] !== undefined);
  if (present.length === 0) return undefined;
  return `refusing to start: ${present.join(", ")} must not be set; the build container holds only the model credential`;
}

/** Input the build refuses with exit 2. */
class InvalidInput extends Error {}

export async function runBuild(argv: string[], deps: BuildDeps): Promise<number> {
  const refusal = credentialRefusal(deps.env);
  if (refusal !== undefined) {
    deps.err(`factory-build: ${refusal}\n`);
    return BUILD_EXIT.invalid;
  }
  const secrets = MODEL_CREDENTIALS.flatMap((name) => deps.env[name] ?? []);

  try {
    const args = parseBuildArgs(argv);
    if ("issueNumber" in args) return await checkDesign(deps, args.issueNumber, secrets);
    const { roleName, inputKey, patchKey } = await resolveBuildArgs(deps.store, args);
    const input = await readInput(deps.store, inputKey, BuildInput);
    const target = await requireTarget(deps, input.target);
    const role = await requireBuildRole(deps, roleName, target);
    const patch = patchKey === undefined ? undefined : await readPatch(deps.store, role, patchKey);
    return await build(deps, target, role, input, inputKey, secrets, patch);
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error), secrets);
    if (error instanceof InvalidInput) {
      deps.err(`factory-build: ${message}\n${error.message.startsWith("usage") ? `\n${BUILD_USAGE}` : ""}`);
      return BUILD_EXIT.invalid;
    }
    deps.err(`factory-build: ${message}\n`);
    return BUILD_EXIT.error;
  }
}

interface BuildArgs {
  roleName: string;
  inputKey: string;
  patchKey: string | undefined;
}

/** `<role> --input` as given, or `build --change --task` read from the task's next.json. */
async function resolveBuildArgs(store: ArtifactStore, args: BuildArgs | { changeId: string; taskId: string }): Promise<BuildArgs> {
  if (!("changeId" in args)) return args;
  const key = nextBuildKey(args.changeId, args.taskId);
  let raw: string;
  try {
    raw = await store.get(key);
  } catch (error) {
    throw new InvalidInput(`cannot read the next build ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let next;
  try {
    next = parseNextBuild(raw);
  } catch (error) {
    throw new InvalidInput(`the next build ${key} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  return checkedArgs(next.role, next.input, next.mode === "gates-only" ? next.patch : undefined);
}

function parseBuildArgs(argv: string[]): BuildArgs | { changeId: string; taskId: string } | { issueNumber: number } {
  let positionals: string[];
  let values: { input?: string | undefined; patch?: string | undefined; change?: string | undefined; task?: string | undefined; issue?: string | undefined; design?: boolean | undefined };
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: { input: { type: "string" }, patch: { type: "string" }, change: { type: "string" }, task: { type: "string" }, issue: { type: "string" }, design: { type: "boolean" } },
    });
    positionals = parsed.positionals;
    values = parsed.values;
  } catch (error) {
    throw new InvalidInput(`usage: ${error instanceof Error ? error.message : String(error)}`);
  }
  const [roleName, ...rest] = positionals;
  if (roleName === undefined) throw new InvalidInput("usage: no role given");
  if (rest.length > 0) throw new InvalidInput(`usage: unexpected argument ${rest[0] ?? ""}`);

  if (values.design === true || values.issue !== undefined) {
    const { issue } = values;
    if (roleName !== FROM_NEXT || [values.input, values.patch, values.change, values.task].some((value) => value !== undefined)) throw new InvalidInput("usage: --issue and --design go with build, and with nothing else");
    if (values.design !== true || issue === undefined) throw new InvalidInput("usage: a design check needs --issue and --design");
    if (!ISSUE_NUMBER.test(issue)) throw new InvalidInput("usage: --issue must be an issue number");
    return { issueNumber: Number(issue) };
  }
  if (roleName === FROM_NEXT) {
    const { change, task } = values;
    if (values.input !== undefined || values.patch !== undefined) throw new InvalidInput("usage: build takes --change and --task, not --input or --patch");
    if (change === undefined || task === undefined) throw new InvalidInput("usage: build needs --change and --task");
    if (!CHANGE_ID.test(change)) throw new InvalidInput("usage: --change must be a change id");
    if (!TASK_ID.test(task)) throw new InvalidInput("usage: --task must be a task id such as 1.1");
    return { changeId: change, taskId: task };
  }
  if (values.change !== undefined || values.task !== undefined) throw new InvalidInput("usage: --change and --task go with build, not a role");
  return checkedArgs(roleName, values.input, values.patch);
}

function checkedArgs(roleName: string, inputKey: string | undefined, patchKey: string | undefined): BuildArgs {
  if (!ROLE_NAME.test(roleName)) throw new InvalidInput("usage: the role must be a role name");
  if (inputKey === undefined) throw new InvalidInput("usage: --input is required");
  try {
    checkKey(inputKey);
    if (patchKey !== undefined) checkKey(patchKey);
  } catch (error) {
    if (error instanceof InvalidStoreKey) throw new InvalidInput(error.message);
    throw error;
  }
  return { roleName, inputKey, patchKey };
}

/** The patch of a gates-only run; only the implementer's green gates are re-run. */
async function readPatch(store: ArtifactStore, role: Role, key: string): Promise<string> {
  if (role.name !== "implementer") throw new InvalidInput(`--patch re-runs the implementer's green gates, which do not follow role ${role.name}`);
  try {
    return await store.get(key);
  } catch (error) {
    throw new InvalidInput(`cannot read the patch ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readInput<T>(store: ArtifactStore, key: string, schema: z.ZodType<T>): Promise<T> {
  let raw: string;
  try {
    raw = await store.get(key);
  } catch (error) {
    throw new InvalidInput(`cannot read the input ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new InvalidInput(`the input ${key} is not JSON`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new InvalidInput(`the input ${key} is invalid:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The input's target, which must be the one this image was built for (`FACTORY_TARGET`), loaded from the image. */
async function requireTarget(deps: BuildDeps, name: string): Promise<Target> {
  const own = deps.env[TARGET_VAR];
  if (own !== undefined && own !== name) throw new InvalidInput(`the input is for target ${name}, but this build image is for target ${own} (${TARGET_VAR})`);
  try {
    return await deps.loadTarget(name);
  } catch (error) {
    if (error instanceof TargetConfigError) throw new InvalidInput(error.message);
    throw error;
  }
}

async function requireBuildRole(deps: BuildDeps, name: string, target: Target): Promise<Role> {
  let role: Role;
  try {
    role = await deps.loadRole(name, target);
  } catch (error) {
    throw new InvalidInput(error instanceof Error ? error.message : String(error));
  }
  if (role.runsIn !== "build") throw new InvalidInput(`role ${name} runs in the worker, not the build container`);
  if (!BUILD_ROLES.includes(name)) throw new InvalidInput(`role ${name} has no gates to run after it`);
  return role;
}

async function build(deps: BuildDeps, target: Target, role: Role, input: BuildInput, inputKey: string, secrets: string[], patch: string | undefined): Promise<number> {
  const { store, env } = deps;
  const { changeId, baseCommit, task } = input;
  // Red after the test author, green after the implementer and after a contract task's test author (add-contract-tasks).
  const mode = buildGateMode(role.name, task) ?? "green";
  const prefix = posix.dirname(inputKey);
  const key = (file: string) => `${prefix}/${file}`;

  const { worktree, installMs } = await checkout(deps, target, input);

  const stubs = role.writable.includes(TASK_STUBS) ? await newFiles(worktree, baseCommit, task.files.filter((file) => !isContractFile(file, target.contracts))) : [];
  const contractFiles = await grantedContractFiles(role.name, input.finishes ?? [], target.contracts, (file) => existsAt(worktree, baseCommit, file));
  const recorder = new JsonlRecorder();

  let roleResult: unknown;
  let reason: BuildOutcome["reason"];
  if (patch !== undefined) {
    if (!(await applyPatch(worktree, patch, env))) reason = "patch-conflict";
  } else {
    const runRole = deps.createRunRole({ recorder, container: env["FACTORY_CONTAINER"] === "build" ? "build" : "worker" });
    const prompt = renderTaskPrompt({
      changeId,
      task,
      changeFiles: await changeFiles(worktree, changeId),
      ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
      ...(input.ownerGuidance === undefined ? {} : { ownerGuidance: input.ownerGuidance }),
      ...(input.reviewFindings === undefined ? {} : { reviewFindings: input.reviewFindings }),
      ...(input.qaFindings === undefined ? {} : { qaFindings: input.qaFindings }),
      ...(input.returned === undefined ? {} : { returned: input.returned }),
      ...(input.finishes === undefined ? {} : { finishes: { role: role.name, forms: input.finishes } }),
    });
    try {
      roleResult = await runRole(role, {
        id: `${changeId}/${task.id}`,
        changeId,
        worktree,
        issue: { title: "", body: "" },
        changeFiles: [],
        specs: [],
        taskStubs: stubs,
        contractFiles,
        prompt,
      });
    } catch (error) {
      if (error instanceof RoleConfigError) throw new InvalidInput(error.message);
      if (!(error instanceof AttemptFailed)) throw error;
      reason = error.reason;
    }
  }

  const check = await diffCheck(worktree, baseCommit, writableFor(role, changeId, stubs, contractFiles), stubs);
  if (reason === undefined && !check.passed) reason = "diff-check";

  let gatesKey: string | undefined;
  if (reason === undefined) {
    const gates = await (deps.runGates ?? defaultRunGates)({
      worktree,
      changeId,
      task: { id: task.id, scenarios: task.scenarios, coveredSoFar: input.coveredSoFar },
      mode,
      ...(mode === "red" ? redOptions(input, roleResult) : {}),
      secrets,
      ...targetGates(target),
    });
    gatesKey = key("gates.json");
    await store.put(gatesKey, `${JSON.stringify(gates, null, 2)}\n`);
    if (!gates.passed) reason = mode;
  }

  const patchKey = key("patch.diff");
  const messagesKey = key("messages.jsonl");
  // A patch that cannot be made still leaves the messages and a failed outcome behind
  // (add-build-loop, "A failed patch still leaves evidence"); the git error names paths, never secrets.
  let patchText = "";
  try {
    patchText = await (deps.makePatch ?? diffPatch)(worktree, baseCommit);
  } catch (error) {
    deps.err(`factory-build: making the patch failed, so the attempt fails with an empty patch: ${error instanceof Error ? error.message : String(error)}\n`);
    reason ??= "error";
  }
  await store.put(patchKey, patchText);
  await store.put(messagesKey, recorder.toJsonl());
  const outcome = BuildOutcome.parse({
    role: role.name,
    outcome: reason === undefined ? "passed" : "failed",
    ...(reason === undefined ? {} : { reason }),
    ...(roleResult === undefined ? {} : { roleResult: redactValue(roleResult, secrets) }),
    diffCheck: check,
    ...(gatesKey === undefined ? {} : { gates: gatesKey }),
    patch: patchKey,
    messages: messagesKey,
    baseCommit,
    installMs,
  });
  await store.put(key("outcome.json"), `${JSON.stringify(outcome, null, 2)}\n`);
  deps.out(`factory-build: ${role.name}${patch === undefined ? "" : " (gates only)"} for task ${task.id} of ${changeId}: ${outcome.outcome}${reason === undefined ? "" : ` (${reason})`}\n`);
  return BUILD_EXIT.ok;
}

/** What the red gate is told beside the task: its fix-round form, or which of the task's tests may pass already. */
function redOptions(input: BuildInput, roleResult: unknown): Pick<RunGatesOptions, "fixRound" | "acceptBuilt" | "mayPass" | "acceptedBefore"> {
  if (input.fixRound === true) return { fixRound: true };
  const { returned } = input;
  const tested = TestResult.safeParse(roleResult);
  const mayPass = tested.success ? tested.data.alreadyPassing : [];
  // Corrected tests must fail again without the patch, if it changed anything (add-test-defect-route, decision 6). Their
  // author has seen that patch, so a declaration counts only for a test accepted before (fix-red-gate-built-scenarios,
  // decision 4). Not for a task that finishes an interim form, which is never done without its implementer (add-interim-contracts, decision 4).
  if (returned !== undefined && returned.patch.trim() !== "" && input.finishes === undefined) return { mayPass, acceptedBefore: returned.alreadyPassing ?? [] };
  // A task an earlier task built: its test author's passing tests run the green checks (add-contract-tasks).
  return { mayPass, acceptBuilt: true };
}

/** A design's check: the `base` gates on the input's commit, with no session (add-interim-contracts, decision 6). */
async function checkDesign(deps: BuildDeps, issueNumber: number, secrets: string[]): Promise<number> {
  const { store } = deps;
  const pointer = nextDesignCheckKey(issueNumber);
  let inputKey: string;
  try {
    inputKey = parseNextDesignCheck(await store.get(pointer)).input;
  } catch (error) {
    throw new InvalidInput(`cannot read the next design check ${pointer}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const input = await readInput(store, inputKey, DesignCheckInput);
  const { changeId, baseCommit, toleratedScenarios } = input;
  if (!inputKey.startsWith(`work-items/${changeId}/`)) throw new InvalidInput(`the input ${inputKey} is for the change ${changeId}`);
  const target = await requireTarget(deps, input.target);
  const key = (file: string) => `${posix.dirname(inputKey)}/${file}`;

  const { worktree, installMs } = await checkout(deps, target, input);
  const gates = await (deps.runGates ?? defaultRunGates)({ worktree, changeId, mode: "base", toleratedScenarios, secrets, ...targetGates(target) });
  await store.put(key("gates.json"), `${JSON.stringify(gates, null, 2)}\n`);
  await store.put(key("patch.diff"), "");
  await store.put(key("messages.jsonl"), "");
  const outcome = BuildOutcome.parse({
    role: DESIGN_CHECK_ROLE,
    outcome: gates.passed ? "passed" : "failed",
    ...(gates.passed ? {} : { reason: "base" }),
    // Nothing wrote to the clone but the target's own commands.
    diffCheck: { passed: true, outside: [] },
    gates: key("gates.json"),
    patch: key("patch.diff"),
    messages: key("messages.jsonl"),
    baseCommit,
    installMs,
  });
  await store.put(key("outcome.json"), `${JSON.stringify(outcome, null, 2)}\n`);
  deps.out(`factory-build: design check of ${changeId} at ${baseCommit.slice(0, 7)}: ${outcome.outcome}\n`);
  return BUILD_EXIT.ok;
}

/** The input's commit in `<home>/work`, with the target's dependencies installed, and how long that took. */
async function checkout(deps: BuildDeps, target: Target, input: CloneInput): Promise<{ worktree: string; installMs: number }> {
  const { env } = deps;
  const worktree = join(deps.home, "work");
  await clone(input, worktree, env);
  await ignoreReports(worktree);
  const installStarted = performance.now();
  await (deps.install ?? ((dir: string, command: string) => install(dir, command, env)))(worktree, target.commands.install);
  const installMs = Math.round(performance.now() - installStarted);
  deps.out(`factory-build: install: \`${target.commands.install}\` took ${(installMs / 1000).toFixed(1)} s\n`);
  return { worktree, installMs };
}

/** No credential of any kind: git and pnpm see only these. The synth task's commands too (add-test-deploy). */
export function toolEnv(env: Record<string, string | undefined>): Record<string, string> {
  return {
    PATH: env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: env["HOME"] ?? "/tmp",
    TMPDIR: env["TMPDIR"] ?? "/tmp",
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
  };
}

type CloneInput = Pick<BuildInput, "branch" | "cloneUrl" | "baseCommit">;

/** The branch, cloned with no token, at `baseCommit`. */
async function clone(input: CloneInput, worktree: string, env: Record<string, string | undefined>): Promise<void> {
  const options = { env: toolEnv(env), maxBuffer: MAX_BUFFER };
  await run("git", ["clone", "--quiet", "--no-checkout", "--branch", input.branch, "--", input.cloneUrl, worktree], options);
  await run("git", ["checkout", "--quiet", "--detach", input.baseCommit], { ...options, cwd: worktree });
}

/**
 * Has the clone ignore Vitest's report folder, whatever the target's own ignore rules say
 * (fix-red-gate-built-scenarios, decision 7): a report left there must neither fail the diff check
 * nor get into the patch. It hides no source, since what is ignored is never committed.
 */
async function ignoreReports(worktree: string): Promise<void> {
  const file = join(worktree, ".git/info/exclude");
  await mkdir(dirname(file), { recursive: true });
  const existing = await readFile(file, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
  await writeFile(file, `${existing}${existing === "" || existing.endsWith("\n") ? "" : "\n"}${VITEST_REPORTS}\n`);
}

/**
 * Applies a gates-only run's patch to the clone, as `diffPatch` made it: binary, untracked files
 * included. False when it does not apply (git's exit code 1): git then changed nothing.
 */
async function applyPatch(worktree: string, patch: string, env: Record<string, string | undefined>): Promise<boolean> {
  if (patch === "") return true;
  const file = join(worktree, "..", "rerun.patch");
  await writeFile(file, patch);
  try {
    await run("git", ["apply", "--binary", file], { cwd: worktree, env: toolEnv(env), maxBuffer: MAX_BUFFER });
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/**
 * The target's install command, in the clone, from the registry (ADR 0010, amendment of
 * add-target-repositories): the image holds no dependencies of the target's. Its environment is
 * `toolEnv`, so dependency scripts see no credential.
 */
async function install(worktree: string, command: string, env: Record<string, string | undefined>): Promise<void> {
  const [file, ...args] = commandArgs(command);
  await run(file, args, { cwd: worktree, env: toolEnv(env), maxBuffer: MAX_BUFFER });
}

/** The task's files that did not exist at `baseCommit`: the test author's stubs. */
async function newFiles(worktree: string, baseCommit: string, files: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) if (!(await existsAt(worktree, baseCommit, file))) found.push(file);
  return found;
}

async function existsAt(worktree: string, commit: string, file: string): Promise<boolean> {
  return run("git", ["cat-file", "-e", `${commit}:${file}`], { cwd: worktree }).then(
    () => true,
    () => false,
  );
}

/** Every file of `openspec/changes/<changeId>/` in the clone, sorted; none if the folder is missing. */
async function changeFiles(worktree: string, changeId: string): Promise<PromptArtifact[]> {
  const dir = join(worktree, "openspec/changes", changeId);
  let entries: string[];
  try {
    entries = await readdir(dir, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: PromptArtifact[] = [];
  for (const entry of entries.sort()) {
    const path = join(dir, entry);
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EISDIR") continue;
      throw error;
    }
    files.push({ path: relative(worktree, path).split(sep).join("/"), content });
  }
  return files;
}
