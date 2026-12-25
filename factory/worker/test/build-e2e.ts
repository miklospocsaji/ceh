/**
 * What the end-to-end tests of the build container share (`build-e2e.live.test.ts`,
 * `build-interim.live.test.ts`): vocab's build image, a clone of vocab with a fixture change on a
 * branch, a bare copy of it as the remote, a store mounted at `/store`, and one `factory-build` run.
 *
 * Api-key mode, with the roles' own budgets. Needs Docker and ANTHROPIC_API_KEY in .env.local.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BuildOutcome, GatesResult } from "@ceh/factory-artifacts";
import { redact } from "@ceh/factory-gates";
import { expect } from "vitest";
import type { BuildInput } from "../src/build.ts";
import { assembleBuildDockerfile, dockerBuildArgs } from "../src/image.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const KEY = "ANTHROPIC_API_KEY";

export interface RoleRun {
  status: number | null;
  output: string;
  wallMs: number;
  outcome: BuildOutcome;
  gates: GatesResult | undefined;
  costUsd: number;
  turns: number | undefined;
}

export interface BuildE2eOptions {
  /** The start of the temp folder's name. */
  parentPrefix: string;
  /** Also the branch. */
  changeId: string;
  /** As Step writes it: a task's `finishes` are not in it, but its interim forms are beside it in the input. */
  task: Omit<BuildInput["task"], "finishes">;
  coveredSoFar: string[];
  /** Writes the change, and any code it starts from, into the clone; everything is then committed. */
  prepare: (work: string) => void;
}

export interface BuildE2ePaths {
  work: string;
  remote: string;
  store: string;
  /** The commit of the prepared change. */
  base: string;
}

export interface BuildE2e {
  /** For `beforeAll`: the clone, the remote, the store and the image. */
  start: () => void;
  /** For `afterAll`: prints the costs and cleans up. */
  stop: () => void;
  paths: () => BuildE2ePaths;
  /** One `factory-build <role> --input <key> [--patch <key>]` run in the build image, as a local run starts it. */
  factoryBuild: (role: string, baseCommit: string, attempt: string, extra?: Pick<BuildInput, "returned" | "finishes"> & { patch?: string }) => RoleRun;
  /** Commits a build role's patch on the change branch and pushes it, as the worker's Record step will. */
  record: (role: string, patchKey: string) => string;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8" });
}

export function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

export function createBuildE2e({ parentPrefix, changeId, task, coveredSoFar, prepare }: BuildE2eOptions): BuildE2e {
  const image = `factory-worker-build:e2e-${randomBytes(4).toString("hex")}`;
  /** Empty until `start` has made them, so `stop` cleans up only what exists. */
  let parent = "";
  let work = "";
  let remote = "";
  let store = "";
  let base = "";
  const runs: Record<string, RoleRun> = {};

  const start = (): void => {
    expect(process.env[KEY], `${KEY} must be set (in .env.local)`).toBeTruthy();
    parent = realpathSync(mkdtempSync(join(tmpdir(), parentPrefix)));
    work = join(parent, "work");
    remote = join(parent, "remote.git");
    store = join(parent, "store");

    // The target's repository at its default branch, plus the fixture change.
    git(parent, "clone", "--quiet", "https://github.com/miklospocsaji/vocab.git", work);
    git(work, "checkout", "--quiet", "-b", changeId);
    prepare(work);
    git(work, "add", "--all");
    git(work, "commit", "--quiet", "-m", `${changeId}: proposal, design and plan`);
    base = git(work, "rev-parse", "HEAD").trim();
    git(parent, "clone", "--quiet", "--bare", work, remote);
    execFileSync("chmod", ["-R", "a+rX", remote]);

    // The container's factory user (uid 10001) writes the outputs.
    mkdirSync(store);
    chmodSync(store, 0o777);

    execFileSync("docker", dockerBuildArgs(assembleBuildDockerfile("vocab"), image), {
      cwd: REPO_ROOT,
      stdio: ["ignore", "ignore", "inherit"],
    });
  };

  const stop = (): void => {
    const roles = Object.entries(runs);
    const total = roles.reduce((sum, [, run]) => sum + run.costUsd, 0);
    console.log(
      [...roles.map(([role, run]) => `  ${role}: $${run.costUsd.toFixed(4)}, ${String(run.turns ?? "?")} turns, ${(run.wallMs / 1000).toFixed(1)} s wall`), `  total: $${total.toFixed(4)}`].join(
        "\n",
      ),
    );
    // The store holds files of the container's user: remove them from inside a container.
    if (store !== "") {
      spawnSync("docker", ["run", "--rm", "--user", "root", "--mount", `type=bind,source=${store},destination=/store`, "--entrypoint", "rm", image, "-rf", "/store/work-items"], { stdio: "ignore" });
    }
    spawnSync("docker", ["image", "rm", "--force", image], { stdio: "ignore" });
    if (parent !== "") rmSync(parent, { recursive: true, force: true });
  };

  const factoryBuild: BuildE2e["factoryBuild"] = (role, baseCommit, attempt, { patch, ...extra } = {}) => {
    const prefix = `work-items/${changeId}/tasks/${task.id}/${role}/${attempt}`;
    put(store, `${prefix}/input.json`, `${JSON.stringify({ target: "vocab", changeId, branch: changeId, baseCommit, cloneUrl: "/tmp/remote.git", task, coveredSoFar, ...extra }, null, 2)}\n`);
    // The container's factory user (uid 10001) writes its outputs next to the input.
    for (let dir = prefix; dir !== "."; dir = dirname(dir)) chmodSync(join(store, dir), 0o777);

    const started = performance.now();
    const run = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--env",
        KEY,
        "--env",
        "FACTORY_AUTH_MODE=api-key",
        "--env",
        "FACTORY_STORE_DIR=/store",
        "--mount",
        `type=bind,source=${store},destination=/store`,
        "--mount",
        `type=bind,source=${remote},destination=/seed/remote.git,readonly`,
        "--entrypoint",
        "sh",
        image,
        "-c",
        'cp -R /seed/remote.git /tmp/remote.git && exec node /app/factory/worker/src/build-main.ts "$@"',
        "factory-build",
        role,
        "--input",
        `${prefix}/input.json`,
        ...(patch === undefined ? [] : ["--patch", patch]),
      ],
      { encoding: "utf8", env: { PATH: process.env["PATH"], [KEY]: process.env[KEY] }, maxBuffer: 64 * 1024 * 1024 },
    );
    const wallMs = Math.round(performance.now() - started);
    const output = redact(`${run.stdout}${run.stderr}`, [process.env[KEY] ?? ""].filter((value) => value !== ""));
    console.log(`--- factory-build ${role} ${attempt} (exit ${String(run.status)}, ${String(wallMs)} ms)\n${output}`);

    const read = (key: string) => readFileSync(join(store, key), "utf8");
    const outcome = BuildOutcome.parse(JSON.parse(read(`${prefix}/outcome.json`)));
    const gates = outcome.gates === undefined ? undefined : GatesResult.parse(JSON.parse(read(outcome.gates)));
    const messages = read(outcome.messages)
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type?: string; total_cost_usd?: number; num_turns?: number });
    const result = messages.findLast((message) => message.type === "result");
    const roleRun = { status: run.status, output, wallMs, outcome, gates, costUsd: result?.total_cost_usd ?? 0, turns: result?.num_turns };
    console.log(
      `${role}: ${outcome.outcome}${outcome.reason === undefined ? "" : ` (${outcome.reason})`}, $${roleRun.costUsd.toFixed(4)}, ${String(roleRun.turns ?? "?")} turns, ${String(wallMs)} ms wall, install ${String(outcome.installMs ?? "?")} ms\n` +
        `gates: ${JSON.stringify(gates?.checks.map((check) => [check.name, check.passed]))}\n` +
        // The store is removed at the end, so a failed check's output is kept here only.
        (gates?.checks ?? []).filter((check) => !check.passed).map((check) => `${check.name} failed:\n${check.output ?? ""}\n`).join("") +
        `roleResult: ${JSON.stringify(outcome.roleResult, null, 2)}\n--- patch\n${read(outcome.patch)}`,
    );
    runs[`${role} ${attempt}`] = roleRun;
    return roleRun;
  };

  const record = (role: string, patchKey: string): string => {
    git(work, "apply", "--index", "--binary", join(store, patchKey));
    git(work, "commit", "--quiet", "-m", `${role}: task ${task.id}`);
    git(work, "push", "--quiet", remote, `HEAD:refs/heads/${changeId}`);
    return git(work, "rev-parse", "HEAD").trim();
  };

  return { start, stop, paths: () => ({ work, remote, store, base }), factoryBuild, record };
}
