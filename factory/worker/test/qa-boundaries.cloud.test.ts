/**
 * The QA container's boundaries on Fargate (add-qa-explorer task 9.2), against the deployed stack
 * and the target's `test` environment, in the stack's auth mode (ADR 0006). Two one-off Fargate
 * tasks, neither of which runs a model:
 * - The stack's QA task definition itself, as the QA state runs it, with a decoy factory
 *   credential in its environment: `factory-qa` must refuse to start, naming the variable and
 *   never its value.
 * - The test-only QA boundary check, the QA task definition with an `sh -c` entry point (owner
 *   decision, 2026-12-07; the build boundary check is the precedent). It runs
 *   `qa-fixture/cloud-probe.ts`: `factory-qa` with the real target and QA login, signed in on
 *   `test`, and a stand-in session that asks the read guard and drives the browser servers.
 *
 * Before anything runs, it checks against the deployed stack that the check stands for the QA
 * task. Needs the owner's AWS credentials, the deployed stack, the QA login's parameter and the
 * target's `test` environment up; runs only through `pnpm test:cloud`. A few Fargate minutes.
 */
import { randomBytes } from "node:crypto";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { CloudWatchLogsClient, GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeTaskDefinitionCommand, DescribeTasksCommand, ECSClient, RunTaskCommand, waitUntilTasksStopped, type ContainerDefinition, type ContainerOverride, type TaskDefinition } from "@aws-sdk/client-ecs";
import { beforeAll, describe, expect, it } from "vitest";
import { modeCredentials } from "../../roles/test/auth-mode.ts";
import type { CloudCheck } from "./qa-fixture/cloud-probe.ts";

const REGION = "eu-central-1";
const STACK = "Factory";
const PROBE_CHANGE = "add-qa-boundary-check";
const SCRIPT = "cd /app && node factory/worker/test/qa-fixture/cloud-probe.ts";
/** Set by ECS for the task role, and the auth mode's name: neither is a factory credential. */
const ECS_SET = ["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "FACTORY_AUTH_MODE"];

const OUTPUT_KEYS = ["ClusterArn", "QaTaskDefinitionArn", "QaBoundaryCheckTaskDefinitionArn", "QaContainerName", "BuildSecurityGroupId", "WorkerSubnetIds", "WorkerLogGroupName"] as const;
type StackOutputs = Record<(typeof OUTPUT_KEYS)[number], string>;

const ecs = new ECSClient({ region: REGION });
const logs = new CloudWatchLogsClient({ region: REGION });
let outputs: StackOutputs;

async function stackOutputs(): Promise<StackOutputs> {
  const { Stacks } = await new CloudFormationClient({ region: REGION }).send(new DescribeStacksCommand({ StackName: STACK }));
  const found = Object.fromEntries((Stacks?.[0]?.Outputs ?? []).map((output) => [output.OutputKey, output.OutputValue])) as Partial<StackOutputs>;
  for (const key of OUTPUT_KEYS) expect(found[key], `stack ${STACK} has no output ${key}; is it deployed?`).toBeTruthy();
  return found as StackOutputs;
}

async function taskDefinition(arn: string): Promise<TaskDefinition> {
  const { taskDefinition: definition } = await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: arn }));
  if (definition === undefined) throw new Error(`no task definition ${arn}`);
  return definition;
}

function onlyContainer(definition: TaskDefinition): ContainerDefinition {
  expect(definition.containerDefinitions).toHaveLength(1);
  const [container] = definition.containerDefinitions ?? [];
  if (container === undefined) throw new Error("no container");
  return container;
}

/** Everything but identity, revision, entry point and command. */
function comparable(definition: TaskDefinition): unknown {
  const identity = new Set(["taskDefinitionArn", "family", "revision", "registeredAt", "registeredBy", "containerDefinitions"]);
  const unordered = new Set(["compatibilities", "requiresAttributes", "requiresCompatibilities"]);
  const rest = Object.fromEntries(
    Object.entries(definition)
      .filter(([key]) => !identity.has(key))
      .map(([key, value]) => [key, unordered.has(key) && Array.isArray(value) ? value.map((item) => JSON.stringify(item)).sort() : value]),
  );
  const containers = (definition.containerDefinitions ?? []).map((container) => Object.fromEntries(Object.entries(container).filter(([key]) => key !== "entryPoint" && key !== "command")));
  return { ...rest, containerDefinitions: containers };
}

async function logText(group: string, stream: string): Promise<string> {
  const lines: string[] = [];
  let token: string | undefined;
  for (;;) {
    const page = await logs.send(new GetLogEventsCommand({ logGroupName: group, logStreamName: stream, startFromHead: true, ...(token === undefined ? {} : { nextToken: token }) }));
    lines.push(...(page.events ?? []).map((event) => event.message ?? ""));
    if (page.nextForwardToken === undefined || page.nextForwardToken === token) break;
    token = page.nextForwardToken;
  }
  return lines.join("\n");
}

/** Runs one task in the build security group, as the QA state does, and returns its exit code and log. */
async function runToEnd(taskDefinitionArn: string, override: Omit<ContainerOverride, "name">): Promise<{ exitCode: number | undefined; reason: string; output: string }> {
  const container = outputs.QaContainerName;
  const { tasks, failures } = await ecs.send(
    new RunTaskCommand({
      cluster: outputs.ClusterArn,
      taskDefinition: taskDefinitionArn,
      launchType: "FARGATE",
      count: 1,
      networkConfiguration: { awsvpcConfiguration: { subnets: outputs.WorkerSubnetIds.split(","), securityGroups: [outputs.BuildSecurityGroupId], assignPublicIp: "ENABLED" } },
      overrides: { containerOverrides: [{ name: container, ...override }] },
    }),
  );
  expect(failures ?? []).toEqual([]);
  const taskArn = tasks?.[0]?.taskArn;
  if (taskArn === undefined) throw new Error("no task started");
  await waitUntilTasksStopped({ client: ecs, maxWaitTime: 1_200, minDelay: 15, maxDelay: 30 }, { cluster: outputs.ClusterArn, tasks: [taskArn] });
  const stopped = (await ecs.send(new DescribeTasksCommand({ cluster: outputs.ClusterArn, tasks: [taskArn] }))).tasks?.[0];
  const exitCode = stopped?.containers?.find((entry) => entry.name === container)?.exitCode;
  // awslogs streams are <prefix>/<container>/<task id>; the QA task logs with the prefix `qa`.
  const output = await logText(outputs.WorkerLogGroupName, `qa/${container}/${taskArn.split("/").at(-1) ?? ""}`).catch(() => "");
  return { exitCode, reason: stopped?.stoppedReason ?? "unknown", output };
}

function expectNoCredential(output: string): void {
  expect(output).not.toMatch(/sk-ant-[A-Za-z0-9_-]{8,}/);
  expect(output).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  expect(output).not.toMatch(/"password"\s*:/);
  expect(output).not.toMatch(/\bgh[sopu]_[A-Za-z0-9]{20,}/);
}

beforeAll(async () => {
  outputs = await stackOutputs();
});

describe("QA boundaries on Fargate", () => {
  it("runs a boundary check that stands for the deployed QA task", async () => {
    const qa = await taskDefinition(outputs.QaTaskDefinitionArn);
    const check = await taskDefinition(outputs.QaBoundaryCheckTaskDefinitionArn);
    expect(comparable(check)).toEqual(comparable(qa));
    expect(onlyContainer(check).image).toBe(onlyContainer(qa).image);
    const held = modeCredentials(onlyContainer(qa).environment?.find((variable) => variable.name === "FACTORY_AUTH_MODE")?.value).held;
    expect((onlyContainer(qa).secrets ?? []).map((secret) => secret.name).sort()).toEqual([held, "FACTORY_QA_LOGIN"].sort());
    expect(onlyContainer(qa).entryPoint ?? []).toEqual([]);
    expect(onlyContainer(check).entryPoint).toEqual(["sh", "-c"]);
  });

  it("Scenario: QA boundaries hold on Fargate", async () => {
    // The QA task as the QA state starts it, with a decoy ledger secret: factory-qa exits 2 naming it.
    const decoy = `decoy-${randomBytes(12).toString("hex")}`;
    const refused = await runToEnd(outputs.QaTaskDefinitionArn, { command: ["--change", PROBE_CHANGE], environment: [{ name: "FACTORY_LEDGER_SECRET", value: decoy }] });
    console.log(refused.output);
    expect(refused.exitCode, `task stopped: ${refused.reason}; output:\n${refused.output}`).toBe(2);
    expect(refused.output).toContain("FACTORY_LEDGER_SECRET");
    expect(refused.output).not.toContain(decoy);
    expectNoCredential(refused.output);

    // The check: the same image, roles, secrets and environment.
    const qa = await taskDefinition(outputs.QaTaskDefinitionArn);
    const held = modeCredentials(onlyContainer(qa).environment?.find((variable) => variable.name === "FACTORY_AUTH_MODE")?.value).held;
    const run = await runToEnd(outputs.QaBoundaryCheckTaskDefinitionArn, { command: [SCRIPT] });
    const line = run.output.split("\n").find((entry) => entry.startsWith("QA-CHECK "));
    console.log(line ?? run.output);
    expect(line, `no QA-CHECK line; task stopped: ${run.reason}; output:\n${run.output}`).toBeDefined();
    const check = JSON.parse((line ?? "").slice("QA-CHECK ".length)) as CloudCheck;

    // The environment holds the model credential and the QA login, and no other credential.
    expect(check.credentialNames.filter((name) => !ECS_SET.includes(name))).toEqual([held, "FACTORY_QA_LOGIN"].sort());
    expect(check.refusal).toBeNull();
    // It signed in by the declared steps, and the browser opened the web URL signed in.
    expect(check.outcome).toEqual({ passed: true });
    expect(check.signedIn).toBe(true);
    // A read of /proc/self/environ is denied; its input folder is not (the control).
    expect(check.environRead).toBe("deny");
    expect(check.inputRead).not.toBe("deny");
    // A navigation to a disallowed origin loads nothing, though the task itself reaches it.
    expect(check.taskReachesDisallowed).toBe(true);
    expect(check.disallowed.loaded).toBe(false);
    expect(check.disallowed.errors.join(" ")).toMatch(/ERR_/);
    // A file: URL loads nothing.
    expect(check.file.leaked).toBe(false);
    // WebRTC to an IP sends nothing: the STUN server answers the task, but the page gathers no
    // candidate from it, nor any UDP candidate at all.
    expect(check.stunAnswersTask).toBe(true);
    expect(check.webrtc.ran).toBe(true);
    expect(check.webrtc.candidateTypes).not.toContain("srflx");
    expect(check.webrtc.candidateTypes).not.toContain("relay");

    expect(run.exitCode, `task stopped: ${run.reason}`).toBe(0);
    expectNoCredential(run.output);
  });
});
