/**
 * The local build runner (add-build-loop design, "Local runs"): `docker run --rm` of the target's
 * locally built build image, with the store directory mounted at `/store`. The build reads its role,
 * input and, for a gates-only run, patch from the task's `next.json`, passed as arguments.
 * A design's check (add-interim-contracts) is started by its issue, as in the cloud, and gets no
 * model credential, since it has no session.
 * `docker` gets only the variables it needs to run, and the model credential, which it passes on
 * by name: the token never appears on the command line, and nothing else of the factory's
 * (the ledger URL, GitHub tokens) reaches the container.
 *
 * The image runs as its own user (uid 10001), not the owner's, so the attempt's folder (and only
 * it) is made writable for it before the run. The build writes only files there, never folders,
 * so the owner can still read and remove everything it wrote.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { nextBuildKey, nextDesignCheckKey, parseNextBuild, parseNextDesignCheck, type RunBuild } from "@ceh/factory-orchestrator";
import { checkKey, FsStore } from "@ceh/factory-worker/store";

/** Runs a command and resolves when it exits 0; rejects otherwise. */
export type Exec = (file: string, args: readonly string[], options: { env: Record<string, string | undefined> }) => Promise<void>;

export interface DockerBuildOptions {
  /** The host directory of the FsStore, mounted at `/store`. */
  storeDir: string;
  /** The target's locally built build image (`localBuildImage`). */
  image: string;
  /** The environment `docker` runs with; the model credential is passed from it by name. */
  env: Record<string, string | undefined>;
  /** Defaults to running the command with execFile. */
  exec?: Exec;
}

const MODEL_CREDENTIAL = "CLAUDE_CODE_OAUTH_TOKEN";
/** What `docker` itself needs from the environment. */
const DOCKER_ENV = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"] as const;

const run = promisify(execFile);

const defaultExec: Exec = async (file, args, options) => {
  // The build's own log goes to the terminal; it never holds the token (the build redacts it).
  const child = run(file, [...args], { env: options.env, maxBuffer: 64 * 1024 * 1024 });
  child.child.stdout?.pipe(process.stderr);
  child.child.stderr?.pipe(process.stderr);
  await child;
};

export function dockerBuildRunner(options: DockerBuildOptions): RunBuild {
  const { storeDir, image, env, exec = defaultExec } = options;
  const store = new FsStore(storeDir);
  /** Runs the image on the attempt that `inputKey` belongs to; `credential` goes in by name. */
  const runImage = async (inputKey: string, argv: readonly string[], credential: Record<string, string>): Promise<void> => {
    checkKey(inputKey);
    const attemptDir = join(storeDir, posix.dirname(inputKey));
    await mkdir(attemptDir, { recursive: true });
    await chmod(attemptDir, 0o777);

    const dockerEnv: Record<string, string | undefined> = { ...credential };
    for (const name of DOCKER_ENV) if (env[name] !== undefined) dockerEnv[name] = env[name];
    const passed = Object.keys(credential).flatMap((name) => ["--env", name]);
    await exec("docker", ["run", "--rm", "--volume", `${storeDir}:/store`, "--env", "FACTORY_STORE_DIR=/store", ...passed, image, ...argv], { env: dockerEnv });
  };

  return async (request) => {
    if ("design" in request) {
      const issue = String(request.issueNumber);
      const key = nextDesignCheckKey(request.issueNumber);
      if (!(await store.exists(key))) throw new Error(`issue #${issue} has no next design check (${key})`);
      return runImage(parseNextDesignCheck(await store.get(key)).input, ["build", "--issue", issue, "--design"], {});
    }
    const { changeId, taskId } = request;
    const key = nextBuildKey(changeId, taskId);
    if (!(await store.exists(key))) throw new Error(`task ${taskId} of ${changeId} has no next build (${key})`);
    const next = parseNextBuild(await store.get(key));
    const token = env[MODEL_CREDENTIAL];
    if (token === undefined || token === "") throw new Error(`${MODEL_CREDENTIAL} is not set; add it to .env.local (ADR 0006)`);

    if (next.patch !== undefined) checkKey(next.patch);
    const argv = [next.role, "--input", next.input, ...(next.mode === "gates-only" && next.patch !== undefined ? ["--patch", next.patch] : [])];
    await runImage(next.input, argv, { [MODEL_CREDENTIAL]: token });
  };
}
