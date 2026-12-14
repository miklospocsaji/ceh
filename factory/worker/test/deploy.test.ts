// `factory-deploy --change <id>` (add-test-deploy task 3.4; design.md, "The deployer task"), with
// a fake `cdk`, fake STS and CloudFormation clients, the trimmed vocab assembly and an FsStore.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssumeRoleCommand } from "@aws-sdk/client-sts";
import { DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { DeployOutcome, type DeployInput } from "@ceh/factory-artifacts";
import { assemblyKey, deployInputKey, deployNextKey, deployOutcomeKey } from "@ceh/factory-orchestrator";
import { TargetConfigError } from "@ceh/factory-target";
import { testTarget } from "@ceh/factory-target/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deployRoleArn, deployRoleStacks, DEPLOY_EXIT, runDeploy, STACK_WAIT_MS, type CdkRun, type DeployDeps, type StackStatuses } from "../src/deploy.ts";
import { FsStore } from "../src/store.ts";

const CHANGE_ID = "add-word-lists";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const FIXTURE = join(import.meta.dirname, "fixtures/vocab-assembly");
const TEMPLATES = join(import.meta.dirname, "fixtures/vocab-templates");

let tmp: string;
let home: string;
let store: FsStore;

interface Fake {
  deps: DeployDeps;
  /** In order: "status <stack> <status>", "sleep <ms>", "cdk <args>". */
  events: string[];
  cdkCalls: { args: string[]; cwd: string; env: Record<string, string> }[];
  out: string[];
  err: string[];
}

function fake(options: { statuses?: (string | undefined)[]; cdk?: CdkRun; env?: Record<string, string | undefined> } = {}): Fake {
  const events: string[] = [];
  const cdkCalls: Fake["cdkCalls"] = [];
  const out: string[] = [];
  const err: string[] = [];
  const statuses = [...(options.statuses ?? [undefined])];
  let now = 0;
  const stacks: StackStatuses = {
    status(stackName) {
      const status = statuses.length > 1 ? statuses.shift() : statuses[0];
      events.push(`status ${stackName} ${status ?? "none"}`);
      return Promise.resolve(status);
    },
  };
  const deps: DeployDeps = {
    env: { PATH: process.env["PATH"], HOME: home, FACTORY_TARGET: "vocab", AWS_REGION: "eu-central-1", AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x", ...options.env },
    store,
    home,
    loadTarget: (name) => (name === "vocab" ? Promise.resolve(testTarget()) : Promise.reject(new TargetConfigError(name, "config", "missing"))),
    connectStacks: () => Promise.resolve(stacks),
    runCdk: (args, cwd, env) => {
      events.push(`cdk ${args.join(" ")}`);
      cdkCalls.push({ args, cwd, env });
      return options.cdk === undefined ? Promise.resolve({ ok: true, log: "✅  VocabApp-test\n" }) : options.cdk(args, cwd, env);
    },
    now: () => now,
    sleep: (ms) => {
      events.push(`sleep ${String(ms)}`);
      now += ms;
      return Promise.resolve();
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  return { deps, events, cdkCalls, out, err };
}

async function prepare(withAssembly = true, environment: DeployInput["environment"] = "test"): Promise<void> {
  const branch = environment === "prod" ? "master" : "test";
  const input: DeployInput = { target: "vocab", changeId: CHANGE_ID, deploy: 1, environment, branch, commit: COMMIT, cloneUrl: "https://github.com/miklospocsaji/vocab.git" };
  await store.put(deployInputKey(CHANGE_ID, 1), JSON.stringify(input));
  await store.put(deployNextKey(CHANGE_ID), JSON.stringify({ deploy: 1 }));
  if (withAssembly) await putAssembly(FIXTURE);
}

async function putAssembly(dir: string): Promise<void> {
  const archive = join(tmp, "assembly.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", dir, "--exclude", "README.md", "."]);
  await store.putFile(assemblyKey(CHANGE_ID, 1), archive);
}

async function outcome(): Promise<DeployOutcome> {
  return DeployOutcome.parse(JSON.parse(await store.get(deployOutcomeKey(CHANGE_ID, 1))));
}

async function deploy(f: Fake, argv = ["--change", CHANGE_ID]): Promise<number> {
  return runDeploy(argv, f.deps);
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "vocab-deploy-")));
  home = join(tmp, "home");
  store = new FsStore(join(tmp, "store"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("factory-deploy", () => {
  it("deploys the listed stacks of a checked assembly with the pinned CLI, in an empty folder", async () => {
    await prepare();
    const f = fake();

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.cdkCalls).toHaveLength(1);
    const [call] = f.cdkCalls;
    if (call === undefined) throw new Error("no cdk call");
    const app = call.args[call.args.indexOf("--app") + 1] ?? "";
    expect(call.args).toEqual(["deploy", "--app", app, "VocabApp-test", "--require-approval", "never", "--no-notices"]);
    expect(readdirSync(app)).toContain("manifest.json");
    expect(readdirSync(call.cwd)).toEqual([]);
    // The task role's credentials reach the CLI, which assumes the deploy role from them; no secret does.
    expect(call.env["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"]).toBe("/v2/credentials/x");
    expect(call.env).not.toHaveProperty("FACTORY_TARGET");
    const passed = await outcome();
    expect(passed.passed).toBe(true);
    expect(passed.log).toContain("VocabApp-test");
  });

  it("Scenario: Test stack in a production deploy is refused", async () => {
    // The fixture is vocab's test assembly: it holds VocabApp-test only.
    await prepare(true, "prod");
    const f = fake();

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.cdkCalls).toEqual([]);
    expect(f.events.filter((event) => event.startsWith("status"))).toEqual([]);
    const refused = await outcome();
    expect(refused.passed).toBe(false);
    expect(refused.reason).toBe("assembly-refused");
    expect(refused.detail).toContain("VocabApp-test");
    expect(refused.detail).toContain("VocabApp-prod");
  });

  it("deploys a production assembly against the prod stacks only", async () => {
    // The fixture renamed to VocabApp-prod, as `pnpm infra:synth --env prod` names it (task 1.3).
    const dir = join(tmp, "prod-assembly");
    cpSync(FIXTURE, dir, { recursive: true });
    for (const file of readdirSync(dir).filter((name) => name.startsWith("VocabApp-test."))) {
      const renamed = join(dir, file.replace("VocabApp-test", "VocabApp-prod"));
      writeFileSync(renamed, readFileSync(join(dir, file), "utf8").replaceAll("VocabApp-test", "VocabApp-prod"));
      rmSync(join(dir, file));
    }
    for (const file of ["manifest.json", "tree.json"]) writeFileSync(join(dir, file), readFileSync(join(dir, file), "utf8").replaceAll("VocabApp-test", "VocabApp-prod"));
    cpSync(join(TEMPLATES, "VocabApp-prod.template.json"), join(dir, "VocabApp-prod.template.json"));
    await prepare(false, "prod");
    await putAssembly(dir);
    const f = fake({ cdk: () => Promise.resolve({ ok: true, log: "✅  VocabApp-prod\n" }) });

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.events).toEqual(["status VocabApp-prod none", expect.stringMatching(/^cdk deploy --app \S+ VocabApp-prod --require-approval never --no-notices$/)]);
    expect((await outcome()).passed).toBe(true);
  });

  it("Scenario: Deploy after an abort waits for the stack", async () => {
    await prepare();
    const f = fake({ statuses: ["UPDATE_IN_PROGRESS", "UPDATE_ROLLBACK_IN_PROGRESS", "UPDATE_ROLLBACK_COMPLETE"] });

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    const cdk = f.events.findIndex((event) => event.startsWith("cdk "));
    const settled = f.events.indexOf("status VocabApp-test UPDATE_ROLLBACK_COMPLETE");
    expect(settled).toBeGreaterThan(-1);
    expect(cdk).toBeGreaterThan(settled);
    expect(f.events.filter((event) => event.startsWith("sleep"))).toHaveLength(2);
    expect((await outcome()).passed).toBe(true);
  });

  it("deploys at once a stack that does not exist yet", async () => {
    await prepare();
    const f = fake({ statuses: [undefined] });
    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);
    expect(f.events.filter((event) => event.startsWith("sleep"))).toEqual([]);
  });

  it("fails, naming the stack, when it is still busy after 30 minutes, and runs no cdk", async () => {
    await prepare();
    const f = fake({ statuses: ["UPDATE_IN_PROGRESS"] });

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.cdkCalls).toEqual([]);
    expect(await outcome()).toMatchObject({ passed: false, reason: "deploy-failed", detail: expect.stringContaining("VocabApp-test") as string });
    const slept = f.events.filter((event) => event.startsWith("sleep")).reduce((sum, event) => sum + Number(event.split(" ")[1]), 0);
    expect(slept).toBeGreaterThanOrEqual(STACK_WAIT_MS);
  });

  it("writes a failed outcome when there is no assembly, as after a failed synth", async () => {
    await prepare(false);
    const f = fake();

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.cdkCalls).toEqual([]);
    expect(f.events).toEqual([]);
    expect(await outcome()).toMatchObject({ passed: false, reason: "no-assembly" });
  });

  it("writes a failed outcome with the end of the CLI's output when cdk fails", async () => {
    await prepare();
    const f = fake({ cdk: () => Promise.resolve({ ok: false, log: "VocabApp-test failed: Resource handler returned message: \"Invalid request\"\n" }) });

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    const failed = await outcome();
    expect(failed).toMatchObject({ passed: false, reason: "deploy-failed" });
    expect(failed.log).toContain("Invalid request");
  });

  it("refuses a checked-out assembly that breaks a rule: no stack is read and no cdk runs", async () => {
    const dir = join(tmp, "evil");
    cpSync(FIXTURE, dir, { recursive: true });
    const assets = join(dir, "VocabApp-test.assets.json");
    const manifest = JSON.parse(execFileSync("cat", [assets], { encoding: "utf8" })) as { files: Record<string, { source: unknown }> };
    const [first] = Object.values(manifest.files);
    if (first === undefined) throw new Error("no asset");
    first.source = { executable: ["sh", "-c", "touch /tmp/pwned"] };
    writeFileSync(assets, JSON.stringify(manifest));
    await prepare(false);
    await putAssembly(dir);
    const f = fake();

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.events).toEqual([]);
    expect(await outcome()).toMatchObject({ passed: false, reason: "assembly-refused", detail: expect.stringContaining("made by a command") as string });
  });

  it("Scenario: Refused template deploys nothing", async () => {
    const dir = join(tmp, "intruder");
    cpSync(FIXTURE, dir, { recursive: true });
    const template = JSON.parse(readFileSync(join(TEMPLATES, "VocabApp-test.template.json"), "utf8")) as { Resources: Record<string, unknown> };
    template.Resources["Intruder"] = { Type: "AWS::IAM::User" };
    writeFileSync(join(dir, "VocabApp-test.template.json"), JSON.stringify(template));
    await prepare(false);
    await putAssembly(dir);
    const f = fake();

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    // No stack is read and no cdk runs.
    expect(f.events).toEqual([]);
    const refused = await outcome();
    expect(refused).toMatchObject({ passed: false, reason: "assembly-refused" });
    expect(refused.detail).toContain("resource-type");
    expect(refused.detail).toContain("Intruder");
  });

  it("refuses an archive with a link before it unpacks it", async () => {
    const dir = join(tmp, "linked");
    cpSync(FIXTURE, dir, { recursive: true });
    execFileSync("ln", ["-s", "/proc/self/environ", join(dir, "asset.environ")]);
    await prepare(false);
    await putAssembly(dir);
    const f = fake();

    expect(await deploy(f)).toBe(DEPLOY_EXIT.ok);

    expect(f.events).toEqual([]);
    expect(await outcome()).toMatchObject({ passed: false, reason: "assembly-refused", detail: expect.stringContaining("asset.environ") as string });
  });

  it.each(["FACTORY_GITHUB_APP_PRIVATE_KEY", "FACTORY_DATABASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"])("refuses to start with %s, before reading anything", async (name) => {
    await prepare();
    const f = fake({ env: { [name]: "secret-value-123" } });

    expect(await deploy(f)).toBe(DEPLOY_EXIT.invalid);

    expect(f.err.join("")).toContain(name);
    expect(f.err.join("")).not.toContain("secret-value-123");
    expect(await store.exists(deployOutcomeKey(CHANGE_ID, 1))).toBe(false);
  });

  it("refuses an input for another target than the image's", async () => {
    await prepare();
    const f = fake({ env: { FACTORY_TARGET: "other" } });
    expect(await deploy(f)).toBe(DEPLOY_EXIT.invalid);
    expect(f.events).toEqual([]);
  });
});

describe("deployRoleStacks", () => {
  type Sent = AssumeRoleCommand | DescribeStacksCommand;

  it("reads a stack's status through the target's deploy role, assumed with no external id", async () => {
    const sent: Sent[] = [];
    const credentials: unknown[] = [];
    const stacks = await deployRoleStacks({
      account: "100159507559",
      region: "eu-central-1",
      sts: {
        send: (command) => {
          sent.push(command);
          return Promise.resolve({ Credentials: { AccessKeyId: "ASIA1", SecretAccessKey: "s", SessionToken: "t", Expiration: new Date(0) } });
        },
      },
      cloudFormation: (creds) => {
        credentials.push(creds);
        return {
          send: (command) => {
            sent.push(command);
            return Promise.resolve({ Stacks: [{ StackName: "VocabApp-test", StackStatus: "UPDATE_COMPLETE" }] });
          },
        };
      },
    });

    expect(await stacks.status("VocabApp-test")).toBe("UPDATE_COMPLETE");

    const [assume, describe] = sent;
    expect(assume).toBeInstanceOf(AssumeRoleCommand);
    expect((assume as AssumeRoleCommand).input).toEqual({ RoleArn: deployRoleArn("100159507559", "eu-central-1"), RoleSessionName: "factory-deploy" });
    expect((assume as AssumeRoleCommand).input).not.toHaveProperty("ExternalId");
    expect((describe as DescribeStacksCommand).input).toEqual({ StackName: "VocabApp-test" });
    expect(credentials).toEqual([{ accessKeyId: "ASIA1", secretAccessKey: "s", sessionToken: "t" }]);
  });

  it("names the CDK deploy role of the account and region", () => {
    expect(deployRoleArn("100159507559", "eu-central-1")).toBe("arn:aws:iam::100159507559:role/cdk-hnb659fds-deploy-role-100159507559-eu-central-1");
  });

  it("is undefined for a stack that does not exist", async () => {
    const stacks = await deployRoleStacks({
      account: "100159507559",
      region: "eu-central-1",
      sts: { send: () => Promise.resolve({ Credentials: { AccessKeyId: "a", SecretAccessKey: "s", SessionToken: "t" } }) },
      cloudFormation: () => ({
        send: () => Promise.reject(Object.assign(new Error("Stack with id VocabApp-test does not exist"), { name: "ValidationError" })),
      }),
    });
    expect(await stacks.status("VocabApp-test")).toBeUndefined();
  });

  it("rethrows any other error", async () => {
    const stacks = await deployRoleStacks({
      account: "100159507559",
      region: "eu-central-1",
      sts: { send: () => Promise.resolve({ Credentials: { AccessKeyId: "a", SecretAccessKey: "s", SessionToken: "t" } }) },
      cloudFormation: () => ({ send: () => Promise.reject(Object.assign(new Error("Access denied"), { name: "AccessDenied" })) }),
    });
    await expect(stacks.status("VocabApp-test")).rejects.toThrow("Access denied");
  });
});
