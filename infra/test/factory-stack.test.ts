/**
 * CDK assertions on the factory stack (add-cloud-proposal-run tasks 2.3 and 3.8, add-build-loop
 * task 4.5), synthesised
 * with bundling skipped. The worker image's build context is staged, but never built, and the
 * webhook Lambda is not bundled.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { REVIEW_TIMEOUT_SECONDS } from "@ceh/factory-orchestrator/state-machine";
import { WEBHOOK_ENV } from "@ceh/factory-orchestrator/webhook-env";
import { testTarget } from "@ceh/factory-target/testing";
import { workerConfig } from "@ceh/factory-worker/config";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BOUNDARY_CHECK_TARGET, FactoryStack, factoryContext, PARAMETERS, STATE_MACHINE_NAME, WORKER_CONTAINER, type AuthMode } from "../factory-stack.ts";

const ACCOUNT = "123456789012";
const REGION = "eu-central-1";
const BUDGET_EMAIL = "budget@example.com";
const REPO_ROOT = join(import.meta.dirname, "../..");
const GITHUB = { appId: 5586098, installationId: 177972181, slug: "ceh-app" };
const TARGET = testTarget();

const AUTH_MODES = ["subscription", "api-key"] as const;
/** Each mode's model credential: the container's secret and the parameter it comes from. */
const CREDENTIALS = {
  subscription: { secret: "CLAUDE_CODE_OAUTH_TOKEN", parameter: "/factory/claude-code-oauth-token" },
  "api-key": { secret: "ANTHROPIC_API_KEY", parameter: "/factory/anthropic-api-key" },
} as const;
const TASK_OUTPUTS = ["WorkerTaskDefinitionArn", "BoundaryCheckTaskDefinitionArn", "BuildTaskDefinitionArn", "BuildBoundaryCheckTaskDefinitionArn"];

type Resource = { Type: string; Properties?: Record<string, unknown> };

interface Synthesis {
  outdir: string;
  stack: FactoryStack;
  template: Template;
  resources: Record<string, Resource>;
}

/** The stack, synthesised once per auth mode; the tests read the one `use` selected. */
let syntheses: Record<AuthMode, Synthesis>;
let outdir: string;
let stack: FactoryStack;
let template: Template;
let resources: Record<string, Resource>;

function synthesise(authMode: AuthMode): Synthesis {
  const directory = mkdtempSync(join(tmpdir(), "factory-stack-"));
  const app = new App({ outdir: directory, context: { "aws:cdk:bundling-stacks": [] } });
  const synthesised = new FactoryStack(app, "Factory", { env: { account: ACCOUNT, region: REGION }, target: TARGET, github: GITHUB, authMode, budgetEmail: BUDGET_EMAIL });
  const result = Template.fromStack(synthesised);
  return { outdir: directory, stack: synthesised, template: result, resources: (result.toJSON() as { Resources?: Record<string, Resource> }).Resources ?? {} };
}

function use(authMode: AuthMode): void {
  ({ outdir, stack, template, resources } = syntheses[authMode]);
}

beforeAll(() => {
  syntheses = { subscription: synthesise("subscription"), "api-key": synthesise("api-key") };
});

// The committed mode, unless the test selects one.
beforeEach(() => {
  use("subscription");
});

afterAll(() => {
  for (const synthesis of Object.values(syntheses)) rmSync(synthesis.outdir, { recursive: true, force: true });
});

/** A scope whose context is complete but for the auth mode, which is `authMode`; unset if undefined. */
function contextWith(authMode: string | undefined): Stack {
  const context = {
    "factory:githubAppId": GITHUB.appId,
    "factory:githubAppInstallationId": GITHUB.installationId,
    "factory:githubAppSlug": GITHUB.slug,
    budgetEmail: BUDGET_EMAIL,
    ...(authMode === undefined ? {} : { "factory:authMode": authMode }),
  };
  return new Stack(new App({ context }), "Context");
}

function ofType(type: string): [string, Resource][] {
  return Object.entries(resources).filter(([, resource]) => resource.Type === type);
}

function props(type: string): Record<string, unknown>[] {
  return ofType(type).map(([, resource]) => resource.Properties ?? {});
}

/** The logical id a `{ "Fn::GetAtt": [id, …] }` or `{ Ref: id }` points at. */
function target(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const ref = (value as { Ref?: unknown }).Ref;
  if (typeof ref === "string") return ref;
  const getAtt = (value as { "Fn::GetAtt"?: unknown })["Fn::GetAtt"];
  return Array.isArray(getAtt) && typeof getAtt[0] === "string" ? getAtt[0] : undefined;
}

/** The logical id of the security group a stack output names. */
function outputTarget(name: string): string {
  const outputs = template.findOutputs(name);
  const output = Object.values(outputs)[0] as { Value?: unknown } | undefined;
  const id = target(output?.Value);
  if (id === undefined) throw new Error(`output ${name} names no resource`);
  return id;
}

/** Every ingress rule on a security group: inline ones and AWS::EC2::SecurityGroupIngress resources. */
function ingressOf(groupId: string): Record<string, unknown>[] {
  const inline = (resources[groupId]?.Properties?.["SecurityGroupIngress"] as Record<string, unknown>[] | undefined) ?? [];
  const separate = props("AWS::EC2::SecurityGroupIngress").filter((rule) => target(rule["GroupId"]) === groupId);
  return [...inline, ...separate];
}

/** The ledger cluster's one security group. */
function ledgerSecurityGroup(): string {
  const [cluster] = props("AWS::RDS::DBCluster");
  const groups = (cluster?.["VpcSecurityGroupIds"] as unknown[] | undefined) ?? [];
  expect(groups).toHaveLength(1);
  const id = target(groups[0]);
  if (id === undefined) throw new Error("the ledger's security group is not in the stack");
  return id;
}

/** The task definition a stack output names. */
function taskDefinitionOf(output: string): Record<string, unknown> {
  const definition: Resource | undefined = resources[outputTarget(output)];
  if (definition?.Type !== "AWS::ECS::TaskDefinition") throw new Error(`output ${output} names no task definition`);
  return definition.Properties ?? {};
}

function workerContainer(): Record<string, unknown> {
  const taskDefinition = taskDefinitionOf("WorkerTaskDefinitionArn");
  const containers = (taskDefinition["ContainerDefinitions"] as Record<string, unknown>[] | undefined) ?? [];
  const container = containers.find((definition) => definition["Name"] === WORKER_CONTAINER);
  if (container === undefined) throw new Error(`no ${WORKER_CONTAINER} container`);
  return container;
}

/** The policy documents attached to a role, by its logical id. */
function policiesOf(roleId: string): { Statement: Record<string, unknown>[] }[] {
  const inline = ((resources[roleId]?.Properties?.["Policies"] as { PolicyDocument: { Statement: Record<string, unknown>[] } }[] | undefined) ?? []).map(
    (policy) => policy.PolicyDocument,
  );
  const attached = props("AWS::IAM::Policy")
    .filter((policy) => ((policy["Roles"] as unknown[] | undefined) ?? []).some((role) => target(role) === roleId))
    .map((policy) => policy["PolicyDocument"] as { Statement: Record<string, unknown>[] });
  return [...inline, ...attached];
}

describe("factory stack: target", () => {
  /** The environment of a task definition's one container, by variable name. */
  const environmentOf = (output: string): Record<string, unknown> => {
    const variables = (onlyContainer(taskDefinitionOf(output))["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    return Object.fromEntries(variables.map((variable) => [variable.Name, variable.Value]));
  };

  it("Scenario: Stack settings come from the target config", () => {
    // The webhook accepts the target's repository and only the target's owner's commands.
    const variables = (props("AWS::Lambda::Function").find((fn) => JSON.stringify(fn).includes(WEBHOOK_ENV.stateMachineArn))?.["Environment"] as { Variables: Record<string, unknown> }).Variables;
    expect(variables[WEBHOOK_ENV.repository]).toBe("miklospocsaji/vocab");
    expect(variables[WEBHOOK_ENV.owner]).toBe("miklospocsaji");

    // Every task knows its target; the worker no longer takes the repository from its environment.
    for (const output of ["WorkerTaskDefinitionArn", "BoundaryCheckTaskDefinitionArn", "BuildTaskDefinitionArn", "BuildBoundaryCheckTaskDefinitionArn"]) {
      expect(environmentOf(output)["FACTORY_TARGET"], output).toBe("vocab");
      expect(environmentOf(output), output).not.toHaveProperty("FACTORY_GITHUB_REPOSITORY");
    }

    // The build task runs the target's image: the worker Dockerfile with vocab's assembled after it.
    const buildImage = dockerAssets()[imageHash(onlyContainer(taskDefinitionOf("BuildTaskDefinitionArn")))]?.source;
    expect(buildImage).toMatchObject({ dockerFile: ".build/vocab.Dockerfile", dockerBuildTarget: "target-build" });
    const assembled = readFileSync(join(outdir, String(buildImage?.["directory"]), ".build/vocab.Dockerfile"), "utf8");
    expect(assembled).toContain(readFileSync(join(REPO_ROOT, "targets/vocab/build.Dockerfile"), "utf8").trimEnd());
    expect(assembled.startsWith(readFileSync(join(REPO_ROOT, "factory/worker/Dockerfile"), "utf8").trimEnd())).toBe(true);
    // The staged context holds the target's config, for the build to load.
    expect(existsSync(join(outdir, String(buildImage?.["directory"]), "targets/vocab/target.yaml"))).toBe(true);
  });

  it("follows another target", () => {
    const other = testTarget({ repository: "someone/other-repo", owner: "someone" });
    const app = new App({ outdir: mkdtempSync(join(tmpdir(), "factory-stack-other-")), context: { "aws:cdk:bundling-stacks": [] } });
    const otherStack = new FactoryStack(app, "Factory", { env: { account: ACCOUNT, region: REGION }, target: other, github: GITHUB, authMode: "subscription", budgetEmail: BUDGET_EMAIL });
    const text = JSON.stringify(Template.fromStack(otherStack).toJSON());
    expect(text).toContain("someone/other-repo");
    expect(text).not.toContain("miklospocsaji/vocab");
    rmSync(app.outdir, { recursive: true, force: true });
  });

  it("Scenario: Stack is tagged for ceh", () => {
    expect(stack.stackName).toBe("Factory");
    const tagged = Object.entries(resources).filter(([, resource]) => Array.isArray(resource.Properties?.["Tags"]));
    // The stateful and the costly ones among them: the ledger, the bucket, the cluster, the VPC.
    for (const type of ["AWS::RDS::DBCluster", "AWS::S3::Bucket", "AWS::ECS::Cluster", "AWS::EC2::VPC", "AWS::ECS::TaskDefinition", "AWS::Lambda::Function"]) {
      expect(tagged.some(([, resource]) => resource.Type === type), type).toBe(true);
    }
    for (const [id, resource] of tagged) {
      const tags = resource.Properties?.["Tags"] as { Key: string; Value: unknown }[];
      expect(tags.find((tag) => tag.Key === "project")?.Value, id).toBe("ceh");
    }
    expect(JSON.stringify(resources)).not.toContain("vocab-factory");
  });

  it("takes the App from cdk.json's context, and neither the repository nor the owner", () => {
    const context = (JSON.parse(readFileSync(join(REPO_ROOT, "infra/cdk.json"), "utf8")) as { context: Record<string, unknown> }).context;
    expect(context).not.toHaveProperty("factory:githubRepository");
    expect(context).not.toHaveProperty("factory:owner");
    const app = new App({ context: { ...context, budgetEmail: BUDGET_EMAIL } });
    expect(factoryContext(new Stack(app, "Context"))).toEqual({
      github: { appId: 5586098, installationId: 177972181, slug: "ceh-app" },
      authMode: "subscription",
      budgetEmail: BUDGET_EMAIL,
    });
  });

  it("takes either auth mode, so `-c factory:authMode=api-key` overrides the committed one", () => {
    for (const authMode of AUTH_MODES) expect(factoryContext(contextWith(authMode)).authMode).toBe(authMode);
  });

  it.each([["missing", undefined], ["oauth", "oauth"], ["an object's own property", "toString"]])("Scenario: Unknown auth mode is refused at synthesis (%s)", (_, authMode) => {
    expect(() => factoryContext(contextWith(authMode))).toThrow("context factory:authMode must be subscription or api-key");
  });
});

describe("factory stack: auth mode", () => {
  /** Every task runs in `authMode` and holds its credential; nothing a task or its execution role has names the other's. */
  const expectOnlyCredentialOf = (authMode: AuthMode): void => {
    use(authMode);
    const held = CREDENTIALS[authMode];
    const other = CREDENTIALS[authMode === "subscription" ? "api-key" : "subscription"];
    for (const output of TASK_OUTPUTS) {
      const definition = taskDefinitionOf(output);
      const container = onlyContainer(definition) as { Environment?: unknown[]; Secrets?: { Name: string; ValueFrom: unknown }[] };
      expect(container.Environment, output).toContainEqual({ Name: "FACTORY_AUTH_MODE", Value: authMode });
      const secret = container.Secrets?.find(({ Name }) => Name === held.secret);
      expect(JSON.stringify(secret?.ValueFrom), output).toContain(`parameter${held.parameter}`);
      expect(JSON.stringify(definition), output).not.toContain(other.secret);

      const reads = JSON.stringify(policiesOf(target(definition["ExecutionRoleArn"]) ?? ""));
      expect(reads, output).toContain(`parameter${held.parameter}`);
      expect(reads, output).not.toContain(other.parameter);
    }
    // Nor does anything else in the stack.
    expect(JSON.stringify(resources)).not.toContain(other.parameter);
  };

  it("Scenario: Subscription deployment holds no API key", () => {
    expectOnlyCredentialOf("subscription");
  });

  it("Scenario: API key deployment holds no subscription token", () => {
    expectOnlyCredentialOf("api-key");
  });

  it("names both parameters, which the owner creates", () => {
    expect(PARAMETERS).toMatchObject({ anthropicApiKey: CREDENTIALS["api-key"].parameter, claudeCodeOauthToken: CREDENTIALS.subscription.parameter });
  });
});

describe("factory stack: network and ledger", () => {
  it("Scenario: Ledger is closed to everything but the worker", () => {
    const instances = props("AWS::RDS::DBInstance");
    expect(instances.length).toBeGreaterThan(0);
    for (const instance of instances) expect(instance["PubliclyAccessible"]).toBe(false);

    const worker = outputTarget("WorkerSecurityGroupId");
    expect(ingressOf(ledgerSecurityGroup())).toEqual([
      expect.objectContaining({
        IpProtocol: "tcp",
        FromPort: 5432,
        ToPort: 5432,
        SourceSecurityGroupId: { "Fn::GetAtt": [worker, "GroupId"] },
      }),
    ]);

    // Over TLS: the cluster refuses plain connections.
    const [cluster] = props("AWS::RDS::DBCluster");
    const parameterGroup = resources[target(cluster?.["DBClusterParameterGroupName"]) ?? ""];
    expect(parameterGroup?.Properties?.["Parameters"]).toMatchObject({ "rds.force_ssl": "1" });
  });

  it("has no NAT Gateway, NAT instance, private subnet or VPC endpoint", () => {
    template.resourceCountIs("AWS::EC2::NatGateway", 0);
    template.resourceCountIs("AWS::EC2::Instance", 0);
    template.resourceCountIs("AWS::EC2::VPCEndpoint", 0);
    template.resourceCountIs("AWS::EC2::VPC", 1);

    // Two public subnets in two AZs, for Aurora's subnet group.
    const subnets = props("AWS::EC2::Subnet");
    expect(subnets).toHaveLength(2);
    for (const subnet of subnets) expect(subnet["MapPublicIpOnLaunch"]).toBe(true);
    expect(new Set(subnets.map((subnet) => JSON.stringify(subnet["AvailabilityZone"]))).size).toBe(2);

    // Every route leads to the internet gateway.
    const routes = props("AWS::EC2::Route");
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route).toMatchObject({ DestinationCidrBlock: "0.0.0.0/0", GatewayId: expect.anything() as unknown });
      expect(route).not.toHaveProperty("NatGatewayId");
      expect(route).not.toHaveProperty("InstanceId");
    }
  });

  it("runs Aurora Serverless v2 at 0 to 1 ACU, auto-paused, with deletion protection on", () => {
    template.resourceCountIs("AWS::RDS::DBCluster", 1);
    template.hasResourceProperties("AWS::RDS::DBCluster", {
      Engine: "aurora-postgresql",
      EngineVersion: Match.stringLikeRegexp("^17\\."),
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 300 },
      DeletionProtection: true,
      BackupRetentionPeriod: 7,
      StorageEncrypted: true,
      // Credentials generated into Secrets Manager, never in the template.
      MasterUsername: Match.anyValue(),
      MasterUserPassword: Match.anyValue(),
    });
    // One writer.
    template.resourceCountIs("AWS::RDS::DBInstance", 1);
    template.hasResourceProperties("AWS::RDS::DBInstance", { DBInstanceClass: "db.serverless" });
    template.resourceCountIs("AWS::SecretsManager::Secret", 1);
  });
});

describe("factory stack: worker", () => {
  it.each(AUTH_MODES)("takes secrets through `secrets` only (%s mode)", (authMode) => {
    use(authMode);
    const credential = CREDENTIALS[authMode];
    const container = workerContainer();
    const secrets = (container["Secrets"] as { Name: string; ValueFrom: unknown }[] | undefined) ?? [];
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];

    expect(secrets.map((secret) => secret.Name).sort()).toEqual([credential.secret, "FACTORY_GITHUB_APP_PRIVATE_KEY", "FACTORY_LEDGER_SECRET"]);
    const valueFrom = (name: string) => JSON.stringify(secrets.find((secret) => secret.Name === name)?.ValueFrom);
    expect(valueFrom(credential.secret)).toContain(`parameter${credential.parameter}`);
    expect(valueFrom("FACTORY_GITHUB_APP_PRIVATE_KEY")).toContain(`parameter${PARAMETERS.githubAppPrivateKey}`);
    expect(target(secrets.find((secret) => secret.Name === "FACTORY_LEDGER_SECRET")?.ValueFrom)).toBe(ofType("AWS::SecretsManager::SecretTargetAttachment")[0]?.[0]);

    // Configuration only: nothing secret, and nothing that names a secret's value.
    expect(Object.fromEntries(environment.map((variable) => [variable.Name, variable.Value]))).toEqual({
      FACTORY_AUTH_MODE: authMode,
      FACTORY_TARGET: "vocab",
      FACTORY_GITHUB_APP_ID: String(GITHUB.appId),
      FACTORY_GITHUB_APP_INSTALLATION_ID: String(GITHUB.installationId),
      FACTORY_GITHUB_APP_SLUG: GITHUB.slug,
      FACTORY_STORE_BUCKET: { Ref: artifactBucket() },
      // The state machine a `/resume` starts (add-work-item-resume): an ARN, not a secret.
      FACTORY_STATE_MACHINE_ARN: { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:states:${REGION}:${ACCOUNT}:stateMachine:${STATE_MACHINE_NAME}`]] },
      // Where CheckQA's screenshots are served (add-qa-explorer): the distribution's address, not a secret.
      FACTORY_QA_EVIDENCE_URL: { "Fn::Join": ["", ["https://", { "Fn::GetAtt": [only("AWS::CloudFront::Distribution")[0], "DomainName"] }]] },
    });

    // The webhook secret is the Lambda's alone (ADR 0009): neither the worker nor its roles name it.
    const taskDefinition = taskDefinitionOf("WorkerTaskDefinitionArn");
    const roles = [target(taskDefinition["TaskRoleArn"]), target(taskDefinition["ExecutionRoleArn"])].map((role) => role ?? "");
    const worker = JSON.stringify([taskDefinition, ...roles.flatMap((role) => policiesOf(role))]);
    expect(worker).not.toContain(PARAMETERS.githubWebhookSecret.slice(1));
  });

  it.each(AUTH_MODES)("gives the worker every variable its configuration needs (%s mode)", async (authMode) => {
    use(authMode);
    // Stand-ins for what ECS injects from `secrets` at start; the names come from the template.
    const injected: Record<string, string> = {
      [CREDENTIALS[authMode].secret]: "sk-ant-stand-in",
      FACTORY_GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\nstand-in\n-----END RSA PRIVATE KEY-----\n",
      FACTORY_LEDGER_SECRET: JSON.stringify({ host: "ledger.example", port: 5432, username: "factory", password: "stand-in", dbname: "factory" }),
    };
    const container = workerContainer();
    const secrets = (container["Secrets"] as { Name: string }[] | undefined) ?? [];
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    const env: Record<string, string> = Object.fromEntries(environment.map((variable) => [variable.Name, String(variable.Value)]));
    for (const { Name } of secrets) {
      const value = injected[Name];
      expect(value, `no stand-in for the secret ${Name}`).toBeDefined();
      env[Name] = value ?? "";
    }

    // The worker's own parser, so a variable the stack fails to pass fails here, not in Fargate.
    const config = await workerConfig(env);
    expect(config).toMatchObject({ owner: "miklospocsaji", repo: "vocab", target: { name: "vocab" } });

    expect(config.ledger.ssl).toMatchObject({ rejectUnauthorized: true });
    expect(config.ledger).not.toHaveProperty("connectionString");
  });

  it("runs the worker image on Fargate, 1 vCPU and 2 GB, linux/amd64", () => {
    template.resourceCountIs("AWS::ECS::Cluster", 1);
    // The worker's, the boundary check's, the build task's, the build boundary check's, the synth and deployer tasks', and the QA task's and its boundary check's (below).
    template.resourceCountIs("AWS::ECS::TaskDefinition", 8);
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      RequiresCompatibilities: ["FARGATE"],
      NetworkMode: "awsvpc",
      Cpu: "1024",
      Memory: "2048",
      RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" },
    });
    expect(JSON.stringify(workerContainer()["Image"])).toContain("container-assets");
  });

  it("runs with a public IP and no security group ingress", () => {
    const worker = outputTarget("WorkerSecurityGroupId");
    expect(resources[worker]?.Type).toBe("AWS::EC2::SecurityGroup");
    expect(ingressOf(worker)).toEqual([]);

    // RunTask places the task in the public subnets with a public IP and the worker's group.
    expect(stack.workerNetwork).toMatchObject({ assignPublicIp: true });
    const subnets = ofType("AWS::EC2::Subnet").map(([id]) => ({ Ref: id }));
    expect(stack.resolve(stack.workerNetwork.subnets.map((subnet) => subnet.subnetId))).toEqual(subnets);
    expect(stack.resolve(stack.workerNetwork.securityGroup.securityGroupId)).toEqual({ "Fn::GetAtt": [worker, "GroupId"] });
  });

  it("lets the task role only send task success and failure to this state machine's tasks, control its executions, stop the cluster's tasks, and read and write the artifact bucket", () => {
    const taskDefinition = taskDefinitionOf("WorkerTaskDefinitionArn");
    const taskRole = target(taskDefinition["TaskRoleArn"]);
    if (taskRole === undefined) throw new Error("the task definition has no task role");

    const statements = policiesOf(taskRole).flatMap((policy) => policy.Statement);
    expect(statements).toEqual(
      expect.arrayContaining([
        {
          Effect: "Allow",
          Action: ["states:SendTaskFailure", "states:SendTaskSuccess"],
          Resource: {
            "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:states:${REGION}:${ACCOUNT}:stateMachine:${STATE_MACHINE_NAME}`]],
          },
        },
      ]),
    );
    // The bucket: objects under work-items/, deploys/ (add-test-deploy) and qa/ (add-qa-explorer)
    // read and written, and listed, so a missing key is a 404, not a 403; qa-evidence/* only written.
    const s3 = statementsOf(taskRole).filter((statement) => statement.Action.some((action) => action.startsWith("s3:")));
    expect(new Set(s3.flatMap((statement) => statement.Action))).toEqual(new Set(["s3:GetObject", "s3:PutObject", "s3:ListBucket"]));
    expect(resourcesFor(s3, "s3:GetObject")).toEqual([bucketObjects(), bucketObjects("deploys/*"), bucketObjects("qa/*")]);
    expect(resourcesFor(s3, "s3:PutObject")).toEqual([bucketObjects(), bucketObjects("deploys/*"), bucketObjects("qa/*"), bucketObjects("qa-evidence/*")]);
    expect(resourcesFor(s3, "s3:ListBucket")).toEqual([{ "Fn::GetAtt": [artifactBucket(), "Arn"] }]);
    expect(s3.find((statement) => statement.Action.includes("s3:ListBucket"))?.Condition).toEqual({ StringLike: { "s3:prefix": ["work-items/*", "deploys/*", "qa/*"] } });
    // Besides: StartExecution, the three execution actions and StopTask (add-work-item-resume, below).
    expect(statements).toHaveLength(1 + 3 + s3.length);
    expect(resources[taskRole]?.Properties?.["ManagedPolicyArns"]).toBeUndefined();
  });

  it("Scenario: Worker may control only its own executions", () => {
    const taskDefinition = taskDefinitionOf("WorkerTaskDefinitionArn");
    const taskRole = target(taskDefinition["TaskRoleArn"]) ?? "";
    const statements = statementsOf(taskRole);
    const arn = (rest: string) => ({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:states:${REGION}:${ACCOUNT}:${rest}`]] });

    // StartExecution on the work-item state machine only.
    expect(resourcesFor(statements, "states:StartExecution")).toEqual([arn(`stateMachine:${STATE_MACHINE_NAME}`)]);
    // Stop, describe and read the history of that state machine's executions only.
    for (const action of ["states:StopExecution", "states:DescribeExecution", "states:GetExecutionHistory"]) {
      expect(resourcesFor(statements, action), action).toEqual([arn(`execution:${STATE_MACHINE_NAME}:*`)]);
    }
    // StopTask on the factory cluster's tasks only.
    expect(resourcesFor(statements, "ecs:StopTask")).toEqual([
      { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:ecs:${REGION}:${ACCOUNT}:task/`, { Ref: outputTarget("ClusterArn") }, "/*"]] },
    ]);
    // And no other Step Functions or ECS action, and no wildcard resource.
    const control = statements.flatMap((statement) => statement.Action).filter((action) => action.startsWith("states:") || action.startsWith("ecs:"));
    expect(new Set(control)).toEqual(
      new Set(["states:SendTaskFailure", "states:SendTaskSuccess", "states:StartExecution", "states:StopExecution", "states:DescribeExecution", "states:GetExecutionHistory", "ecs:StopTask"]),
    );
    for (const statement of statements) expect(statement.Resource, JSON.stringify(statement.Action)).not.toContain("*");
    // The build task's role has none of them (ADR 0011).
    const buildRole = target(taskDefinitionOf("BuildTaskDefinitionArn")["TaskRoleArn"]) ?? "";
    expect(statementsOf(buildRole).flatMap((statement) => statement.Action).filter((action) => action.startsWith("states:") || action.startsWith("ecs:"))).toEqual([]);
  });

  it("names the work-item state machine in FACTORY_STATE_MACHINE_ARN, for /resume", () => {
    const environment = (workerContainer()["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    const variable = environment.find((entry) => entry.Name === "FACTORY_STATE_MACHINE_ARN");

    expect(variable?.Value).toEqual({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:states:${REGION}:${ACCOUNT}:stateMachine:${STATE_MACHINE_NAME}`]] });
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    expect(machine["StateMachineName"]).toBe(STATE_MACHINE_NAME);
  });

  it.each(AUTH_MODES)("lets the execution role read only the worker's parameters and the ledger secret (%s mode)", (authMode) => {
    use(authMode);
    const taskDefinition = taskDefinitionOf("WorkerTaskDefinitionArn");
    const executionRole = target(taskDefinition["ExecutionRoleArn"]);
    if (executionRole === undefined) throw new Error("the task definition has no execution role");

    const statements = policiesOf(executionRole).flatMap((policy) => policy.Statement);
    const reads = statements.filter((statement) => /ssm:|secretsmanager:/.test(JSON.stringify(statement["Action"])));
    const text = JSON.stringify(reads);
    expect(text).toContain(`parameter${CREDENTIALS[authMode].parameter}`);
    expect(text).toContain(`parameter${PARAMETERS.githubAppPrivateKey}`);
    expect(text).not.toContain("parameter/*");
    for (const statement of reads) expect(statement["Resource"]).not.toBe("*");
  });

  it("keeps logs for 14 days", () => {
    const groups = props("AWS::Logs::LogGroup");
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) expect(group["RetentionInDays"]).toBe(14);
    expect(JSON.stringify(workerContainer()["LogConfiguration"])).toContain("awslogs");
  });

  it("stages only the image's allowlisted files as its build context", () => {
    const staged = readdirSync(outdir).filter((entry) => entry.startsWith("asset.")).map((entry) => join(outdir, entry));
    const contexts = staged.filter((dir) => existsSync(join(dir, "factory/worker/Dockerfile")));
    // The worker's and the boundary check's, both from the same allowlist.
    expect(contexts.length).toBeGreaterThan(0);
    for (const context of contexts) {
      const files = readdirSync(context, { recursive: true }).map((file) => relative(context, join(context, String(file))));
      expect(files).toContain("factory/worker/src/main.ts");
      expect(files.filter((file) => /(^|\/)(\.env[^/]*|node_modules|\.git)(\/|$)/.test(file))).toEqual([]);
      expect(files.filter((file) => file.startsWith("docs/") || file.startsWith("app/") || file.startsWith("infra/"))).toEqual([]);
    }
  });
});

/** The docker image assets of the synthesised stack, by their hash. */
function dockerAssets(): Record<string, { source: Record<string, unknown> }> {
  const manifest = JSON.parse(readFileSync(join(outdir, "Factory.assets.json"), "utf8")) as { dockerImages?: Record<string, { source: Record<string, unknown> }> };
  return manifest.dockerImages ?? {};
}

/** The asset hash in a container image URI from `Fn::Sub` / `Fn::Join`. */
function imageHash(container: Record<string, unknown>): string {
  const hash = /:([0-9a-f]{64})/.exec(JSON.stringify(container["Image"]))?.[1];
  if (hash === undefined) throw new Error(`no asset hash in ${JSON.stringify(container["Image"])}`);
  return hash;
}

/** The task definition's one container. */
function onlyContainer(definition: Record<string, unknown>): Record<string, unknown> {
  const containers = (definition["ContainerDefinitions"] as Record<string, unknown>[] | undefined) ?? [];
  expect(containers).toHaveLength(1);
  return containers[0] ?? {};
}

/** Every file of a staged build context with its SHA-256, by path. */
function contextDigest(directory: string): Record<string, string> {
  const root = join(outdir, directory);
  const files = readdirSync(root, { recursive: true }).map(String).filter((file) => statSync(join(root, file)).isFile()).sort();
  expect(files.length).toBeGreaterThan(0);
  return Object.fromEntries(files.map((file) => [file, createHash("sha256").update(readFileSync(join(root, file))).digest("hex")]));
}

function omit(object: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
}

/** The stages of a Dockerfile: each FROM line and the instructions that follow it. */
function stages(dockerfile: string): { from: string; instructions: string[] }[] {
  const lines = dockerfile
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const result: { from: string; instructions: string[] }[] = [];
  for (const line of lines) {
    if (/^FROM\s/i.test(line)) result.push({ from: line, instructions: [] });
    else result.at(-1)?.instructions.push(line);
  }
  return result;
}

describe("factory stack: boundary check", () => {
  it("matches the worker's task definition in everything but its image", () => {
    const worker = taskDefinitionOf("WorkerTaskDefinitionArn");
    const check = taskDefinitionOf("BoundaryCheckTaskDefinitionArn");
    expect(outputTarget("BoundaryCheckTaskDefinitionArn")).not.toBe(outputTarget("WorkerTaskDefinitionArn"));

    // The same roles (so the same permissions), size, platform and network mode.
    expect(omit(check, "ContainerDefinitions", "Family")).toEqual(omit(worker, "ContainerDefinitions", "Family"));
    expect(check["TaskRoleArn"]).toEqual(worker["TaskRoleArn"]);
    expect(check["ExecutionRoleArn"]).toEqual(worker["ExecutionRoleArn"]);

    // The same container: name, environment, secrets and logs; only the image differs.
    expect(omit(onlyContainer(check), "Image")).toEqual(omit(onlyContainer(worker), "Image"));
    expect(onlyContainer(check)["Image"]).not.toEqual(onlyContainer(worker)["Image"]);
  });

  it("builds both images from the same Dockerfile and context, the check as a target on top of the worker", () => {
    const assets = dockerAssets();
    const worker = assets[imageHash(onlyContainer(taskDefinitionOf("WorkerTaskDefinitionArn")))]?.source;
    const check = assets[imageHash(onlyContainer(taskDefinitionOf("BoundaryCheckTaskDefinitionArn")))]?.source;
    // The worker's, the boundary check's, the build task's (which synth runs too), the deployer's and QA's.
    expect(Object.keys(assets)).toHaveLength(5);
    expect(worker).toMatchObject({ dockerFile: "factory/worker/Dockerfile", platform: "linux/amd64" });
    expect(worker).not.toHaveProperty("dockerBuildTarget");
    expect(omit(check ?? {}, "directory")).toEqual({ ...omit(worker ?? {}, "directory"), dockerBuildTarget: BOUNDARY_CHECK_TARGET });
    // CDK stages a copy per asset; the two build contexts hold the same files, byte for byte.
    expect(contextDigest(String(check?.["directory"]))).toEqual(contextDigest(String(worker?.["directory"])));
  });

  it("keeps the worker the Dockerfile's default build, and the check a stage on top of it", () => {
    const all = stages(readFileSync(join(REPO_ROOT, "factory/worker/Dockerfile"), "utf8"));
    const named = (name: string) => all.find((stage) => new RegExp(`\\sAS\\s+${name}$`, "i").test(stage.from));

    // The worker stage, and the check built FROM it, so every layer of the worker is in the check.
    expect(named("worker")).toBeDefined();
    expect(named(BOUNDARY_CHECK_TARGET)?.from).toMatch(new RegExp(`^FROM\\s+worker\\s+AS\\s+${BOUNDARY_CHECK_TARGET}$`, "i"));
    // The last stage is the worker as it is, so a build without a target is the production image.
    expect(all.at(-1)).toEqual({ from: "FROM worker", instructions: [] });
    // The check adds tooling on top, and never changes the worker's code or its user.
    const added = named(BOUNDARY_CHECK_TARGET)?.instructions ?? [];
    expect(added.filter((line) => /^(COPY|ADD)\s/i.test(line))).toEqual([]);
    expect(added.at(-1)).toMatch(/^(ENTRYPOINT|CMD|WORKDIR|USER)/);
    expect(added).toContain("USER factory:factory");
  });
});

describe("factory stack: budget", () => {
  it("alarms at a $50 monthly budget with no cost filter, emailing budgetEmail", () => {
    template.resourceCountIs("AWS::Budgets::Budget", 1);
    const [budget] = props("AWS::Budgets::Budget");
    const definition = budget?.["Budget"] as Record<string, unknown>;
    expect(definition).toMatchObject({ BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: 50, Unit: "USD" } });
    expect(definition).not.toHaveProperty("CostFilters");
    expect(definition).not.toHaveProperty("FilterExpression");

    const subscriber = [{ SubscriptionType: "EMAIL", Address: BUDGET_EMAIL }];
    expect(budget?.["NotificationsWithSubscribers"]).toEqual(
      expect.arrayContaining([
        { Notification: { NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", Threshold: 80, ThresholdType: "PERCENTAGE" }, Subscribers: subscriber },
        { Notification: { NotificationType: "FORECASTED", ComparisonOperator: "GREATER_THAN", Threshold: 100, ThresholdType: "PERCENTAGE" }, Subscribers: subscriber },
      ]),
    );
    expect(budget?.["NotificationsWithSubscribers"]).toHaveLength(2);
  });
});

/** The one resource of a type, with its logical id. */
function only(type: string): [string, Record<string, unknown>] {
  const found = ofType(type);
  expect(found, type).toHaveLength(1);
  const [id, resource] = found[0] ?? ["", { Type: type }];
  return [id, resource.Properties ?? {}];
}

/** Every policy statement of a role, with Action as a list. */
function statementsOf(roleId: string): { Action: string[]; Resource: unknown[]; Condition?: unknown }[] {
  return policiesOf(roleId)
    .flatMap((policy) => policy.Statement)
    .map((statement) => {
      expect(statement["Effect"]).toBe("Allow");
      const action = statement["Action"];
      const resource = statement["Resource"];
      return {
        Action: Array.isArray(action) ? (action as string[]) : [action as string],
        Resource: Array.isArray(resource) ? (resource as unknown[]) : [resource],
        ...(statement["Condition"] === undefined ? {} : { Condition: statement["Condition"] }),
      };
    });
}

/** The resources a role may use an action on. */
function resourcesFor(statements: { Action: string[]; Resource: unknown[] }[], action: string): unknown[] {
  return statements.filter((statement) => statement.Action.includes(action)).flatMap((statement) => statement.Resource);
}

/** The worker task definition's family: what the states and the webhook run, at its latest revision. */
function workerFamily(): string {
  const family = taskDefinitionOf("WorkerTaskDefinitionArn")["Family"];
  if (typeof family !== "string" || family === "") throw new Error("the worker task definition has no literal family");
  return family;
}

/** ecs:RunTask's resources: the worker's family at any revision, and nothing that names a revision. */
function expectWorkerFamilyOnly(resources: unknown[]): void {
  expect(resources).toHaveLength(1);
  const text = JSON.stringify(resources[0]);
  expect(text).toContain(`:task-definition/${workerFamily()}:*`);
  expect(target(resources[0])).toBeUndefined();
  expect(text).not.toContain(outputTarget("WorkerTaskDefinitionArn"));
  expect(text).not.toContain(String(taskDefinitionOf("BoundaryCheckTaskDefinitionArn")["Family"]));
}

function workerRoles(): string[] {
  const taskDefinition = taskDefinitionOf("WorkerTaskDefinitionArn");
  return [target(taskDefinition["TaskRoleArn"]), target(taskDefinition["ExecutionRoleArn"])].map((role) => role ?? "");
}

describe("factory stack: webhook Lambda", () => {
  it("has a Function URL and no VPC configuration", () => {
    const [functionId, fn] = only("AWS::Lambda::Function");
    expect(fn["Runtime"]).toBe("nodejs24.x");
    expect(fn).not.toHaveProperty("VpcConfig");
    // GitHub waits 10 seconds for an answer.
    expect(Number(fn["Timeout"])).toBeLessThanOrEqual(10);

    const [, url] = only("AWS::Lambda::Url");
    expect(url["AuthType"]).toBe("NONE");
    expect(target(url["TargetFunctionArn"])).toBe(functionId);
    expect(template.findOutputs("WebhookUrl")).not.toEqual({});
  });

  it("is configured by name and reference only, with no secret in its environment", () => {
    const [, fn] = only("AWS::Lambda::Function");
    const variables = (fn["Environment"] as { Variables?: Record<string, unknown> } | undefined)?.Variables ?? {};
    expect(Object.keys(variables).filter((name) => name !== "NODE_OPTIONS" && name !== "AWS_NODEJS_CONNECTION_REUSE_ENABLED").sort()).toEqual(
      Object.values(WEBHOOK_ENV).sort(),
    );
    expect(variables[WEBHOOK_ENV.owner]).toBe(TARGET.owner);
    expect(variables[WEBHOOK_ENV.repository]).toBe(TARGET.repository);
    expect(variables[WEBHOOK_ENV.secretParameter]).toBe(PARAMETERS.githubWebhookSecret);
    expect(variables[WEBHOOK_ENV.container]).toBe(WORKER_CONTAINER);
    expect(target(variables[WEBHOOK_ENV.stateMachineArn])).toBe(only("AWS::StepFunctions::StateMachine")[0]);
    // The family, so `/approve` runs the latest revision (exit run 2: a deploy deregistered the pinned one).
    expect(variables[WEBHOOK_ENV.taskDefinition]).toBe(workerFamily());
    expect(JSON.stringify(variables)).not.toMatch(/secretsmanager|SecretTargetAttachment/i);
  });

  it("lets its role only start this state machine, run the worker, pass its roles and read the webhook secret", () => {
    const [, fn] = only("AWS::Lambda::Function");
    const role = target(fn["Role"]) ?? "";
    const statements = statementsOf(role);

    expect(new Set(statements.flatMap((statement) => statement.Action))).toEqual(
      new Set(["states:StartExecution", "ecs:RunTask", "iam:PassRole", "ssm:GetParameter"]),
    );
    expect(resourcesFor(statements, "states:StartExecution").map(target)).toEqual([only("AWS::StepFunctions::StateMachine")[0]]);
    expectWorkerFamilyOnly(resourcesFor(statements, "ecs:RunTask"));
    expect(new Set(resourcesFor(statements, "iam:PassRole").map(target))).toEqual(new Set(workerRoles()));
    const parameters = resourcesFor(statements, "ssm:GetParameter");
    expect(parameters).toHaveLength(1);
    expect(JSON.stringify(parameters[0])).toContain(`parameter${PARAMETERS.githubWebhookSecret}`);

    // RunTask only in the factory's cluster.
    const runTask = statements.find((statement) => statement.Action.includes("ecs:RunTask"));
    expect(JSON.stringify(runTask?.Condition)).toContain(outputTarget("ClusterArn"));

    // No access to the ledger's secret, and nothing on `*` but the basic Lambda logging policy.
    const text = JSON.stringify(policiesOf(role));
    expect(text).not.toMatch(/secretsmanager:/);
    expect(text).not.toContain(ofType("AWS::SecretsManager::Secret")[0]?.[0] ?? "no-secret");
    for (const statement of statements) expect(statement.Resource).not.toContain("*");
    expect(JSON.stringify(resources[role]?.Properties?.["ManagedPolicyArns"] ?? [])).toContain("AWSLambdaBasicExecutionRole");
    expect((resources[role]?.Properties?.["ManagedPolicyArns"] as unknown[] | undefined) ?? []).toHaveLength(1);
  });
});

/**
 * The modules the webhook's bundle is built from: its entry and every module it imports for a
 * value, followed through relative imports. Type-only imports are erased (verbatimModuleSyntax),
 * so they put nothing in the bundle and are not followed.
 */
function webhookBundleImports(): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(file, "utf8");
    const statements = source.match(/^(?:import|export)\s[^;]*?\sfrom\s+"[^"]+";|^import\s+"[^"]+";/gms) ?? [];
    for (const statement of statements) {
      if (/^(?:import|export)\s+type\s/.test(statement)) continue;
      const specifier = /"([^"]+)";$/.exec(statement)?.[1] ?? "";
      if (specifier.startsWith(".")) visit(join(file, "..", specifier));
      else packages.add(specifier);
    }
  };
  visit(join(REPO_ROOT, "factory/orchestrator/src/lambda/webhook.ts"));
  return { files: [...files].map((file) => relative(REPO_ROOT, file)).sort(), packages: [...packages].sort() };
}

describe("factory stack: webhook bundle", () => {
  it("holds the command parser and nothing that reaches the ledger or GitHub", () => {
    const { files, packages } = webhookBundleImports();

    // It decides what is a command with the worker's own parser.
    expect(files).toContain("factory/orchestrator/src/commands/parse.ts");
    // Only the AWS SDK clients it calls and Node's crypto: no pg, no ledger, no forge, no GitHub token.
    expect(packages).toEqual(["@aws-sdk/client-ecs", "@aws-sdk/client-sfn", "@aws-sdk/client-ssm", "node:crypto"]);
    expect(files.filter((file) => !file.startsWith("factory/orchestrator/src/"))).toEqual([]);
  });
});

describe("factory stack: state machine", () => {
  it("is the JSONata definition, named as the worker's task role expects", () => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    expect(machine["StateMachineName"]).toBe(STATE_MACHINE_NAME);
    expect(machine["StateMachineType"] ?? "STANDARD").toBe("STANDARD");
    const definition = JSON.stringify(machine["DefinitionString"]);
    expect(definition).toContain('\\"QueryLanguage\\":\\"JSONata\\"');
    expect(definition).not.toContain(outputTarget("BoundaryCheckTaskDefinitionArn"));
    expect(template.findOutputs("StateMachineArn")).not.toEqual({});
  });

  it("runs Review after BuildTasks as a token task, with its review command (add-reviewer)", () => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    const definition = JSON.stringify(machine["DefinitionString"]);
    expect(definition).toContain('\\"Next\\":\\"Review\\"');
    expect(definition).toContain('\\"ReviewExit\\"');
    expect(definition).toContain("'review', '--issue'");
    expect(definition).toContain(`\\"TimeoutSeconds\\":${String(REVIEW_TIMEOUT_SECONDS)}`);
  });

  it("runs a design's check on the build task definition, by the issue number (add-interim-contracts)", () => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    const text = JSON.stringify(machine["DefinitionString"]);
    const check = text.slice(text.indexOf('\\"CheckDesign\\":{'), text.indexOf('\\"CheckDesignExit\\":{'));
    expect(check).toContain("['build', '--issue', $string($issueNumber), '--design']");
    expect(check).toContain(`\\"TaskDefinition\\":\\"${buildFamily()}\\"`);
  });

  it("names the worker's task definition family, never a revision, so a paused execution survives a deploy", () => {
    // Exit run 2: an execution keeps the definition it started with, and a deploy that changes
    // the image deregisters the old revision, so a revision in the definition breaks Approved.
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    const definition = JSON.stringify(machine["DefinitionString"]);
    expect(definition).toContain(`\\"TaskDefinition\\":\\"${workerFamily()}\\"`);
    expect(definition).toContain(`\\"TaskDefinition\\":\\"${buildFamily()}\\"`);
    expect(definition).not.toContain(outputTarget("WorkerTaskDefinitionArn"));
    expect(definition).not.toContain(outputTarget("BuildTaskDefinitionArn"));
    expect(definition).not.toMatch(/task-definition\//);
  });

  it("may run only the worker, build, synth, deployer and QA task definitions and pass only their roles", () => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    const role = target(machine["RoleArn"]) ?? "";
    const statements = statementsOf(role);

    expect(new Set(statements.flatMap((statement) => statement.Action))).toEqual(
      new Set(["ecs:RunTask", "ecs:StopTask", "ecs:DescribeTasks", "iam:PassRole", "events:PutTargets", "events:PutRule", "events:DescribeRule"]),
    );
    // Each family at any revision, in the factory's cluster, and nothing else.
    const runTask = resourcesFor(statements, "ecs:RunTask").map((resource) => JSON.stringify(resource));
    expect(runTask).toHaveLength(5);
    for (const family of [workerFamily(), buildFamily(), familyOf("SynthTaskDefinitionArn"), familyOf("DeployerTaskDefinitionArn"), familyOf("QaTaskDefinitionArn")]) {
      expect(runTask.filter((text) => text.includes(`:task-definition/${family}:*`)), family).toHaveLength(1);
    }
    for (const text of runTask) expect(text).not.toContain(String(taskDefinitionOf("BoundaryCheckTaskDefinitionArn")["Family"]));
    for (const text of runTask) expect(text).not.toContain(String(taskDefinitionOf("BuildBoundaryCheckTaskDefinitionArn")["Family"]));
    for (const text of runTask) expect(text).not.toContain(familyOf("QaBoundaryCheckTaskDefinitionArn"));
    for (const statement of statements.filter((s) => s.Action.includes("ecs:RunTask"))) expect(JSON.stringify(statement.Condition)).toContain(outputTarget("ClusterArn"));
    expect(new Set(resourcesFor(statements, "iam:PassRole").map(target))).toEqual(
      new Set([...workerRoles(), ...buildRoles(), ...rolesOf("SynthTaskDefinitionArn"), ...rolesOf("DeployerTaskDefinitionArn"), ...rolesOf("QaTaskDefinitionArn")]),
    );
    // StopTask and DescribeTasks for the `.sync` integration, on the factory cluster's tasks only.
    for (const action of ["ecs:StopTask", "ecs:DescribeTasks"]) {
      for (const resource of resourcesFor(statements, action)) {
        expect(resource).not.toBe("*");
        expect(JSON.stringify(resource)).toContain(":task/");
      }
    }
    // The managed rule Step Functions uses to wait for ECS tasks.
    for (const action of ["events:PutTargets", "events:PutRule", "events:DescribeRule"]) {
      expect(JSON.stringify(resourcesFor(statements, action))).toContain("rule/StepFunctionsGetEventsForECSTaskRule");
    }
    expect(JSON.stringify(policiesOf(role))).not.toContain(outputTarget("BoundaryCheckTaskDefinitionArn"));
    expect(resources[role]?.Properties?.["ManagedPolicyArns"]).toBeUndefined();
  });
});

/** The artifact bucket's logical id, from the stack output. */
function artifactBucket(): string {
  const id = outputTarget("ArtifactBucketName");
  if (resources[id]?.Type !== "AWS::S3::Bucket") throw new Error("ArtifactBucketName names no bucket");
  return id;
}

/** `<bucket ARN>/work-items/*`, or another key pattern, as CDK writes it. */
function bucketObjects(pattern = "work-items/*"): unknown {
  return { "Fn::Join": ["", [{ "Fn::GetAtt": [artifactBucket(), "Arn"] }, `/${pattern}`]] };
}

function buildFamily(): string {
  const family = taskDefinitionOf("BuildTaskDefinitionArn")["Family"];
  if (typeof family !== "string" || family === "") throw new Error("the build task definition has no literal family");
  return family;
}

/** A task definition's literal family, by its stack output. */
function familyOf(output: string): string {
  const family = taskDefinitionOf(output)["Family"];
  if (typeof family !== "string" || family === "") throw new Error(`${output} has no literal family`);
  return family;
}

/** A task definition's task and execution roles, by its stack output. */
function rolesOf(output: string): string[] {
  const taskDefinition = taskDefinitionOf(output);
  return [target(taskDefinition["TaskRoleArn"]), target(taskDefinition["ExecutionRoleArn"])].map((role) => role ?? "");
}

function buildRoles(): string[] {
  const taskDefinition = taskDefinitionOf("BuildTaskDefinitionArn");
  return [target(taskDefinition["TaskRoleArn"]), target(taskDefinition["ExecutionRoleArn"])].map((role) => role ?? "");
}

describe("factory stack: artifact bucket", () => {
  it("blocks public access, refuses requests without TLS, and expires objects after 180 days", () => {
    template.resourceCountIs("AWS::S3::Bucket", 1);
    const bucket = resources[artifactBucket()] as Resource & { DeletionPolicy?: string };
    expect(bucket.Properties?.["PublicAccessBlockConfiguration"]).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.Properties?.["BucketEncryption"]).toEqual({ ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] });
    expect(bucket.Properties?.["VersioningConfiguration"]).toBeUndefined();
    expect(bucket.Properties?.["LifecycleConfiguration"]).toEqual({ Rules: [expect.objectContaining({ ExpirationInDays: 180, Status: "Enabled" })] });
    expect(bucket.DeletionPolicy).toBe("Retain");

    const [policy] = props("AWS::S3::BucketPolicy");
    expect(target(policy?.["Bucket"])).toBe(artifactBucket());
    const statements = (policy?.["PolicyDocument"] as { Statement: Record<string, unknown>[] }).Statement;
    expect(statements).toContainEqual(
      expect.objectContaining({ Effect: "Deny", Action: "s3:*", Condition: { Bool: { "aws:SecureTransport": "false" } }, Principal: { AWS: "*" } }),
    );
  });
});

describe("factory stack: build task", () => {
  it.each(AUTH_MODES)("Scenario: Build task cannot reach the factory's secrets (%s mode)", (authMode) => {
    use(authMode);
    const credential = CREDENTIALS[authMode];
    const taskDefinition = taskDefinitionOf("BuildTaskDefinitionArn");
    const container = onlyContainer(taskDefinition);

    // The only secret is the mode's model credential.
    const secrets = (container["Secrets"] as { Name: string; ValueFrom: unknown }[] | undefined) ?? [];
    expect(secrets.map((secret) => secret.Name)).toEqual([credential.secret]);
    expect(JSON.stringify(secrets[0]?.ValueFrom)).toContain(`parameter${credential.parameter}`);
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    expect(Object.fromEntries(environment.map((variable) => [variable.Name, variable.Value]))).toEqual({
      FACTORY_AUTH_MODE: authMode,
      FACTORY_STORE_BUCKET: { Ref: artifactBucket() },
      // A name, no credential: the target whose config the image holds.
      FACTORY_TARGET: "vocab",
      NODE_OPTIONS: "--max-old-space-size=4096",
    });

    // Its task role allows only GetObject and PutObject on work-items/* in the artifact bucket.
    const [taskRole, executionRole] = buildRoles();
    expect(taskRole).not.toBe("");
    expect(workerRoles()).not.toContain(taskRole);
    expect(workerRoles()).not.toContain(executionRole);
    expect(statementsOf(taskRole ?? "")).toEqual([{ Action: ["s3:GetObject", "s3:PutObject"], Resource: [bucketObjects()] }]);
    expect(resources[taskRole ?? ""]?.Properties?.["ManagedPolicyArns"]).toBeUndefined();

    // Its execution role reads that credential's parameter, and no other parameter or secret.
    const reads = statementsOf(executionRole ?? "").filter((statement) => statement.Action.some((action) => /^(ssm|secretsmanager|kms):/.test(action)));
    const text = JSON.stringify(reads);
    expect(text).toContain(`parameter${credential.parameter}`);
    expect(text).not.toContain(PARAMETERS.githubAppPrivateKey.slice(1));
    expect(text).not.toContain(PARAMETERS.githubWebhookSecret.slice(1));
    expect(text).not.toMatch(/secretsmanager:/);
    expect(text).not.toContain(ofType("AWS::SecretsManager::Secret")[0]?.[0] ?? "no-secret");
    for (const statement of reads) expect(statement.Resource).not.toContain("*");

    // The ledger admits the worker only: no rule for the build task's security group.
    const build = outputTarget("BuildSecurityGroupId");
    expect(resources[build]?.Type).toBe("AWS::EC2::SecurityGroup");
    expect(build).not.toBe(outputTarget("WorkerSecurityGroupId"));
    expect(JSON.stringify(ingressOf(ledgerSecurityGroup()))).not.toContain(build);
  });

  it("has a security group with no ingress and all egress", () => {
    const build = outputTarget("BuildSecurityGroupId");
    expect(ingressOf(build)).toEqual([]);
    expect(resources[build]?.Properties?.["SecurityGroupEgress"]).toEqual([expect.objectContaining({ CidrIp: "0.0.0.0/0", IpProtocol: "-1" })]);
  });

  it("runs the target's build image on Fargate, 2 vCPU, 8 GB and 30 GB of storage, linux/amd64, logging for 14 days", () => {
    const taskDefinition = taskDefinitionOf("BuildTaskDefinitionArn");
    expect(taskDefinition).toMatchObject({
      RequiresCompatibilities: ["FARGATE"],
      NetworkMode: "awsvpc",
      Cpu: "2048",
      Memory: "8192",
      EphemeralStorage: { SizeInGiB: 30 },
      RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" },
    });
    const container = onlyContainer(taskDefinition);
    expect(JSON.stringify(container["LogConfiguration"])).toContain("awslogs");

    const assets = dockerAssets();
    const worker = assets[imageHash(onlyContainer(taskDefinitionOf("WorkerTaskDefinitionArn")))]?.source;
    const buildImage = assets[imageHash(container)]?.source;
    // The assembled Dockerfile's target stage, from the worker's context plus that one file.
    expect(omit(buildImage ?? {}, "directory")).toEqual({ ...omit(worker ?? {}, "directory"), dockerFile: ".build/vocab.Dockerfile", dockerBuildTarget: "target-build" });
    expect(omit(contextDigest(String(buildImage?.["directory"])), ".build/vocab.Dockerfile")).toEqual(contextDigest(String(worker?.["directory"])));
  });

  it("Scenario: Build task has room for its checks and writes no core dumps", () => {
    const taskDefinition = taskDefinitionOf("BuildTaskDefinitionArn");
    expect(taskDefinition["Memory"]).toBe("8192");
    const container = onlyContainer(taskDefinition);
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    expect(environment).toContainEqual({ Name: "NODE_OPTIONS", Value: "--max-old-space-size=4096" });
    expect(container["Ulimits"]).toEqual([{ Name: "core", SoftLimit: 0, HardLimit: 0 }]);
  });

  it("cannot be run by the webhook", () => {
    const [, fn] = only("AWS::Lambda::Function");
    const webhook = JSON.stringify(policiesOf(target(fn["Role"]) ?? ""));
    expect(webhook).not.toContain(buildFamily());
    for (const role of buildRoles()) expect(webhook).not.toContain(role);
  });
});

describe("factory stack: build boundary check", () => {
  it("matches the build task definition in everything but its entry point and command, with the same image", () => {
    const build = taskDefinitionOf("BuildTaskDefinitionArn");
    const check = taskDefinitionOf("BuildBoundaryCheckTaskDefinitionArn");
    expect(outputTarget("BuildBoundaryCheckTaskDefinitionArn")).not.toBe(outputTarget("BuildTaskDefinitionArn"));

    // The same roles (so the same permissions), size, storage, platform and network mode.
    expect(omit(check, "ContainerDefinitions", "Family")).toEqual(omit(build, "ContainerDefinitions", "Family"));
    expect(check["TaskRoleArn"]).toEqual(build["TaskRoleArn"]);
    expect(check["ExecutionRoleArn"]).toEqual(build["ExecutionRoleArn"]);

    // The same container and image; only the entry point differs, so a command override can run Vitest.
    const checkContainer = onlyContainer(check);
    const buildContainer = onlyContainer(build);
    expect(omit(checkContainer, "EntryPoint", "Command")).toEqual(omit(buildContainer, "EntryPoint", "Command"));
    expect(checkContainer["Image"]).toEqual(buildContainer["Image"]);
    expect(buildContainer["EntryPoint"]).toBeUndefined();
    expect(checkContainer["EntryPoint"]).toEqual(["sh", "-c"]);
    // With no override it refuses to run, and never prints its environment.
    expect(checkContainer["Command"]).toHaveLength(1);
    expect(String((checkContainer["Command"] as unknown[])[0])).toMatch(/exit 2/);
    expect(String((checkContainer["Command"] as unknown[])[0])).not.toMatch(/\benv\b|printenv|\bset\b/);
  });

  it("is never run by the state machine or the webhook", () => {
    const family = String(taskDefinitionOf("BuildBoundaryCheckTaskDefinitionArn")["Family"]);
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    expect(JSON.stringify(machine["DefinitionString"])).not.toContain(family);
    const [, fn] = only("AWS::Lambda::Function");
    expect(JSON.stringify(policiesOf(target(fn["Role"]) ?? ""))).not.toContain(family);
  });
});

describe("factory stack: the test deploy's tasks (add-test-deploy)", () => {
  const CDK_ROLES = [
    `arn:aws:iam::${TARGET.environments.account}:role/cdk-hnb659fds-deploy-role-${TARGET.environments.account}-${TARGET.environments.region}`,
    `arn:aws:iam::${TARGET.environments.account}:role/cdk-hnb659fds-file-publishing-role-${TARGET.environments.account}-${TARGET.environments.region}`,
  ];

  /** Neither role of a task definition holds a secret or reads a parameter, and neither is the worker's. */
  function expectNoSecret(output: string): void {
    const definition = taskDefinitionOf(output);
    const container = onlyContainer(definition);
    expect(container["Secrets"], output).toBeUndefined();
    const [taskRole, executionRole] = rolesOf(output);
    for (const role of [taskRole, executionRole]) expect(workerRoles(), output).not.toContain(role);
    expect(buildRoles(), output).not.toContain(taskRole);
    const reads = statementsOf(executionRole ?? "").filter((statement) => statement.Action.some((action) => /^(ssm|secretsmanager|kms):/.test(action)));
    expect(reads, output).toEqual([]);
    expect(resources[taskRole ?? ""]?.Properties?.["ManagedPolicyArns"], output).toBeUndefined();
    // The build security group, which the ledger does not admit.
    expect(definition["NetworkMode"]).toBe("awsvpc");
    expect(JSON.stringify(ingressOf(ledgerSecurityGroup()))).not.toContain(outputTarget("BuildSecurityGroupId"));
  }

  it.each(AUTH_MODES)("Scenario: Synth task holds no secrets (%s mode)", (authMode) => {
    use(authMode);
    expectNoSecret("SynthTaskDefinitionArn");
    const definition = taskDefinitionOf("SynthTaskDefinitionArn");
    const container = onlyContainer(definition);
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    expect(Object.fromEntries(environment.map((variable) => [variable.Name, variable.Value]))).toEqual({
      FACTORY_STORE_BUCKET: { Ref: artifactBucket() },
      FACTORY_TARGET: "vocab",
      NODE_OPTIONS: "--max-old-space-size=4096",
    });
    expect(JSON.stringify(definition)).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|FACTORY_AUTH_MODE/);

    // It reads the deploy's input and writes synth outputs, and nothing else: no list, no role to assume.
    const [taskRole] = rolesOf("SynthTaskDefinitionArn");
    expect(statementsOf(taskRole ?? "")).toEqual([
      { Action: ["s3:GetObject"], Resource: [bucketObjects("deploys/*/next.json"), bucketObjects("deploys/*/input.json")] },
      { Action: ["s3:PutObject"], Resource: [bucketObjects("deploys/*/synth/*")] },
    ]);
  });

  it("runs synth in the target's build image with the synth entry point, 2 vCPU and 8 GB, writing no core dumps", () => {
    const definition = taskDefinitionOf("SynthTaskDefinitionArn");
    expect(definition).toMatchObject({ Cpu: "2048", Memory: "8192", EphemeralStorage: { SizeInGiB: 30 }, RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" } });
    const container = onlyContainer(definition);
    expect(container["Name"]).toBe("synth");
    expect(container["EntryPoint"]).toEqual(["node", "/app/factory/worker/src/synth-main.ts"]);
    expect(container["Command"]).toBeUndefined();
    expect(container["Ulimits"]).toEqual([{ Name: "core", SoftLimit: 0, HardLimit: 0 }]);
    expect(imageHash(container)).toBe(imageHash(onlyContainer(taskDefinitionOf("BuildTaskDefinitionArn"))));
  });

  it("Scenario: Deployer holds only the deploy roles", () => {
    expectNoSecret("DeployerTaskDefinitionArn");
    const [taskRole] = rolesOf("DeployerTaskDefinitionArn");
    const statements = statementsOf(taskRole ?? "");

    expect(new Set(statements.flatMap((statement) => statement.Action))).toEqual(new Set(["sts:AssumeRole", "s3:GetObject", "s3:PutObject", "s3:ListBucket"]));
    // Exactly the two CDK roles of the target's account and region.
    expect(resourcesFor(statements, "sts:AssumeRole")).toEqual(CDK_ROLES);
    expect(resourcesFor(statements, "s3:GetObject")).toEqual([bucketObjects("deploys/*")]);
    expect(resourcesFor(statements, "s3:PutObject")).toEqual([bucketObjects("deploys/*/deploy/*")]);
    expect(resourcesFor(statements, "s3:ListBucket")).toEqual([{ "Fn::GetAtt": [artifactBucket(), "Arn"] }]);
    expect(statements.find((statement) => statement.Action.includes("s3:ListBucket"))?.Condition).toEqual({ StringLike: { "s3:prefix": ["deploys/*"] } });
    // No other task may assume them.
    for (const output of ["WorkerTaskDefinitionArn", "BuildTaskDefinitionArn", "SynthTaskDefinitionArn"]) {
      expect(JSON.stringify(policiesOf(rolesOf(output)[0] ?? "")), output).not.toContain("sts:AssumeRole");
    }
  });

  it("runs the deployer stage of the worker image, 1 vCPU and 2 GB, with the store and the target only", () => {
    const definition = taskDefinitionOf("DeployerTaskDefinitionArn");
    expect(definition).toMatchObject({ Cpu: "1024", Memory: "2048", RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" } });
    const container = onlyContainer(definition);
    expect(container["Name"]).toBe("deployer");
    expect(container["EntryPoint"]).toBeUndefined();
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    expect(Object.fromEntries(environment.map((variable) => [variable.Name, variable.Value]))).toEqual({ FACTORY_STORE_BUCKET: { Ref: artifactBucket() }, FACTORY_TARGET: "vocab" });

    const assets = dockerAssets();
    const worker = assets[imageHash(onlyContainer(taskDefinitionOf("WorkerTaskDefinitionArn")))]?.source;
    const deployer = assets[imageHash(container)]?.source;
    expect(omit(deployer ?? {}, "directory")).toEqual({ ...omit(worker ?? {}, "directory"), dockerBuildTarget: "deployer" });
  });

  it("are run by the state machine with the change id only, and never by the webhook", () => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    const definition = JSON.stringify(machine["DefinitionString"]);
    for (const [output, container] of [
      ["SynthTaskDefinitionArn", "synth"],
      ["DeployerTaskDefinitionArn", "deployer"],
    ] as const) {
      expect(definition).toContain(`\\"TaskDefinition\\":\\"${familyOf(output)}\\"`);
      expect(definition).toContain(`\\"Name\\":\\"${container}\\"`);
    }
    expect(definition).toContain(`\\"SecurityGroups\\":[\\"`);
    const [, fn] = only("AWS::Lambda::Function");
    const webhook = JSON.stringify(policiesOf(target(fn["Role"]) ?? ""));
    for (const output of ["SynthTaskDefinitionArn", "DeployerTaskDefinitionArn"]) {
      expect(webhook).not.toContain(familyOf(output));
      for (const role of rolesOf(output)) expect(webhook).not.toContain(role);
    }
  });
});

describe("factory stack: QA (add-qa-explorer)", () => {
  const QA_LOGIN = `/ceh/targets/${TARGET.name}/qa-login`;
  /** Every Allow statement's actions on the artifact bucket, by key pattern, of one role. */
  const writesOf = (role: string) => resourcesFor(statementsOf(role), "s3:PutObject").map((resource) => JSON.stringify(resource));

  it.each(AUTH_MODES)("Scenario: QA task holds only the model credential and the QA login (%s mode)", (authMode) => {
    use(authMode);
    const credential = CREDENTIALS[authMode];
    const definition = taskDefinitionOf("QaTaskDefinitionArn");
    const container = onlyContainer(definition);
    const secrets = (container["Secrets"] as { Name: string; ValueFrom: unknown }[] | undefined) ?? [];
    expect(secrets.map((secret) => secret.Name).sort()).toEqual([credential.secret, "FACTORY_QA_LOGIN"].sort());
    const valueFrom = (name: string) => JSON.stringify(secrets.find((secret) => secret.Name === name)?.ValueFrom);
    expect(valueFrom(credential.secret)).toContain(`parameter${credential.parameter}`);
    expect(valueFrom("FACTORY_QA_LOGIN")).toContain(`parameter${QA_LOGIN}`);
    const environment = (container["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    expect(Object.fromEntries(environment.map((variable) => [variable.Name, variable.Value]))).toEqual({
      FACTORY_AUTH_MODE: authMode,
      FACTORY_STORE_BUCKET: { Ref: artifactBucket() },
      FACTORY_TARGET: "vocab",
    });
    expect(JSON.stringify(definition)).not.toMatch(/FACTORY_GITHUB_APP_PRIVATE_KEY|FACTORY_LEDGER_SECRET|FACTORY_DATABASE_URL/);

    // Its task role reads only its input and writes only its output; it may assume no role.
    const [taskRole, executionRole] = rolesOf("QaTaskDefinitionArn");
    expect(statementsOf(taskRole ?? "")).toEqual([
      { Action: ["s3:GetObject"], Resource: [bucketObjects("qa/*/next.json"), bucketObjects("qa/*/*/input.json")] },
      { Action: ["s3:PutObject"], Resource: [bucketObjects("qa/*/*/output/*")] },
    ]);
    expect(resources[taskRole ?? ""]?.Properties?.["ManagedPolicyArns"]).toBeUndefined();
    // Its own roles, so none of the worker's or the build task's grants reach it.
    for (const role of [taskRole, executionRole]) {
      expect(workerRoles()).not.toContain(role);
      expect(buildRoles()).not.toContain(role);
    }
    // The execution role reads the two parameters and nothing else secret.
    const reads = statementsOf(executionRole ?? "").filter((statement) => statement.Action.some((action) => /^(ssm|secretsmanager):/.test(action)));
    const read = JSON.stringify(reads);
    expect(read).toContain(credential.parameter);
    expect(read).toContain(QA_LOGIN);
    expect(read).not.toContain(PARAMETERS.githubAppPrivateKey);
    expect(read).not.toContain("secretsmanager");
    // The build security group, which the ledger does not admit.
    expect(JSON.stringify(ingressOf(ledgerSecurityGroup()))).not.toContain(outputTarget("BuildSecurityGroupId"));
  });

  it("runs the qa stage of the worker image, 2 vCPU and 4 GB, linux/amd64, writing no core dumps", () => {
    const definition = taskDefinitionOf("QaTaskDefinitionArn");
    expect(definition).toMatchObject({ Cpu: "2048", Memory: "4096", RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" } });
    const container = onlyContainer(definition);
    expect(container["Name"]).toBe("qa");
    expect(container["EntryPoint"]).toBeUndefined();
    expect(container["Ulimits"]).toEqual([{ Name: "core", SoftLimit: 0, HardLimit: 0 }]);
    const assets = dockerAssets();
    const worker = assets[imageHash(onlyContainer(taskDefinitionOf("WorkerTaskDefinitionArn")))]?.source;
    expect(omit(assets[imageHash(container)]?.source ?? {}, "directory")).toEqual({ ...omit(worker ?? {}, "directory"), dockerBuildTarget: "qa" });
  });

  it("Scenario: Build task cannot forge a QA report", () => {
    for (const output of ["BuildTaskDefinitionArn", "SynthTaskDefinitionArn", "DeployerTaskDefinitionArn"]) {
      for (const write of writesOf(rolesOf(output)[0] ?? "")) {
        // Nothing under qa/ or qa-evidence/, and no grant on every object.
        expect(write, output).not.toMatch(/\/qa\/|\/qa-evidence\/|"\/\*"|"\*"/);
      }
    }
    const qa = writesOf(rolesOf("QaTaskDefinitionArn")[0] ?? "");
    expect(qa).toEqual([JSON.stringify(bucketObjects("qa/*/*/output/*"))]);
  });

  it("lets the worker read, write and list qa/*, and write qa-evidence/*, and tells it the distribution's URL", () => {
    const [taskRole] = rolesOf("WorkerTaskDefinitionArn");
    const statements = statementsOf(taskRole ?? "");
    expect(resourcesFor(statements, "s3:GetObject")).toContainEqual(bucketObjects("qa/*"));
    expect(resourcesFor(statements, "s3:GetObject")).not.toContainEqual(bucketObjects("qa-evidence/*"));
    expect(resourcesFor(statements, "s3:PutObject")).toEqual(expect.arrayContaining([bucketObjects("qa/*"), bucketObjects("qa-evidence/*")]));
    const list = statements.find((statement) => statement.Action.includes("s3:ListBucket"));
    expect(list?.Condition).toEqual({ StringLike: { "s3:prefix": ["work-items/*", "deploys/*", "qa/*"] } });

    const environment = (workerContainer()["Environment"] as { Name: string; Value: unknown }[] | undefined) ?? [];
    const url = JSON.stringify(environment.find((variable) => variable.Name === "FACTORY_QA_EVIDENCE_URL")?.Value);
    expect(url).toContain("https://");
    expect(url).toContain(only("AWS::CloudFront::Distribution")[0]);
  });

  it("Scenario: Distribution serves only QA evidence", () => {
    const [distributionId, distribution] = only("AWS::CloudFront::Distribution");
    const config = distribution["DistributionConfig"] as Record<string, unknown>;
    const origins = config["Origins"] as Record<string, unknown>[];
    expect(origins).toHaveLength(1);
    const [origin] = origins;
    expect(origin?.["OriginPath"]).toBe("/qa-evidence");
    expect(JSON.stringify(origin?.["DomainName"])).toContain(artifactBucket());
    const [oacId] = only("AWS::CloudFront::OriginAccessControl");
    expect(target(origin?.["OriginAccessControlId"])).toBe(oacId);
    expect(config["Logging"]).toBeUndefined();
    expect(config["Aliases"]).toBeUndefined();
    expect((config["DefaultCacheBehavior"] as Record<string, unknown>)["ViewerProtocolPolicy"]).toBe("https-only");

    // The bucket policy lets that distribution get qa-evidence/* and nothing else.
    const [policy] = props("AWS::S3::BucketPolicy");
    const statements = (policy?.["PolicyDocument"] as { Statement: Record<string, unknown>[] }).Statement;
    const cloudfront = statements.filter((statement) => JSON.stringify(statement["Principal"]).includes("cloudfront"));
    expect(cloudfront).toHaveLength(1);
    expect(cloudfront[0]).toMatchObject({ Effect: "Allow", Action: "s3:GetObject", Resource: bucketObjects("qa-evidence/*") });
    expect(JSON.stringify(cloudfront[0]?.["Condition"])).toContain(distributionId);
    expect(statements.filter((statement) => statement["Effect"] === "Allow")).toHaveLength(1);

    // The bucket keeps blocking all public access.
    expect(resources[artifactBucket()]?.Properties?.["PublicAccessBlockConfiguration"]).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
  });

  it("caches the screenshots for long", () => {
    const [, cachePolicy] = only("AWS::CloudFront::CachePolicy");
    const config = cachePolicy["CachePolicyConfig"] as Record<string, number>;
    expect(config["DefaultTTL"]).toBeGreaterThanOrEqual(30 * 24 * 3600);
  });

  it("is run by the state machine with the change id only, and never by the webhook", () => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    const definition = JSON.stringify(machine["DefinitionString"]);
    expect(definition).toContain(`\\"TaskDefinition\\":\\"${familyOf("QaTaskDefinitionArn")}\\"`);
    expect(definition).toContain(`\\"Name\\":\\"qa\\"`);
    const role = target(machine["RoleArn"]) ?? "";
    const statements = statementsOf(role);
    expect(resourcesFor(statements, "ecs:RunTask").map((resource) => JSON.stringify(resource)).filter((text) => text.includes(`:task-definition/${familyOf("QaTaskDefinitionArn")}:*`))).toHaveLength(1);
    for (const qaRole of rolesOf("QaTaskDefinitionArn")) expect(resourcesFor(statements, "iam:PassRole").map(target)).toContain(qaRole);
    const [, fn] = only("AWS::Lambda::Function");
    const webhook = JSON.stringify(policiesOf(target(fn["Role"]) ?? ""));
    expect(webhook).not.toContain(familyOf("QaTaskDefinitionArn"));
    for (const qaRole of rolesOf("QaTaskDefinitionArn")) expect(webhook).not.toContain(qaRole);
  });

  it("has a test-only boundary check: the QA task in everything but its entry point and command, never run by the state machine or the webhook", () => {
    const qa = taskDefinitionOf("QaTaskDefinitionArn");
    const check = taskDefinitionOf("QaBoundaryCheckTaskDefinitionArn");
    const { ContainerDefinitions: qaContainers, Family: qaFamily, ...qaRest } = qa;
    const { ContainerDefinitions: checkContainers, Family: checkFamily, ...checkRest } = check;
    expect(checkFamily).not.toBe(qaFamily);
    expect(checkRest).toEqual(qaRest);
    const container = onlyContainer(check);
    expect(omit(container, "EntryPoint", "Command")).toEqual(omit(onlyContainer(qa), "EntryPoint", "Command"));
    expect([qaContainers, checkContainers].every(Array.isArray)).toBe(true);
    expect(container["EntryPoint"]).toEqual(["sh", "-c"]);
    expect(String((container["Command"] as string[] | undefined)?.[0])).toContain("exit 2");

    const [, machine] = only("AWS::StepFunctions::StateMachine");
    expect(JSON.stringify(machine["DefinitionString"])).not.toContain(familyOf("QaBoundaryCheckTaskDefinitionArn"));
    const [, fn] = only("AWS::Lambda::Function");
    expect(JSON.stringify(policiesOf(target(fn["Role"]) ?? ""))).not.toContain(familyOf("QaBoundaryCheckTaskDefinitionArn"));
  });
});

describe("factory stack: acceptance and release (add-acceptance-release)", () => {
  const definitionText = (): string => {
    const [, machine] = only("AWS::StepFunctions::StateMachine");
    return JSON.stringify(machine["DefinitionString"]);
  };

  it("runs acceptance, Triage and the Release states in the state machine, and has no Done state", () => {
    const definition = definitionText();
    for (const state of ["AwaitAcceptance", "AcceptanceDecision", "Triage", "TriageExit", "AcquireRelease", "Archive", "Merge", "WaitMerge", "PrepareProd", "SynthProd", "DeployProd", "CheckProd", "Released"]) {
      expect(definition, state).toContain(`\\"${state}\\":{`);
    }
    for (const command of ["await-acceptance", "triage", "archive", "merge", "prepare-prod", "check-prod"]) expect(definition, command).toContain(`'${command}', '--issue'`);
    expect(definition).not.toContain('\\"Done\\":{');
  });

  it("deploys production with the synth and deployer task definitions the test deploy uses", () => {
    const definition = definitionText();
    for (const [state, output] of [
      ["SynthProd", "SynthTaskDefinitionArn"],
      ["DeployProd", "DeployerTaskDefinitionArn"],
    ] as const) {
      const start = definition.indexOf(`\\"${state}\\":{`);
      const end = definition.indexOf(`\\"${state}Exit\\":{`);
      expect(start, state).toBeGreaterThan(-1);
      expect(definition.slice(start, end), state).toContain(`\\"TaskDefinition\\":\\"${familyOf(output)}\\"`);
    }
  });

  it("adds no task definition, image, secret, role or policy: only the state machine's definition changes", () => {
    const count = (type: string) => ofType(type).length;
    expect(count("AWS::ECS::TaskDefinition")).toBe(8);
    expect(count("AWS::IAM::Role")).toBe(12);
    expect(count("AWS::IAM::Policy")).toBe(12);
    expect(count("AWS::SecretsManager::Secret")).toBe(1);
    expect(count("AWS::SSM::Parameter")).toBe(0);
    expect(count("AWS::Lambda::Function")).toBe(1);
    expect(count("AWS::StepFunctions::StateMachine")).toBe(1);
  });
});
