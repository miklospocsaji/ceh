// `factory-synth --change <id>` (add-test-deploy task 3.2; design.md, "The synth task"), on a
// local bare repository with a fake synth command and an FsStore.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployOutcome, type DeployInput } from "@ceh/factory-artifacts";
import { assemblyKey, deployInputKey, deployNextKey, synthOutcomeKey } from "@ceh/factory-orchestrator";
import { TargetConfigError, type Target } from "@ceh/factory-target";
import { testTarget } from "@ceh/factory-target/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FACTORY_CREDENTIALS } from "../src/build.ts";
import { FsStore } from "../src/store.ts";
import { runSynth, SYNTH_EXIT, type SynthDeps } from "../src/synth.ts";

const CHANGE_ID = "add-word-lists";

// The fake synth writes the commit's VERSION and the environment it saw into the assembly.
const SYNTH_SCRIPT = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const out = process.argv[2];
mkdirSync(out, { recursive: true });
writeFileSync(out + "/manifest.json", JSON.stringify({ version: readFileSync("VERSION", "utf8").trim() }));
writeFileSync(out + "/env.json", JSON.stringify(Object.keys(process.env)));
writeFileSync(out + "/environment.txt", process.argv[3] ?? "none");
if (readFileSync("VERSION", "utf8").includes("broken")) { console.error("synth: the stack does not compile"); process.exit(1); }
console.log("synthesised");
`;

let tmp: string;
let work: string;
let remote: string;
let home: string;
let store: FsStore;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(version: string): string {
  writeFileSync(join(work, "VERSION"), `${version}\n`);
  git(work, "add", "--all");
  git(work, "commit", "--quiet", "--message", version);
  return git(work, "rev-parse", "HEAD");
}

function target(): Target {
  return testTarget({
    commands: { ...testTarget().commands, install: "node install.mjs" },
    environments: {
      ...testTarget().environments,
      test: { ...testTarget().environments.test, synth: "node synth.mjs {out} test" },
      prod: { ...testTarget().environments.prod, synth: "node synth.mjs {out} prod" },
    },
  });
}

interface Run {
  code: number;
  out: string;
  err: string;
}

async function synth(env: Record<string, string | undefined> = {}, argv = ["--change", CHANGE_ID]): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const deps: SynthDeps = {
    env: { PATH: process.env["PATH"], HOME: home, FACTORY_TARGET: "vocab", AWS_ACCESS_KEY_ID: "AKIAFAKE", AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x", ...env },
    store,
    home,
    loadTarget: (name) => (name === "vocab" ? Promise.resolve(target()) : Promise.reject(new TargetConfigError(name, "config", "missing"))),
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  const code = await runSynth(argv, deps);
  return { code, out: out.join(""), err: err.join("") };
}

async function prepare(deploy: number, commitSha: string, environment: DeployInput["environment"] = "test"): Promise<void> {
  const branch = environment === "prod" ? "master" : "test";
  const input: DeployInput = { target: "vocab", changeId: CHANGE_ID, deploy, environment, branch, commit: commitSha, cloneUrl: remote };
  await store.put(deployInputKey(CHANGE_ID, deploy), JSON.stringify(input));
  await store.put(deployNextKey(CHANGE_ID), JSON.stringify({ deploy }));
}

async function outcome(deploy: number): Promise<DeployOutcome> {
  return DeployOutcome.parse(JSON.parse(await store.get(synthOutcomeKey(CHANGE_ID, deploy))));
}

/** The files of the uploaded archive, unpacked. */
async function unpacked(deploy: number): Promise<string> {
  const archive = join(tmp, "archive.tar.gz");
  await store.getFile(assemblyKey(CHANGE_ID, deploy), archive);
  const dir = join(tmp, "unpacked");
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "-C", dir]);
  return dir;
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "vocab-synth-")));
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  home = join(tmp, "home");
  mkdirSync(work);
  mkdirSync(home);
  git(work, "init", "--quiet", "--initial-branch", "test");
  git(work, "config", "user.email", "factory@example.invalid");
  git(work, "config", "user.name", "factory");
  git(work, "config", "commit.gpgsign", "false");
  writeFileSync(join(work, "synth.mjs"), SYNTH_SCRIPT);
  writeFileSync(join(work, "install.mjs"), 'console.log("installed");\n');
  execFileSync("git", ["init", "--quiet", "--bare", remote]);
  git(work, "remote", "add", "origin", remote);
  store = new FsStore(join(tmp, "store"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("factory-synth", () => {
  it.each([...FACTORY_CREDENTIALS, "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"])("Scenario: Synth refuses a credential in its environment (%s)", async (name) => {
    const secret = "sk-secret-value-0123456789";
    await prepare(1, commit("A"));
    git(work, "push", "--quiet", "origin", "HEAD:test");

    const run = await synth({ [name]: secret });

    expect(run.code).toBe(SYNTH_EXIT.invalid);
    expect(run.err).toContain(name);
    expect(run.err + run.out).not.toContain(secret);
    // Before it clones anything, and with no outcome.
    expect(existsSync(join(home, "work"))).toBe(false);
    expect(await store.exists(synthOutcomeKey(CHANGE_ID, 1))).toBe(false);
  });

  it("synthesises a production deploy with the prod synth command, from the default branch", async () => {
    const a = commit("A");
    git(work, "push", "--quiet", "origin", "HEAD:master");
    await prepare(1, a, "prod");

    const run = await synth();

    expect(run.code).toBe(SYNTH_EXIT.ok);
    expect((await outcome(1)).passed).toBe(true);
    const dir = await unpacked(1);
    expect(readFileSync(join(dir, "environment.txt"), "utf8")).toBe("prod");
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toEqual({ version: "A" });
  });

  it("synthesises a test deploy with the test synth command", async () => {
    const a = commit("A");
    git(work, "push", "--quiet", "origin", "HEAD:test");
    await prepare(1, a);

    expect((await synth()).code).toBe(SYNTH_EXIT.ok);
    expect(readFileSync(join(await unpacked(1), "environment.txt"), "utf8")).toBe("test");
  });

  it("Scenario: Assembly comes from the pushed commit", async () => {
    const a = commit("A");
    git(work, "push", "--quiet", "origin", "HEAD:test");
    await prepare(1, a);
    // `test` moves on after the deploy was prepared for A.
    commit("B");
    git(work, "push", "--quiet", "origin", "HEAD:test");

    const run = await synth();

    expect(run.code).toBe(SYNTH_EXIT.ok);
    const passed = await outcome(1);
    expect(passed.passed).toBe(true);
    expect(passed.reason).toBeUndefined();
    expect(passed.log).toContain("synthesised");
    const dir = await unpacked(1);
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toEqual({ version: "A" });
  });

  it("synthesises a commit `test` no longer holds after a forced push", async () => {
    const a = commit("A");
    git(work, "push", "--quiet", "origin", "HEAD:test");
    await prepare(1, a);
    git(work, "commit", "--quiet", "--amend", "--allow-empty", "--message", "replaced");
    git(work, "push", "--quiet", "--force", "origin", "HEAD:test");
    git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");

    expect((await synth()).code).toBe(SYNTH_EXIT.ok);
    expect(JSON.parse(readFileSync(join(await unpacked(1), "manifest.json"), "utf8"))).toEqual({ version: "A" });
  });

  it("runs the install and the synth with no AWS variable and no credential in their environment", async () => {
    await prepare(1, commit("A"));
    git(work, "push", "--quiet", "origin", "HEAD:test");

    expect((await synth()).code).toBe(SYNTH_EXIT.ok);

    const seen = JSON.parse(readFileSync(join(await unpacked(1), "env.json"), "utf8")) as string[];
    expect(seen.filter((name) => name.startsWith("AWS_"))).toEqual([]);
    expect(seen).not.toContain("FACTORY_TARGET");
    expect((await outcome(1)).log).toContain("installed");
  });

  it("puts the assembly folder outside the clone", async () => {
    await prepare(1, commit("A"));
    git(work, "push", "--quiet", "origin", "HEAD:test");

    expect((await synth()).code).toBe(SYNTH_EXIT.ok);

    // The fake wrote its output where {out} pointed; nothing of it is in the clone.
    expect(existsSync(join(home, "work", "manifest.json"))).toBe(false);
  });

  it("writes a failed outcome with the end of the log, and no assembly, when the synth fails", async () => {
    await prepare(1, commit("broken"));
    git(work, "push", "--quiet", "origin", "HEAD:test");

    const run = await synth();

    expect(run.code).toBe(SYNTH_EXIT.ok);
    const failed = await outcome(1);
    expect(failed).toMatchObject({ passed: false, reason: "synth-failed" });
    expect(failed.log).toContain("the stack does not compile");
    expect(await store.exists(assemblyKey(CHANGE_ID, 1))).toBe(false);
  });

  it("keeps only the last 16 KB of the log", async () => {
    writeFileSync(join(work, "install.mjs"), 'console.log("x".repeat(40000)); console.log("end of install");\n');
    await prepare(1, commit("A"));
    git(work, "push", "--quiet", "origin", "HEAD:test");

    expect((await synth()).code).toBe(SYNTH_EXIT.ok);

    const { log } = await outcome(1);
    expect(log.length).toBeLessThanOrEqual(16 * 1024);
    expect(log).toContain("synthesised");
  });

  it("reads the deploy that next.json names", async () => {
    await prepare(1, commit("A"));
    git(work, "push", "--quiet", "origin", "HEAD:test");
    await prepare(2, commit("B"));
    git(work, "push", "--quiet", "origin", "HEAD:test");

    expect((await synth()).code).toBe(SYNTH_EXIT.ok);

    expect(await store.exists(synthOutcomeKey(CHANGE_ID, 1))).toBe(false);
    expect(JSON.parse(readFileSync(join(await unpacked(2), "manifest.json"), "utf8"))).toEqual({ version: "B" });
  });

  it("refuses an input for another target than the image's", async () => {
    await prepare(1, commit("A"));
    const run = await synth({ FACTORY_TARGET: "other" });
    expect(run.code).toBe(SYNTH_EXIT.invalid);
    expect(run.err).toContain("other");
  });

  it.each([[[]], [["--change", "Not A Change"]], [["--change", CHANGE_ID, "extra"]]])("refuses the arguments %j", async (argv) => {
    expect((await synth({}, argv)).code).toBe(SYNTH_EXIT.invalid);
  });

  it("refuses to run with no next.json", async () => {
    const run = await synth();
    expect(run.code).toBe(SYNTH_EXIT.invalid);
    expect(run.err).toContain(deployNextKey(CHANGE_ID));
  });
});

