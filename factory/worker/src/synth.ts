/**
 * `factory-synth --change <id>`: synthesises a deploy's cloud assembly in the target's build
 * image, with no secrets (add-test-deploy design, "The synth task"; ADR 0018). Every dependency is
 * passed in; `synth-main.ts` wires in the real ones.
 *
 * 1. Refuse to start (exit 2) if the environment holds any factory credential the build container
 *    refuses, or a model credential. The error names the variable, never its value.
 * 2. Read the change's `next.json` for the current deploy, then its `input.json`; check it, and
 *    load its target, which must be the image's (`FACTORY_TARGET`).
 * 3. Clone the input's branch (`test`, or the default branch for `prod`) with no token into
 *    `<home>/work` and check out the input's commit, which the branch may no longer hold. Run the
 *    target's install, then the synth command of the input's environment with
 *    `{out}` as `<home>/assembly`, outside the clone. Both see only `toolEnv`: no `AWS_*`, so the
 *    task role's credentials are not handed to agent-written code (it can still reach the ECS
 *    credential endpoint; that role can only write synth outputs).
 * 4. Pack the folder into `assembly.tar.gz` and upload it, then write `outcome.json` with the end
 *    of the output. A failed install or synth writes a failed outcome and no assembly.
 *
 * Exit 0 when the outcome is written, passed or failed; 1 on a crash, with no outcome; 2 on bad
 * input.
 */
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { DEPLOY_LOG_LIMIT, DeployInput, DeployNext, type DeployOutcome } from "@ceh/factory-artifacts";
import { assemblyKey, deployInputKey, deployNextKey, synthOutcomeKey } from "@ceh/factory-orchestrator";
import { commandArgs, TargetConfigError, type Target } from "@ceh/factory-target";
import { z } from "zod";
import { FACTORY_CREDENTIALS, MODEL_CREDENTIALS, toolEnv } from "./build.ts";
import type { FileStore } from "./store.ts";

const run = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
const OUT = "{out}";
/** The target a build image was built for, set by its `build.Dockerfile`. */
const TARGET_VAR = "FACTORY_TARGET";
const CHANGE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export const SYNTH_EXIT = { ok: 0, error: 1, invalid: 2 } as const;
export const SYNTH_USAGE = "Usage: factory-synth --change <change id>\n";

export interface SynthDeps {
  env: Record<string, string | undefined>;
  store: FileStore;
  /** The run's home: the clone goes to `<home>/work`, the assembly to `<home>/assembly`. */
  home: string;
  /** Loads a target's config from the image. */
  loadTarget: (name: string) => Promise<Target>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Why the synth task must not start, naming each credential set (never its value); undefined if none is. */
export function synthCredentialRefusal(env: Record<string, string | undefined>): string | undefined {
  const present = [...FACTORY_CREDENTIALS, ...MODEL_CREDENTIALS].filter((name) => env[name] !== undefined);
  if (present.length === 0) return undefined;
  return `refusing to start: ${present.join(", ")} must not be set; the synth task holds no secret`;
}

/** Input the synth task refuses with exit 2. */
export class InvalidDeployInput extends Error {}

export async function runSynth(argv: string[], deps: SynthDeps): Promise<number> {
  const refusal = synthCredentialRefusal(deps.env);
  if (refusal !== undefined) {
    deps.err(`factory-synth: ${refusal}\n`);
    return SYNTH_EXIT.invalid;
  }
  try {
    const changeId = parseChangeArg(argv);
    const { input } = await readDeployInput(deps.store, changeId);
    const target = await requireTarget(deps.env, deps.loadTarget, input.target);
    return await synth(deps, target, input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof InvalidDeployInput) {
      deps.err(`factory-synth: ${message}\n${message.startsWith("usage") ? `\n${SYNTH_USAGE}` : ""}`);
      return SYNTH_EXIT.invalid;
    }
    deps.err(`factory-synth: ${message}\n`);
    return SYNTH_EXIT.error;
  }
}

/** `--change <id>`, and nothing else. */
export function parseChangeArg(argv: string[]): string {
  let values: { change?: string | undefined };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { change: { type: "string" } } }));
  } catch (error) {
    throw new InvalidDeployInput(`usage: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (positionals.length > 0) throw new InvalidDeployInput(`usage: unexpected argument ${positionals[0] ?? ""}`);
  if (values.change === undefined) throw new InvalidDeployInput("usage: --change is required");
  if (!CHANGE_ID.test(values.change)) throw new InvalidDeployInput("usage: --change must be a change id");
  return values.change;
}

/** The current deploy's input, from `next.json` and `<n>/input.json`; it must be for the change. */
export async function readDeployInput(store: FileStore, changeId: string): Promise<{ input: DeployInput }> {
  const next = await readJson(store, deployNextKey(changeId), DeployNext);
  const input = await readJson(store, deployInputKey(changeId, next.deploy), DeployInput);
  if (input.changeId !== changeId || input.deploy !== next.deploy) throw new InvalidDeployInput(`the input ${deployInputKey(changeId, next.deploy)} is for another deploy`);
  return { input };
}

async function readJson<T>(store: FileStore, key: string, schema: z.ZodType<T>): Promise<T> {
  let raw: string;
  try {
    raw = await store.get(key);
  } catch (error) {
    throw new InvalidDeployInput(`cannot read ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new InvalidDeployInput(`${key} is not JSON`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new InvalidDeployInput(`${key} is invalid:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The input's target, which must be the image's (`FACTORY_TARGET`), loaded from the image. */
export async function requireTarget(env: Record<string, string | undefined>, load: (name: string) => Promise<Target>, name: string): Promise<Target> {
  const own = env[TARGET_VAR];
  if (own !== undefined && own !== name) throw new InvalidDeployInput(`the input is for target ${name}, but this image is for target ${own} (${TARGET_VAR})`);
  try {
    return await load(name);
  } catch (error) {
    if (error instanceof TargetConfigError) throw new InvalidDeployInput(error.message);
    throw error;
  }
}

/** The end of a log, at most DEPLOY_LOG_LIMIT characters. */
export function logTail(log: string): string {
  return log.length <= DEPLOY_LOG_LIMIT ? log : log.slice(log.length - DEPLOY_LOG_LIMIT);
}

/** A command's output, and whether it failed; never throws for a failed command. */
async function runLogged(file: string, args: string[], options: { cwd: string; env: Record<string, string> }): Promise<{ ok: boolean; log: string }> {
  const header = `$ ${[file, ...args].join(" ")}\n`;
  try {
    const { stdout, stderr } = await run(file, args, { ...options, maxBuffer: MAX_BUFFER });
    return { ok: true, log: header + stdout + stderr };
  } catch (error) {
    const { stdout, stderr, message } = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, log: `${header}${stdout ?? ""}${stderr ?? ""}${stdout === undefined && stderr === undefined ? `${message ?? ""}\n` : ""}` };
  }
}

async function synth(deps: SynthDeps, target: Target, input: DeployInput): Promise<number> {
  const { store, env } = deps;
  const worktree = join(deps.home, "work");
  const assembly = join(deps.home, "assembly");
  const tools = toolEnv(env);

  await clone(input, worktree, tools);
  let log = "";
  const write = async (outcome: DeployOutcome): Promise<number> => {
    await store.put(synthOutcomeKey(input.changeId, input.deploy), `${JSON.stringify(outcome, null, 2)}\n`);
    deps.out(`factory-synth: deploy ${String(input.deploy)} of ${input.changeId} at ${input.commit}: ${outcome.passed ? "passed" : `failed (${outcome.reason ?? ""})`}\n`);
    return SYNTH_EXIT.ok;
  };

  const [installFile, ...installArgs] = commandArgs(target.commands.install);
  const installed = await runLogged(installFile, installArgs, { cwd: worktree, env: tools });
  log += installed.log;
  if (!installed.ok) return write({ passed: false, reason: "synth-failed", detail: `the install command \`${target.commands.install}\` failed`, log: logTail(log) });

  await mkdir(assembly, { recursive: true });
  // The input's environment chooses the command (add-acceptance-release, decision 14).
  const command = target.environments[input.environment].synth;
  const [synthFile, ...synthArgs] = commandArgs(command.replace(OUT, assembly));
  const synthesised = await runLogged(synthFile, synthArgs, { cwd: worktree, env: tools });
  log += synthesised.log;
  if (!synthesised.ok) return write({ passed: false, reason: "synth-failed", detail: `the synth command \`${command}\` failed`, log: logTail(log) });

  // Links are packed as links, so the deployer's listing refuses them.
  const archive = join(deps.home, "assembly.tar.gz");
  await run("tar", ["-czf", archive, "-C", assembly, "."], { env: tools, maxBuffer: MAX_BUFFER });
  await store.putFile(assemblyKey(input.changeId, input.deploy), archive);
  return write({ passed: true, log: logTail(log) });
}

/**
 * The input's branch, cloned with no token, at the input's commit. A forced push may have left the
 * commit off every branch; it is then fetched by its id.
 */
async function clone(input: DeployInput, worktree: string, env: Record<string, string>): Promise<void> {
  const options = { env, maxBuffer: MAX_BUFFER };
  await run("git", ["clone", "--quiet", "--no-checkout", "--branch", input.branch, "--", input.cloneUrl, worktree], options);
  try {
    await run("git", ["cat-file", "-e", `${input.commit}^{commit}`], { ...options, cwd: worktree });
  } catch {
    await run("git", ["fetch", "--quiet", "origin", input.commit], { ...options, cwd: worktree });
  }
  await run("git", ["checkout", "--quiet", "--detach", input.commit], { ...options, cwd: worktree });
}
