/**
 * The factory stack (add-cloud-proposal-run design), in eu-central-1. Never written by factory
 * roles (brief, section 5).
 * - network: public subnets only, in two AZs; no NAT, no private subnets, no endpoints (ADR 0008)
 * - data: the ledger on Aurora Serverless v2 with auto-pause, no public address, reachable
 *   only from the worker's security group, over TLS (ADR 0003)
 * - compute: an ECS cluster and the `factory-worker` Fargate task definition (ADR 0010), plus a
 *   test-only boundary-check task definition: the same in everything but its image, which is
 *   the worker image plus Vitest. The state machine never runs it.
 * - target (add-target-repositories, ADR 0014): the one repository the stack serves, from
 *   `targets/<name>/target.yaml`: the webhook's repository and owner, `FACTORY_TARGET` on the
 *   worker and build tasks, and the build task's image
 * - builds (add-build-loop, ADR 0011): the artifact bucket the worker and the build task share,
 *   and the build task definition from the target's build image, holding only the model
 *   credential of the deployment's auth mode (ADR 0006), with a task role limited to
 *   `work-items/*` in the bucket and a security group the ledger does not admit; and a test-only build boundary check, the build task with an `sh -c` entry point
 * - orchestration: the work item's Step Functions state machine (JSONata, from `definition()`),
 *   which runs only the worker task definition, and the webhook Lambda behind a Function URL,
 *   outside the VPC and with no access to the ledger (ADR 0002, amendment of 2026-11-06)
 * - QA (add-qa-explorer, ADR 0019): the QA task definition from the worker image's `qa` stage,
 *   holding only the model credential and the target's QA login, with a task role limited to its
 *   files under `qa/*`; and a CloudFront distribution that serves `qa-evidence/*` of the artifact
 *   bucket, and nothing else of it, through origin access control
 * - budget: a $50 monthly alarm for the whole account
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Annotations, ArnFormat, CfnOutput, Duration, Fn, IgnoreMode, RemovalPolicy, Stack, Tags, type StackProps } from "aws-cdk-lib";
import { CachePolicy, Distribution, PriceClass, ViewerProtocolPolicy } from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { CfnBudget } from "aws-cdk-lib/aws-budgets";
import { Port, SecurityGroup, SubnetType, Vpc, type ISecurityGroup, type ISubnet } from "aws-cdk-lib/aws-ec2";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import {
  Cluster,
  ContainerImage,
  type ContainerDefinitionOptions,
  CpuArchitecture,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
  Secret as EcsSecret,
  UlimitName,
} from "aws-cdk-lib/aws-ecs";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { BlockPublicAccess, Bucket, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { Architecture, FunctionUrlAuthType, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  AuroraPostgresEngineVersion,
  ClusterInstance,
  Credentials,
  DatabaseCluster,
  DatabaseClusterEngine,
  ParameterGroup,
} from "aws-cdk-lib/aws-rds";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { DefinitionBody, StateMachine } from "aws-cdk-lib/aws-stepfunctions";
import { definition } from "@ceh/factory-orchestrator/state-machine";
import { WEBHOOK_ENV } from "@ceh/factory-orchestrator/webhook-env";
import type { Target } from "@ceh/factory-target";
import { deployRoleArn, filePublishingRoleArn } from "@ceh/factory-worker/deploy";
import { assembleBuildDockerfile } from "@ceh/factory-worker/image";
import type { Construct } from "constructs";

/** The state machine's name, fixed so the worker's task role can name it before it exists. */
export const STATE_MACHINE_NAME = "factory-work-item";
/** The worker Dockerfile's test-only target: the worker image plus Vitest (ADR 0010). */
export const BOUNDARY_CHECK_TARGET = "boundary-check";
/** The worker's container in the task definition, which RunTask overrides name. */
export const WORKER_CONTAINER = "worker";
/** The build container in its task definition. */
export const BUILD_CONTAINER = "build";
/** The store prefix the build task may read and write, and everything the worker exchanges with it. */
export const WORK_ITEMS_PREFIX = "work-items/";
/** The test deploy's prefix (add-test-deploy): out of a build task's reach, so it cannot forge an assembly. */
export const DEPLOYS_PREFIX = "deploys/";
/** The synth and deployer containers in their task definitions. */
export const SYNTH_CONTAINER = "synth";
export const DEPLOYER_CONTAINER = "deployer";
/** The worker Dockerfile's stage that holds the CDK CLI (ADR 0010). */
export const DEPLOYER_TARGET = "deployer";
/** QA's files (add-qa-explorer): out of a build, synth or deployer task's reach, so none can forge a report. */
export const QA_PREFIX = "qa/";
/** The published screenshots, the only part of the bucket the distribution serves. */
export const QA_EVIDENCE_PREFIX = "qa-evidence/";
/** The QA container in its task definition, and the worker Dockerfile's stage it runs. */
export const QA_CONTAINER = "qa";
export const QA_TARGET = "qa";
/** The SecureString JSON `{ username, password }` of a target's QA user, which the owner creates. */
export function qaLoginParameter(targetName: string): string {
  return `/ceh/targets/${targetName}/qa-login`;
}
/** How long CloudFront keeps a screenshot: a published one never changes. */
const QA_EVIDENCE_TTL = Duration.days(365);
/** How long build outputs are kept (design, "Factory stack"). */
const ARTIFACT_RETENTION_DAYS = 180;

/** The SecureString parameters the owner creates with the AWS CLI; the stack only references them. */
export const PARAMETERS = {
  anthropicApiKey: "/factory/anthropic-api-key",
  claudeCodeOauthToken: "/factory/claude-code-oauth-token",
  githubAppPrivateKey: "/factory/github-app-private-key",
  githubWebhookSecret: "/factory/github-webhook-secret",
} as const;

const REPO_ROOT = resolve(import.meta.dirname, "..");
const WORKER_DOCKERFILE = "factory/worker/Dockerfile";
const WEBHOOK_ENTRY = "factory/orchestrator/src/lambda/webhook.ts";
/** The rule Step Functions manages to learn when a `.sync` ECS task stops. */
const ECS_SYNC_RULE = "StepFunctionsGetEventsForECSTaskRule";
const LEDGER_PORT = 5432;
const LEDGER_DATABASE = "factory";
const MONTHLY_BUDGET_USD = 50;

/** How the cloud's sessions authenticate (ADR 0006). One mode per deployment, from the context `factory:authMode`. */
const AUTH_MODES = ["subscription", "api-key"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

/**
 * Each mode's model credential: the container's secret, and the parameter it comes from. Only the
 * deployed mode's parameter is referenced, so no execution role can read the other's.
 */
const MODEL_CREDENTIALS = {
  subscription: { secret: "CLAUDE_CODE_OAUTH_TOKEN", constructId: "ClaudeCodeOauthToken", parameter: PARAMETERS.claudeCodeOauthToken },
  "api-key": { secret: "ANTHROPIC_API_KEY", constructId: "AnthropicApiKey", parameter: PARAMETERS.anthropicApiKey },
} as const satisfies Record<AuthMode, { secret: string; constructId: string; parameter: string }>;

/** The factory's GitHub App. The repository and the owner are the target's. */
export interface GitHubSettings {
  appId: number;
  installationId: number;
  slug: string;
}

export interface FactoryStackProps extends StackProps {
  /** The repository the stack serves: one target, until a second is designed. */
  target: Target;
  github: GitHubSettings;
  /** The auth mode every worker and build task runs its sessions in. */
  authMode: AuthMode;
  /** Where the budget alarm emails; deploy-time context, never committed. */
  budgetEmail: string;
}

/** How RunTask places a worker task: public subnets, a public IP, the worker's security group. */
export interface WorkerNetwork {
  subnets: ISubnet[];
  securityGroup: ISecurityGroup;
  assignPublicIp: boolean;
}

export class FactoryStack extends Stack {
  readonly workerNetwork: WorkerNetwork;
  readonly cluster: Cluster;
  readonly taskDefinition: FargateTaskDefinition;
  /** Test only: the worker's settings and roles with the boundary-check image. */
  readonly boundaryCheckTaskDefinition: FargateTaskDefinition;
  /** The build container's task definition, which the state machine's Build state runs. */
  readonly buildTaskDefinition: FargateTaskDefinition;
  /** Test only: the build task with an `sh -c` entry point, for the live boundary tests (add-build-loop task 4.8). */
  readonly buildBoundaryCheckTaskDefinition: FargateTaskDefinition;
  /** The synth task, which SynthTest runs: the target's build image with no secret (add-test-deploy). */
  readonly synthTaskDefinition: FargateTaskDefinition;
  /** The deployer task, which DeployTest runs: the CDK CLI, and the target's two CDK roles (add-test-deploy). */
  readonly deployerTaskDefinition: FargateTaskDefinition;
  /** The QA task, which QA runs: a browser, the model credential and the target's QA login (add-qa-explorer). */
  readonly qaTaskDefinition: FargateTaskDefinition;
  /** Test only: the QA task with an `sh -c` entry point, for the Fargate boundary check (add-qa-explorer task 9.2). */
  readonly qaBoundaryCheckTaskDefinition: FargateTaskDefinition;
  readonly artifactBucket: Bucket;
  readonly ledger: DatabaseCluster;
  readonly stateMachine: StateMachine;
  readonly webhook: NodejsFunction;

  constructor(scope: Construct, id: string, props: FactoryStackProps) {
    super(scope, id, props);
    const { target, authMode } = props;
    Tags.of(this).add("project", "ceh");

    // Network: public subnets only (ADR 0008). Two AZs, because Aurora's subnet group needs two.
    const vpc = new Vpc(this, "Vpc", {
      availabilityZones: [`${this.region}a`, `${this.region}b`],
      natGateways: 0,
      subnetConfiguration: [{ name: "public", subnetType: SubnetType.PUBLIC, cidrMask: 24 }],
      restrictDefaultSecurityGroup: false,
    });

    const workerSecurityGroup = new SecurityGroup(this, "WorkerSecurityGroup", {
      vpc,
      description: "factory-worker tasks: no inbound access",
      allowAllOutbound: true,
    });
    this.workerNetwork = { subnets: vpc.publicSubnets, securityGroup: workerSecurityGroup, assignPublicIp: true };

    // Data: the ledger, reachable only from the worker, over TLS (ADR 0003).
    const ledgerSecurityGroup = new SecurityGroup(this, "LedgerSecurityGroup", {
      vpc,
      description: "factory ledger: Postgres from the worker only",
      allowAllOutbound: false,
    });
    ledgerSecurityGroup.addIngressRule(workerSecurityGroup, Port.tcp(LEDGER_PORT), "Postgres from factory-worker tasks");

    const engine = DatabaseClusterEngine.auroraPostgres({ version: AuroraPostgresEngineVersion.VER_17_7 });
    this.ledger = new DatabaseCluster(this, "Ledger", {
      engine,
      parameterGroup: new ParameterGroup(this, "LedgerParameters", { engine, parameters: { "rds.force_ssl": "1" } }),
      writer: ClusterInstance.serverlessV2("writer", { publiclyAccessible: false }),
      serverlessV2MinCapacity: 0,
      serverlessV2MaxCapacity: 1,
      serverlessV2AutoPauseDuration: Duration.minutes(5),
      vpc,
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
      securityGroups: [ledgerSecurityGroup],
      port: LEDGER_PORT,
      credentials: Credentials.fromGeneratedSecret("factory"),
      defaultDatabaseName: LEDGER_DATABASE,
      storageEncrypted: true,
      deletionProtection: true,
      backup: { retention: Duration.days(7) },
      removalPolicy: RemovalPolicy.SNAPSHOT,
    });
    const ledgerSecret = this.ledger.secret;
    if (ledgerSecret === undefined) throw new Error("the ledger has no generated secret");

    // The artifact store between the worker and the build task (ADR 0003, amendment of add-build-loop).
    this.artifactBucket = new Bucket(this, "Artifacts", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: BucketEncryption.S3_MANAGED,
      versioned: false,
      lifecycleRules: [{ expiration: Duration.days(ARTIFACT_RETENTION_DAYS) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const workItemObjects = this.artifactBucket.arnForObjects(`${WORK_ITEMS_PREFIX}*`);
    const deployObjects = (pattern: string) => this.artifactBucket.arnForObjects(`${DEPLOYS_PREFIX}${pattern}`);
    const qaObjects = (pattern: string) => this.artifactBucket.arnForObjects(`${QA_PREFIX}${pattern}`);

    // The published QA screenshots (add-qa-explorer): CloudFront on the default *.cloudfront.net
    // domain, with origin access control, serving qa-evidence/* only. CDK's own grant would cover
    // every object, so the origin is given the bucket as a reference it cannot change, and the one
    // statement below grants the distribution qa-evidence/* alone. The bucket keeps blocking public access.
    const evidenceOrigin = S3BucketOrigin.withOriginAccessControl(
      Bucket.fromBucketAttributes(this, "QaEvidenceBucket", { bucketArn: this.artifactBucket.bucketArn, bucketRegionalDomainName: this.artifactBucket.bucketRegionalDomainName }),
      { originPath: `/${QA_EVIDENCE_PREFIX.slice(0, -1)}` },
    );
    const evidence = new Distribution(this, "QaEvidence", {
      comment: "factory QA screenshots: qa-evidence/* of the artifact bucket",
      defaultBehavior: {
        origin: evidenceOrigin,
        viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
        cachePolicy: new CachePolicy(this, "QaEvidenceCache", { defaultTtl: QA_EVIDENCE_TTL, minTtl: QA_EVIDENCE_TTL, maxTtl: QA_EVIDENCE_TTL }),
      },
      priceClass: PriceClass.PRICE_CLASS_100,
      enableLogging: false,
    });
    Annotations.of(evidence).acknowledgeWarning("@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac", "the bucket policy below grants qa-evidence/* only");
    this.artifactBucket.addToResourcePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        principals: [new ServicePrincipal("cloudfront.amazonaws.com")],
        actions: ["s3:GetObject"],
        resources: [this.artifactBucket.arnForObjects(`${QA_EVIDENCE_PREFIX}*`)],
        conditions: { StringEquals: { "AWS:SourceArn": this.formatArn({ service: "cloudfront", region: "", resource: "distribution", resourceName: evidence.distributionId }) } },
      }),
    );

    // Compute: the worker (ADR 0010).
    this.cluster = new Cluster(this, "Cluster", { vpc });
    const logGroup = new LogGroup(this, "WorkerLogs", { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY });

    const taskSize = {
      cpu: 1024,
      memoryLimitMiB: 2048,
      runtimePlatform: { cpuArchitecture: CpuArchitecture.X86_64, operatingSystemFamily: OperatingSystemFamily.LINUX },
    };
    this.taskDefinition = new FargateTaskDefinition(this, "Worker", taskSize);
    // The worker reports to its own state machine's tasks, and nothing else.
    const stateMachineArn = this.formatArn({
      service: "states",
      resource: "stateMachine",
      resourceName: STATE_MACHINE_NAME,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    this.taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({ actions: ["states:SendTaskFailure", "states:SendTaskSuccess"], resources: [stateMachineArn] }),
    );
    // `/resume` starts an execution of it, and `/abort` (or a closed issue) stops one of its
    // executions and the ECS task that execution runs (add-work-item-resume). IAM cannot narrow
    // StopTask to one execution's task: the worker stops only the task it read from that
    // execution's history, in the factory's cluster.
    this.taskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["states:StartExecution"], resources: [stateMachineArn] }));
    this.taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({
        actions: ["states:StopExecution", "states:DescribeExecution", "states:GetExecutionHistory"],
        resources: [this.formatArn({ service: "states", resource: "execution", resourceName: `${STATE_MACHINE_NAME}:*`, arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
      }),
    );
    this.taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({ actions: ["ecs:StopTask"], resources: [this.formatArn({ service: "ecs", resource: "task", resourceName: `${this.cluster.clusterName}/*` })] }),
    );
    // The worker reads and writes build inputs and outputs. ListBucket on the prefix, so a missing
    // key is a 404 rather than a 403: `step` asks whether an outcome exists.
    // The same for the test deploy's files (add-test-deploy): CheckTest asks whether an outcome exists.
    // And QA's (add-qa-explorer): CheckQA asks whether an outcome exists, and publishes screenshots to qa-evidence/*, which it never reads.
    this.taskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:GetObject", "s3:PutObject"], resources: [workItemObjects, deployObjects("*"), qaObjects("*")] }));
    this.taskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:PutObject"], resources: [this.artifactBucket.arnForObjects(`${QA_EVIDENCE_PREFIX}*`)] }));
    this.taskDefinition.addToTaskRolePolicy(
      new PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [this.artifactBucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [`${WORK_ITEMS_PREFIX}*`, `${DEPLOYS_PREFIX}*`, `${QA_PREFIX}*`] } },
      }),
    );

    const parameter = (constructId: string, parameterName: string) =>
      StringParameter.fromSecureStringParameterAttributes(this, constructId, { parameterName });

    // Every image from one staged context; the check is a stage on top of the worker. The
    // target's build image is the worker Dockerfile with the target's assembled after it
    // (ADR 0010): under the allowlist's leading `*` CDK's own include of the Dockerfile does not
    // reach a file in a folder, so the assembled file is let in by name.
    const allowlist = dockerignore(resolve(REPO_ROOT, `${WORKER_DOCKERFILE}.dockerignore`));
    const image = (constructId: string, stage?: string, file: string = WORKER_DOCKERFILE) =>
      ContainerImage.fromDockerImageAsset(
        new DockerImageAsset(this, constructId, {
          directory: REPO_ROOT,
          file,
          platform: Platform.LINUX_AMD64,
          ...(stage === undefined ? {} : { target: stage }),
          // Stage only what the image's own allowlist lets in, so `.env*` never reaches cdk.out.
          exclude: file === WORKER_DOCKERFILE ? allowlist : [...allowlist, `!${file}`],
          ignoreMode: IgnoreMode.DOCKER,
        }),
      );
    const targetBuild = assembleBuildDockerfile(target.name);

    const credential = MODEL_CREDENTIALS[authMode];
    const modelSecret = { [credential.secret]: EcsSecret.fromSsmParameter(parameter(credential.constructId, credential.parameter)) };
    const container: Omit<ContainerDefinitionOptions, "image"> = {
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "worker" }),
      environment: {
        FACTORY_AUTH_MODE: authMode,
        FACTORY_STORE_BUCKET: this.artifactBucket.bucketName,
        // The repository, its owner and its paths come from the target's config in the image.
        FACTORY_TARGET: target.name,
        FACTORY_GITHUB_APP_ID: String(props.github.appId),
        FACTORY_GITHUB_APP_INSTALLATION_ID: String(props.github.installationId),
        FACTORY_GITHUB_APP_SLUG: props.github.slug,
        // The state machine a `/resume` starts; its ARN from its name, so no dependency cycle.
        FACTORY_STATE_MACHINE_ARN: stateMachineArn,
        // Where CheckQA's published screenshots are served (add-qa-explorer).
        FACTORY_QA_EVIDENCE_URL: `https://${evidence.distributionDomainName}`,
      },
      // Secrets only through `secrets`, injected by ECS at start (ADR 0009).
      secrets: {
        ...modelSecret,
        FACTORY_GITHUB_APP_PRIVATE_KEY: EcsSecret.fromSsmParameter(parameter("GitHubAppPrivateKey", PARAMETERS.githubAppPrivateKey)),
        FACTORY_LEDGER_SECRET: EcsSecret.fromSecretsManager(ledgerSecret),
      },
    };
    this.taskDefinition.addContainer(WORKER_CONTAINER, { ...container, image: image("WorkerImage") });

    // The boundary check runs as the worker does: the same roles, so the same permissions.
    this.boundaryCheckTaskDefinition = new FargateTaskDefinition(this, "BoundaryCheck", {
      ...taskSize,
      taskRole: this.taskDefinition.taskRole,
      executionRole: this.taskDefinition.obtainExecutionRole(),
    });
    this.boundaryCheckTaskDefinition.addContainer(WORKER_CONTAINER, { ...container, image: image("BoundaryCheckImage", BOUNDARY_CHECK_TARGET) });

    // The build container (ADR 0011): only the model credential, only work-items/* in the bucket, and a
    // security group the ledger does not admit. Its own roles, so none of the worker's grants reach it.
    const buildSecurityGroup = new SecurityGroup(this, "BuildSecurityGroup", {
      vpc,
      description: "factory build tasks: no inbound access, and no access to the ledger",
      allowAllOutbound: true,
    });
    // 8 GB with a fixed 4 GB Node heap, and no core dumps (add-build-loop, "Build tasks have room
    // for their checks"): typed lint ran out of Node's estimated heap at 4 GB, and the abort left
    // gigabyte core dumps in the clone.
    const buildSize = { cpu: 2048, memoryLimitMiB: 8192, ephemeralStorageGiB: 30, runtimePlatform: taskSize.runtimePlatform };
    this.buildTaskDefinition = new FargateTaskDefinition(this, "Build", buildSize);
    this.buildTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:GetObject", "s3:PutObject"], resources: [workItemObjects] }));
    const buildContainer: ContainerDefinitionOptions = {
      image: image("BuildImage", targetBuild.stage, targetBuild.file),
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "build" }),
      environment: { FACTORY_AUTH_MODE: authMode, FACTORY_STORE_BUCKET: this.artifactBucket.bucketName, FACTORY_TARGET: target.name, NODE_OPTIONS: "--max-old-space-size=4096" },
      secrets: modelSecret,
      ulimits: [{ name: UlimitName.CORE, softLimit: 0, hardLimit: 0 }],
    };
    this.buildTaskDefinition.addContainer(BUILD_CONTAINER, buildContainer);

    // The build boundary check (test only; owner decision, 2026-11-13): the build task in
    // everything but its entry point, since ECS overrides a command but never an entry point. The
    // same roles and image, so the same permissions and code. The state machine never runs it.
    this.buildBoundaryCheckTaskDefinition = new FargateTaskDefinition(this, "BuildBoundaryCheck", {
      ...buildSize,
      taskRole: this.buildTaskDefinition.taskRole,
      executionRole: this.buildTaskDefinition.obtainExecutionRole(),
    });
    this.buildBoundaryCheckTaskDefinition.addContainer(BUILD_CONTAINER, {
      ...buildContainer,
      entryPoint: ["sh", "-c"],
      // Without a command override it refuses to run.
      command: ["echo 'build boundary check: pass the script to run as the command' >&2; exit 2"],
    });

    // The test deploy (add-test-deploy, ADR 0018). Synth runs the target's synth command, which
    // runs agent-written code, in the target's build image: no secret, not even a model credential,
    // and a role that only reads the deploy's input and writes its synth outputs.
    this.synthTaskDefinition = new FargateTaskDefinition(this, "Synth", buildSize);
    this.synthTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [deployObjects("*/next.json"), deployObjects("*/input.json")] }));
    this.synthTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:PutObject"], resources: [deployObjects("*/synth/*")] }));
    this.synthTaskDefinition.addContainer(SYNTH_CONTAINER, {
      image: buildContainer.image,
      entryPoint: ["node", "/app/factory/worker/src/synth-main.ts"],
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "synth" }),
      environment: { FACTORY_STORE_BUCKET: this.artifactBucket.bucketName, FACTORY_TARGET: target.name, NODE_OPTIONS: "--max-old-space-size=4096" },
      ulimits: [{ name: UlimitName.CORE, softLimit: 0, hardLimit: 0 }],
    });

    // The deployer runs none of the target's code: it checks the assembly, then the pinned CDK CLI
    // deploys it through the target's CDK roles, the only roles it may assume. No secret.
    const { account, region } = target.environments;
    this.deployerTaskDefinition = new FargateTaskDefinition(this, "Deployer", taskSize);
    this.deployerTaskDefinition.addToTaskRolePolicy(
      new PolicyStatement({ actions: ["sts:AssumeRole"], resources: [deployRoleArn(account, region), filePublishingRoleArn(account, region)] }),
    );
    this.deployerTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [deployObjects("*")] }));
    this.deployerTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:PutObject"], resources: [deployObjects("*/deploy/*")] }));
    this.deployerTaskDefinition.addToTaskRolePolicy(
      new PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [this.artifactBucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [`${DEPLOYS_PREFIX}*`] } },
      }),
    );
    this.deployerTaskDefinition.addContainer(DEPLOYER_CONTAINER, {
      image: image("DeployerImage", DEPLOYER_TARGET),
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "deployer" }),
      environment: { FACTORY_STORE_BUCKET: this.artifactBucket.bucketName, FACTORY_TARGET: target.name },
    });

    // QA (add-qa-explorer, ADR 0019): the qa stage of the worker image, with a browser, in the
    // build security group. Only the model credential and the QA login, and a role that only reads
    // its input and writes its output under qa/*.
    this.qaTaskDefinition = new FargateTaskDefinition(this, "Qa", { cpu: 2048, memoryLimitMiB: 4096, runtimePlatform: taskSize.runtimePlatform });
    this.qaTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [qaObjects("*/next.json"), qaObjects("*/*/input.json")] }));
    this.qaTaskDefinition.addToTaskRolePolicy(new PolicyStatement({ actions: ["s3:PutObject"], resources: [qaObjects("*/*/output/*")] }));
    const qaContainer: ContainerDefinitionOptions = {
      image: image("QaImage", QA_TARGET),
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "qa" }),
      environment: { FACTORY_AUTH_MODE: authMode, FACTORY_STORE_BUCKET: this.artifactBucket.bucketName, FACTORY_TARGET: target.name },
      secrets: { ...modelSecret, FACTORY_QA_LOGIN: EcsSecret.fromSsmParameter(parameter("QaLogin", qaLoginParameter(target.name))) },
      ulimits: [{ name: UlimitName.CORE, softLimit: 0, hardLimit: 0 }],
    };
    this.qaTaskDefinition.addContainer(QA_CONTAINER, qaContainer);

    // The QA boundary check (test only; owner decision, 2026-12-07): the QA task in everything
    // but its entry point, as the build boundary check is the build task's, since ECS overrides a
    // command but never an entry point. The state machine and the webhook never run it.
    this.qaBoundaryCheckTaskDefinition = new FargateTaskDefinition(this, "QaBoundaryCheck", {
      cpu: 2048,
      memoryLimitMiB: 4096,
      runtimePlatform: taskSize.runtimePlatform,
      taskRole: this.qaTaskDefinition.taskRole,
      executionRole: this.qaTaskDefinition.obtainExecutionRole(),
    });
    this.qaBoundaryCheckTaskDefinition.addContainer(QA_CONTAINER, {
      ...qaContainer,
      entryPoint: ["sh", "-c"],
      // Without a command override it refuses to run.
      command: ["echo 'QA boundary check: pass the script to run as the command' >&2; exit 2"],
    });

    // Orchestration: the work item's state machine, which runs the worker, build, synth, deployer and QA tasks and nothing else (ADR 0002).
    const workerRoleArns = [this.taskDefinition.taskRole.roleArn, this.taskDefinition.obtainExecutionRole().roleArn];
    const buildRoleArns = [this.buildTaskDefinition.taskRole.roleArn, this.buildTaskDefinition.obtainExecutionRole().roleArn];
    const deployRoleArns = [this.synthTaskDefinition, this.deployerTaskDefinition, this.qaTaskDefinition].flatMap((task) => [task.taskRole.roleArn, task.obtainExecutionRole().roleArn]);
    const familyArn = (task: FargateTaskDefinition) => this.formatArn({ service: "ecs", resource: "task-definition", resourceName: `${task.family}:*` });
    const inCluster = { ArnEquals: { "ecs:cluster": this.cluster.clusterArn } };
    // States and `/approve` run the worker's family, which ECS resolves to its latest revision.
    // An execution keeps the definition it started with, and a deploy that changes the image
    // deregisters the old revision, so naming a revision would break a paused execution
    // (exit run 2, 2026-11-08). The policies allow the family at any revision, and nothing else.
    const workerFamilyArn = this.formatArn({ service: "ecs", resource: "task-definition", resourceName: `${this.taskDefinition.family}:*` });
    const stateMachineRole = new Role(this, "StateMachineRole", { assumedBy: new ServicePrincipal("states.amazonaws.com") });
    const buildFamilyArn = this.formatArn({ service: "ecs", resource: "task-definition", resourceName: `${this.buildTaskDefinition.family}:*` });
    stateMachineRole.addToPolicy(new PolicyStatement({ actions: ["ecs:RunTask"], resources: [workerFamilyArn], conditions: inCluster }));
    stateMachineRole.addToPolicy(new PolicyStatement({ actions: ["ecs:RunTask"], resources: [buildFamilyArn], conditions: inCluster }));
    stateMachineRole.addToPolicy(new PolicyStatement({ actions: ["ecs:RunTask"], resources: [familyArn(this.synthTaskDefinition)], conditions: inCluster }));
    stateMachineRole.addToPolicy(new PolicyStatement({ actions: ["ecs:RunTask"], resources: [familyArn(this.deployerTaskDefinition)], conditions: inCluster }));
    stateMachineRole.addToPolicy(new PolicyStatement({ actions: ["ecs:RunTask"], resources: [familyArn(this.qaTaskDefinition)], conditions: inCluster }));
    stateMachineRole.addToPolicy(
      new PolicyStatement({
        actions: ["ecs:StopTask", "ecs:DescribeTasks"],
        resources: [this.formatArn({ service: "ecs", resource: "task", resourceName: `${this.cluster.clusterName}/*` })],
      }),
    );
    stateMachineRole.addToPolicy(new PolicyStatement({ actions: ["iam:PassRole"], resources: [...workerRoleArns, ...buildRoleArns, ...deployRoleArns] }));
    stateMachineRole.addToPolicy(
      new PolicyStatement({
        actions: ["events:PutTargets", "events:PutRule", "events:DescribeRule"],
        resources: [this.formatArn({ service: "events", resource: "rule", resourceName: ECS_SYNC_RULE })],
      }),
    );
    const workerTask = {
      cluster: this.cluster.clusterArn,
      taskDefinition: this.taskDefinition.family,
      subnets: vpc.publicSubnets.map((subnet) => subnet.subnetId),
      securityGroup: workerSecurityGroup.securityGroupId,
      container: WORKER_CONTAINER,
      build: { taskDefinition: this.buildTaskDefinition.family, securityGroup: buildSecurityGroup.securityGroupId, container: BUILD_CONTAINER },
      synth: { taskDefinition: this.synthTaskDefinition.family, securityGroup: buildSecurityGroup.securityGroupId, container: SYNTH_CONTAINER },
      deployer: { taskDefinition: this.deployerTaskDefinition.family, securityGroup: buildSecurityGroup.securityGroupId, container: DEPLOYER_CONTAINER },
      qa: { taskDefinition: this.qaTaskDefinition.family, securityGroup: buildSecurityGroup.securityGroupId, container: QA_CONTAINER },
    };
    this.stateMachine = new StateMachine(this, "StateMachine", {
      stateMachineName: STATE_MACHINE_NAME,
      definitionBody: DefinitionBody.fromString(this.toJsonString(definition(workerTask))),
      role: stateMachineRole,
    });

    // The webhook: outside the VPC, no ledger; it starts executions and `command` tasks only (ADR 0015).
    this.webhook = new NodejsFunction(this, "Webhook", {
      entry: resolve(REPO_ROOT, WEBHOOK_ENTRY),
      handler: "handler",
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      // GitHub waits 10 seconds for an answer.
      timeout: Duration.seconds(10),
      logGroup: new LogGroup(this, "WebhookLogs", { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
      projectRoot: REPO_ROOT,
      depsLockFilePath: resolve(REPO_ROOT, "pnpm-lock.yaml"),
      // The pinned AWS SDK clients go into the bundle, not the runtime's own.
      bundling: { externalModules: [], minify: true, target: "node24" },
      environment: {
        [WEBHOOK_ENV.stateMachineArn]: this.stateMachine.stateMachineArn,
        [WEBHOOK_ENV.repository]: target.repository,
        [WEBHOOK_ENV.owner]: target.owner,
        [WEBHOOK_ENV.cluster]: workerTask.cluster,
        [WEBHOOK_ENV.taskDefinition]: workerTask.taskDefinition,
        [WEBHOOK_ENV.subnets]: Fn.join(",", workerTask.subnets),
        [WEBHOOK_ENV.securityGroup]: workerTask.securityGroup,
        [WEBHOOK_ENV.container]: WORKER_CONTAINER,
        [WEBHOOK_ENV.secretParameter]: PARAMETERS.githubWebhookSecret,
      },
    });
    this.webhook.addToRolePolicy(new PolicyStatement({ actions: ["states:StartExecution"], resources: [this.stateMachine.stateMachineArn] }));
    this.webhook.addToRolePolicy(new PolicyStatement({ actions: ["ecs:RunTask"], resources: [workerFamilyArn], conditions: inCluster }));
    this.webhook.addToRolePolicy(new PolicyStatement({ actions: ["iam:PassRole"], resources: workerRoleArns }));
    this.webhook.addToRolePolicy(
      new PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [this.formatArn({ service: "ssm", resource: "parameter", resourceName: PARAMETERS.githubWebhookSecret.slice(1) })],
      }),
    );
    // The signature is checked in code (design, "Webhook Lambda").
    const webhookUrl = this.webhook.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });

    // Budget: the whole account, which the factory shares (owner decision, 2026-11-02).
    const subscribers = [{ subscriptionType: "EMAIL", address: props.budgetEmail }];
    new CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetName: "account-monthly",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: MONTHLY_BUDGET_USD, unit: "USD" },
      },
      notificationsWithSubscribers: [
        {
          notification: { notificationType: "ACTUAL", comparisonOperator: "GREATER_THAN", threshold: 80, thresholdType: "PERCENTAGE" },
          subscribers,
        },
        {
          notification: { notificationType: "FORECASTED", comparisonOperator: "GREATER_THAN", threshold: 100, thresholdType: "PERCENTAGE" },
          subscribers,
        },
      ],
    });

    // What a one-off RunTask needs (the cloud tests), and the webhook's address for the App's settings.
    new CfnOutput(this, "ClusterArn", { value: this.cluster.clusterArn });
    new CfnOutput(this, "WorkerTaskDefinitionArn", { value: this.taskDefinition.taskDefinitionArn });
    new CfnOutput(this, "BoundaryCheckTaskDefinitionArn", { value: this.boundaryCheckTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "WorkerContainerName", { value: WORKER_CONTAINER });
    new CfnOutput(this, "BuildTaskDefinitionArn", { value: this.buildTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "BuildBoundaryCheckTaskDefinitionArn", { value: this.buildBoundaryCheckTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "BuildContainerName", { value: BUILD_CONTAINER });
    new CfnOutput(this, "SynthTaskDefinitionArn", { value: this.synthTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "DeployerTaskDefinitionArn", { value: this.deployerTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "QaTaskDefinitionArn", { value: this.qaTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "QaBoundaryCheckTaskDefinitionArn", { value: this.qaBoundaryCheckTaskDefinition.taskDefinitionArn });
    new CfnOutput(this, "QaContainerName", { value: QA_CONTAINER });
    new CfnOutput(this, "QaEvidenceUrl", { value: `https://${evidence.distributionDomainName}` });
    new CfnOutput(this, "BuildSecurityGroupId", { value: buildSecurityGroup.securityGroupId });
    new CfnOutput(this, "ArtifactBucketName", { value: this.artifactBucket.bucketName });
    new CfnOutput(this, "WorkerSubnetIds", { value: Fn.join(",", vpc.publicSubnets.map((subnet) => subnet.subnetId)) });
    new CfnOutput(this, "WorkerSecurityGroupId", { value: workerSecurityGroup.securityGroupId });
    new CfnOutput(this, "WorkerLogGroupName", { value: logGroup.logGroupName });
    new CfnOutput(this, "StateMachineArn", { value: this.stateMachine.stateMachineArn });
    new CfnOutput(this, "WebhookUrl", { value: webhookUrl.url });
  }
}

/** The patterns of a .dockerignore file, without comments and blank lines. */
function dockerignore(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** The stack's settings from the app's context (cdk.json, and `-c budgetEmail=…` at deploy). The repository and the owner are the target's. */
export function factoryContext(scope: Construct): Pick<FactoryStackProps, "github" | "authMode" | "budgetEmail"> {
  const get = (key: string): unknown => scope.node.tryGetContext(key);
  const text = (key: string): string => {
    const value = get(key);
    if (typeof value !== "string" || value.trim() === "") throw new Error(`context ${key} is not set`);
    return value;
  };
  const integer = (key: string): number => {
    const value = Number(get(key));
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`context ${key} must be a positive integer`);
    return value;
  };
  // No default: a typo must never choose how runs are billed.
  const authMode = AUTH_MODES.find((mode) => mode === get("factory:authMode"));
  if (authMode === undefined) throw new Error(`context factory:authMode must be ${AUTH_MODES.join(" or ")}`);
  const budgetEmail = get("budgetEmail");
  if (typeof budgetEmail !== "string" || !/^[^@\s]+@[^@\s]+$/.test(budgetEmail)) {
    throw new Error("context budgetEmail is not set: pass -c budgetEmail=<address> to cdk");
  }
  return {
    github: {
      appId: integer("factory:githubAppId"),
      installationId: integer("factory:githubAppInstallationId"),
      slug: text("factory:githubAppSlug"),
    },
    authMode,
    budgetEmail,
  };
}
