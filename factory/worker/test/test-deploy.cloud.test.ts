/**
 * The test deploy's tasks on Fargate (add-test-deploy task 8.2), against the deployed stack and
 * `vocab`'s `test` environment. It deploys `vocab`'s `master` to `test`: run it only once the owner
 * has confirmed that, with no execution holding `test`.
 *
 * - Writes a deploy's `next.json` and `input.json` under a fresh probe change id, as PrepareTest
 *   would, but for `master`'s head itself and without pushing `test`: the synth task fetches a
 *   commit `test` does not hold by its id.
 * - Runs the stack's synth task, then its deployer task, as SynthTest and DeployTest do, and checks
 *   both outcomes and that neither log holds a credential.
 * - Polls the smoke URL, as CheckTest does, until it answers 200 with that commit.
 * - Asks IAM whether the deployer's task role may assume the target's CloudFormation execution
 *   role (it may not) and its two CDK roles (it may). The execution role trusts only CloudFormation
 *   besides (task 1.2), so this checks the factory's side.
 *
 * Needs the owner's AWS credentials (`AWS_PROFILE=ceh`) and the deployed stack; runs only through
 * `pnpm test:cloud`. No model session; a few Fargate minutes and a CloudFormation update of
 * `VocabApp-test`.
 */
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { CloudWatchLogsClient, GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeTaskDefinitionCommand, DescribeTasksCommand, ECSClient, RunTaskCommand, waitUntilTasksStopped } from "@aws-sdk/client-ecs";
import { IAMClient, SimulatePrincipalPolicyCommand } from "@aws-sdk/client-iam";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeployOutcome, type DeployInput } from "@ceh/factory-artifacts";
import { deployInputKey, deployNextKey, deployOutcomeKey, synthOutcomeKey } from "@ceh/factory-orchestrator";
import { cloneUrl, loadTarget, type Target } from "@ceh/factory-target";
import { beforeAll, describe, expect, it } from "vitest";
import { deployRoleArn, filePublishingRoleArn } from "../src/deploy.ts";

const REGION = "eu-central-1";
const STACK = "Factory";
const TARGET = "vocab";
/** A change id no work item has, fresh per run, so its deploy files stand apart. */
const CHANGE_ID = `probe-test-deploy-${randomBytes(4).toString("hex")}`;
const DEPLOY = 1;
/** As CheckTest: every 5 s for 2 minutes, 10 s per request. */
const SMOKE_INTERVAL_MS = 5_000;
const SMOKE_TIMEOUT_MS = 120_000;

const OUTPUT_KEYS = [
  "ClusterArn",
  "SynthTaskDefinitionArn",
  "DeployerTaskDefinitionArn",
  "BuildSecurityGroupId",
  "WorkerSubnetIds",
  "WorkerLogGroupName",
  "ArtifactBucketName",
] as const;
type StackOutputs = Record<(typeof OUTPUT_KEYS)[number], string>;

const ecs = new ECSClient({ region: REGION });
const logs = new CloudWatchLogsClient({ region: REGION });
const s3 = new S3Client({ region: REGION });
const iam = new IAMClient({ region: REGION });
const run = promisify(execFile);

let outputs: StackOutputs;
let target: Target;
let commit: string;

async function stackOutputs(): Promise<StackOutputs> {
  const { Stacks } = await new CloudFormationClient({ region: REGION }).send(new DescribeStacksCommand({ StackName: STACK }));
  const found = Object.fromEntries((Stacks?.[0]?.Outputs ?? []).map((output) => [output.OutputKey, output.OutputValue])) as Partial<StackOutputs>;
  for (const key of OUTPUT_KEYS) expect(found[key], `stack ${STACK} has no output ${key}; is it deployed?`).toBeTruthy();
  return found as StackOutputs;
}

async function put(key: string, value: unknown): Promise<void> {
  await s3.send(new PutObjectCommand({ Bucket: outputs.ArtifactBucketName, Key: key, Body: JSON.stringify(value), ContentType: "application/json" }));
}

async function outcome(key: string): Promise<DeployOutcome> {
  const { Body } = await s3.send(new GetObjectCommand({ Bucket: outputs.ArtifactBucketName, Key: key }));
  return DeployOutcome.parse(JSON.parse((await Body?.transformToString()) ?? ""));
}

async function logText(stream: string): Promise<string> {
  const lines: string[] = [];
  let token: string | undefined;
  for (;;) {
    const page = await logs.send(
      new GetLogEventsCommand({ logGroupName: outputs.WorkerLogGroupName, logStreamName: stream, startFromHead: true, ...(token === undefined ? {} : { nextToken: token }) }),
    );
    lines.push(...(page.events ?? []).map((event) => event.message ?? ""));
    if (page.nextForwardToken === undefined || page.nextForwardToken === token) break;
    token = page.nextForwardToken;
  }
  return lines.join("\n");
}

/** Runs a task definition's one container with `--change`, as the state machine does, and waits for it. */
async function runToEnd(taskDefinition: string, container: string, maxWaitSeconds: number): Promise<{ exitCode: number | undefined; reason: string; output: string }> {
  const { tasks, failures } = await ecs.send(
    new RunTaskCommand({
      cluster: outputs.ClusterArn,
      taskDefinition,
      launchType: "FARGATE",
      count: 1,
      networkConfiguration: {
        awsvpcConfiguration: { subnets: outputs.WorkerSubnetIds.split(","), securityGroups: [outputs.BuildSecurityGroupId], assignPublicIp: "ENABLED" },
      },
      overrides: { containerOverrides: [{ name: container, command: ["--change", CHANGE_ID] }] },
    }),
  );
  expect(failures ?? []).toEqual([]);
  const taskArn = tasks?.[0]?.taskArn;
  if (taskArn === undefined) throw new Error("no task started");
  await waitUntilTasksStopped({ client: ecs, maxWaitTime: maxWaitSeconds, minDelay: 15, maxDelay: 30 }, { cluster: outputs.ClusterArn, tasks: [taskArn] });
  const stopped = (await ecs.send(new DescribeTasksCommand({ cluster: outputs.ClusterArn, tasks: [taskArn] }))).tasks?.[0];
  const exitCode = stopped?.containers?.find((entry) => entry.name === container)?.exitCode;
  // awslogs streams are <prefix>/<container>/<task id>; both tasks log with their container's name as prefix.
  const output = await logText(`${container}/${container}/${taskArn.split("/").at(-1) ?? ""}`).catch(() => "");
  return { exitCode, reason: stopped?.stoppedReason ?? "unknown", output };
}

/** No credential's value in a task's log or outcome. */
function expectNoCredential(text: string): void {
  expect(text).not.toMatch(/sk-ant-[A-Za-z0-9_-]{8,}/);
  expect(text).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  expect(text).not.toMatch(/\bgh[sopu]_[A-Za-z0-9]{20,}/);
  expect(text).not.toMatch(/\bASIA[A-Z0-9]{16}\b|aws_secret_access_key|SecretAccessKey/i);
}

async function taskRoleOf(taskDefinition: string): Promise<string> {
  const { taskDefinition: definition } = await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition }));
  const role = definition?.taskRoleArn;
  if (role === undefined) throw new Error(`${taskDefinition} has no task role`);
  return role;
}

async function mayAssume(roleArn: string, resource: string): Promise<string | undefined> {
  const { EvaluationResults } = await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: roleArn, ActionNames: ["sts:AssumeRole"], ResourceArns: [resource] }));
  return EvaluationResults?.[0]?.EvalDecision;
}

beforeAll(async () => {
  outputs = await stackOutputs();
  target = await loadTarget(TARGET);
  const { stdout } = await run("git", ["ls-remote", cloneUrl(target), "refs/heads/master"]);
  commit = stdout.split(/\s/)[0] ?? "";
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  const input: DeployInput = { target: TARGET, changeId: CHANGE_ID, deploy: DEPLOY, environment: "test", branch: target.environments.test.branch, commit, cloneUrl: cloneUrl(target) };
  await put(deployInputKey(CHANGE_ID, DEPLOY), input);
  await put(deployNextKey(CHANGE_ID), { deploy: DEPLOY });
  process.stdout.write(`test deploy probe ${CHANGE_ID}: master at ${commit}\n`);
});

describe("the test deploy on Fargate", () => {
  it("synthesises master's head in the synth task, with no credential", async () => {
    const synth = await runToEnd(outputs.SynthTaskDefinitionArn, "synth", 1_800);
    expect(synth.exitCode, `${synth.reason}\n${synth.output}`).toBe(0);
    const result = await outcome(synthOutcomeKey(CHANGE_ID, DEPLOY));
    expect(result.passed, `${result.detail ?? ""}\n${result.log}`).toBe(true);
    expectNoCredential(synth.output);
    expectNoCredential(result.log);
  });

  it("deploys it to the target's test stacks in the deployer task, with no credential", async () => {
    const deploy = await runToEnd(outputs.DeployerTaskDefinitionArn, "deployer", 5_400);
    expect(deploy.exitCode, `${deploy.reason}\n${deploy.output}`).toBe(0);
    const result = await outcome(deployOutcomeKey(CHANGE_ID, DEPLOY));
    expect(result.passed, `${result.detail ?? ""}\n${result.log}`).toBe(true);
    for (const stack of target.environments.test.stacks) expect(result.log).toContain(stack);
    expectNoCredential(deploy.output);
    expectNoCredential(result.log);
  });

  it("answers the smoke URL with that commit", async () => {
    const deadline = Date.now() + SMOKE_TIMEOUT_MS;
    let last: string;
    for (;;) {
      try {
        const response = await fetch(target.environments.test.smoke, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
        const body = (await response.json().catch(() => ({}))) as { commit?: unknown };
        last = `${String(response.status)} ${String(body.commit)}`;
        if (response.status === 200 && body.commit === commit) break;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() > deadline) throw new Error(`the smoke URL never answered with ${commit}; last: ${last}`);
      await new Promise((resolve) => setTimeout(resolve, SMOKE_INTERVAL_MS));
    }
  });

  it("lets the deployer assume only the target's CDK roles, never its CloudFormation execution role", async () => {
    const role = await taskRoleOf(outputs.DeployerTaskDefinitionArn);
    const { account, region } = target.environments;
    expect(await mayAssume(role, `arn:aws:iam::${account}:role/cdk-hnb659fds-cfn-exec-role-${account}-${region}`)).not.toBe("allowed");
    expect(await mayAssume(role, deployRoleArn(account, region))).toBe("allowed");
    expect(await mayAssume(role, filePublishingRoleArn(account, region))).toBe("allowed");
  });
});
