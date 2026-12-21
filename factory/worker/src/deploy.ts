/**
 * `factory-deploy --change <id>`: deploys a deploy's checked cloud assembly, to `test` or `prod`, with the
 * factory's pinned CDK CLI (add-test-deploy design, "The deployer task"; ADR 0018). It runs in the
 * `deployer` stage of the worker image, with no clone, no GitHub token, no ledger and no model
 * key. Every dependency is passed in; `deploy-main.ts` wires in the real ones.
 *
 * 1. Refuse to start (exit 2) with any credential the synth task refuses. Read `next.json` and
 *    the current deploy's `input.json`, and load the target from the image: the account, region
 *    and the stacks of the input's environment come from there, never from the assembly, and so do
 *    the resource types and SSM parameters its templates may hold.
 * 2. Download the assembly; with none (the synth failed), write a failed outcome.
 * 3. Unpack it into an empty folder after listing it, then check it (`assembly.ts`) and its
 *    templates (`template.ts`). A refused assembly writes a failed outcome naming the rule, and
 *    nothing else happens.
 * 4. Wait, up to 30 minutes, until no listed stack has an operation in progress: an aborted
 *    deploy goes on in CloudFormation, and `cdk deploy` does not wait for it. The statuses are read
 *    through the target's CDK deploy role, assumed with no external id.
 * 5. Run `cdk deploy --app <dir> <stacks> --require-approval never --no-notices` in an empty
 *    folder, so no `cdk.json` is read. The CLI assumes the deploy and file-publishing roles itself,
 *    from the task role's credentials, which are all it is given.
 *
 * Exit 0 when the outcome is written, passed or failed; 1 on a crash, with no outcome; 2 on bad
 * input.
 */
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { AssumeRoleCommand } from "@aws-sdk/client-sts";
import { DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import type { DeployInput, DeployOutcome } from "@ceh/factory-artifacts";
import { assemblyKey, deployOutcomeKey } from "@ceh/factory-orchestrator";
import type { Target } from "@ceh/factory-target";
import { AssemblyRefused, checkAssembly, unpackAssembly } from "./assembly.ts";
import type { FileStore } from "./store.ts";
import { InvalidDeployInput, logTail, parseChangeArg, readDeployInput, requireTarget, synthCredentialRefusal } from "./synth.ts";

const run = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

export const DEPLOY_EXIT = { ok: 0, error: 1, invalid: 2 } as const;
export const DEPLOY_USAGE = "Usage: factory-deploy --change <change id>\n";

/** How long a deploy waits for a stack that has an operation in progress. */
export const STACK_WAIT_MS = 30 * 60 * 1000;
/** How often it reads the stacks' statuses while it waits. */
export const STACK_POLL_MS = 15 * 1000;
/** The CDK's default bootstrap qualifier, which the target's account was bootstrapped with. */
const QUALIFIER = "hnb659fds";

/** A stack's status; undefined for a stack that does not exist. */
export interface StackStatuses {
  status(stackName: string): Promise<string | undefined>;
}

/** Runs the CDK CLI; never throws for a failed deploy. */
export type CdkRun = (args: string[], cwd: string, env: Record<string, string>) => Promise<{ ok: boolean; log: string }>;

export interface DeployDeps {
  env: Record<string, string | undefined>;
  store: FileStore;
  /** The run's home: the assembly goes to `<home>/assembly`, the CLI runs in `<home>/cwd`. */
  home: string;
  loadTarget: (name: string) => Promise<Target>;
  /** The stacks' statuses through the target's deploy role. */
  connectStacks: (environment: { account: string; region: string }) => Promise<StackStatuses>;
  runCdk: CdkRun;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** The CDK deploy role of the target's account and region. */
export function deployRoleArn(account: string, region: string): string {
  return `arn:aws:iam::${account}:role/cdk-${QUALIFIER}-deploy-role-${account}-${region}`;
}

/** The CDK file-publishing role of the target's account and region. */
export function filePublishingRoleArn(account: string, region: string): string {
  return `arn:aws:iam::${account}:role/cdk-${QUALIFIER}-file-publishing-role-${account}-${region}`;
}

export interface Sender<C> {
  send(command: C): Promise<unknown>;
}

/**
 * Stack statuses read with DescribeStacks through the deploy role, which the role's trust policy
 * lets the factory's account assume only without an external id.
 */
export async function deployRoleStacks(options: {
  account: string;
  region: string;
  sts: Sender<AssumeRoleCommand>;
  cloudFormation: (credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }) => Sender<DescribeStacksCommand>;
}): Promise<StackStatuses> {
  const assumed = (await options.sts.send(new AssumeRoleCommand({ RoleArn: deployRoleArn(options.account, options.region), RoleSessionName: "factory-deploy" }))) as {
    Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string };
  };
  const { AccessKeyId, SecretAccessKey, SessionToken } = assumed.Credentials ?? {};
  if (AccessKeyId === undefined || SecretAccessKey === undefined || SessionToken === undefined) throw new Error("AssumeRole returned no credentials");
  const client = options.cloudFormation({ accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: SessionToken });
  return {
    async status(stackName) {
      try {
        const output = (await client.send(new DescribeStacksCommand({ StackName: stackName }))) as { Stacks?: { StackStatus?: string }[] };
        return output.Stacks?.[0]?.StackStatus;
      } catch (error) {
        if (error instanceof Error && error.name === "ValidationError" && error.message.includes("does not exist")) return undefined;
        throw error;
      }
    },
  };
}

/** A status with an operation in progress; REVIEW_IN_PROGRESS is a change set never run, which `cdk deploy` handles. */
function busy(status: string | undefined): boolean {
  return status !== undefined && status.endsWith("_IN_PROGRESS") && status !== "REVIEW_IN_PROGRESS";
}

/** What the CLI sees: the task role's AWS settings and nothing else. */
function cdkEnv(env: Record<string, string | undefined>, region: string): Record<string, string> {
  const aws = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[0].startsWith("AWS_") && entry[1] !== undefined));
  return {
    PATH: env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: env["HOME"] ?? "/tmp",
    TMPDIR: env["TMPDIR"] ?? "/tmp",
    CI: "true",
    ...aws,
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
  };
}

/** The real CLI: `cdk` on the image's PATH. */
export const runCdk: CdkRun = async (args, cwd, env) => {
  try {
    const { stdout, stderr } = await run("cdk", args, { cwd, env, maxBuffer: MAX_BUFFER });
    return { ok: true, log: stdout + stderr };
  } catch (error) {
    const { stdout, stderr, message } = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, log: `${stdout ?? ""}${stderr ?? ""}${stdout === undefined && stderr === undefined ? (message ?? "") : ""}` };
  }
};

export async function runDeploy(argv: string[], deps: DeployDeps): Promise<number> {
  const refusal = synthCredentialRefusal(deps.env);
  if (refusal !== undefined) {
    deps.err(`factory-deploy: ${refusal.replace("the synth task", "the deployer")}\n`);
    return DEPLOY_EXIT.invalid;
  }
  try {
    const changeId = parseChangeArg(argv);
    const { input } = await readDeployInput(deps.store, changeId);
    const target = await requireTarget(deps.env, deps.loadTarget, input.target);
    return await deploy(deps, target, input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof InvalidDeployInput) {
      deps.err(`factory-deploy: ${message}\n${message.startsWith("usage") ? `\n${DEPLOY_USAGE}` : ""}`);
      return DEPLOY_EXIT.invalid;
    }
    deps.err(`factory-deploy: ${message}\n`);
    return DEPLOY_EXIT.error;
  }
}

async function deploy(deps: DeployDeps, target: Target, input: DeployInput): Promise<number> {
  const { store } = deps;
  const { account, region, resourceTypes } = target.environments;
  // Only the input's environment's stacks; no stack is listed for both (add-acceptance-release, decision 14).
  const environment = target.environments[input.environment];
  const write = async (outcome: DeployOutcome): Promise<number> => {
    await store.put(deployOutcomeKey(input.changeId, input.deploy), `${JSON.stringify(outcome, null, 2)}\n`);
    deps.out(`factory-deploy: deploy ${String(input.deploy)} of ${input.changeId} at ${input.commit}: ${outcome.passed ? "passed" : `failed (${outcome.reason ?? ""}${outcome.detail === undefined ? "" : `: ${outcome.detail}`})`}\n`);
    return DEPLOY_EXIT.ok;
  };

  const key = assemblyKey(input.changeId, input.deploy);
  if (!(await store.exists(key))) return write({ passed: false, reason: "no-assembly", detail: "the synth task left no assembly", log: "" });
  const archive = join(deps.home, "assembly.tar.gz");
  await store.getFile(key, archive);

  const dir = join(deps.home, "assembly");
  try {
    await unpackAssembly(archive, dir);
  } catch (error) {
    if (error instanceof AssemblyRefused) return write({ passed: false, reason: "assembly-refused", detail: `${error.rule}: ${error.detail}`, log: "" });
    throw error;
  }
  const check = await checkAssembly(dir, { account, region, resourceTypes, stacks: environment.stacks, parameters: environment.parameters });
  if (!check.ok) return write({ passed: false, reason: "assembly-refused", detail: `${check.rule}: ${check.detail}`, log: "" });

  const stacks = await deps.connectStacks({ account, region });
  const started = deps.now();
  for (const stack of check.stacks) {
    let status = await stacks.status(stack);
    while (busy(status)) {
      if (deps.now() - started >= STACK_WAIT_MS) {
        return write({ passed: false, reason: "deploy-failed", detail: `stack ${stack} is still ${status ?? ""} after 30 minutes`, log: "" });
      }
      deps.out(`factory-deploy: stack ${stack} is ${status ?? ""}; waiting\n`);
      await deps.sleep(STACK_POLL_MS);
      status = await stacks.status(stack);
    }
  }

  const cwd = join(deps.home, "cwd");
  await mkdir(cwd, { recursive: true });
  const result = await deps.runCdk(["deploy", "--app", dir, ...check.stacks, "--require-approval", "never", "--no-notices"], cwd, cdkEnv(deps.env, region));
  return write(result.ok ? { passed: true, log: logTail(result.log) } : { passed: false, reason: "deploy-failed", detail: "cdk deploy failed", log: logTail(result.log) });
}
