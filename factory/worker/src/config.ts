/**
 * The worker's command line and its configuration from the environment. The environment is
 * set by the task definition (`add-cloud-proposal-run`); some of it is secret, so errors name
 * a variable and never its value.
 */
import { parseArgs } from "node:util";
import type pg from "pg";
import { connectionFromSecret, DATABASE_URL_VAR, LEDGER_SECRET_VAR } from "@ceh/factory-ledger";
import { ESCALATION_REASONS, type EscalationReason } from "@ceh/factory-orchestrator";
import { loadTarget, repositoryParts, TargetConfigError, type Target } from "@ceh/factory-target";

/**
 * The states this worker runs: one per state machine state (add-cloud-proposal-run, add-build-loop,
 * add-test-deploy, add-qa-explorer), and `command`, which the webhook starts for an owner command (add-owner-commands).
 */
export const WORKER_STATES = ["intake", "proposal", "await-approval", "command", "approved", "design", "plan", "step", "review", "open-pr", "acquire-test", "prepare-test", "check-test", "check-qa", "await-acceptance", "triage", "archive", "merge", "prepare-prod", "check-prod", "escalate"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export const USAGE = [
  "Usage: factory-worker <state> --issue <n> [options]",
  "  intake --issue <n> [--execution <arn>]",
  "  intake --issue <n> --resume --execution <arn>   (the task token in FACTORY_TASK_TOKEN)",
  "  proposal --issue <n>",
  "  await-approval --issue <n> [--kind proposal|design]   (the task token in FACTORY_TASK_TOKEN)",
  "  command --issue <n> --comment <id>",
  "  command --issue <n> --closed",
  "  command --pull-request <n>",
  "  approved --issue <n>",
  "  design --issue <n>",
  "  plan --issue <n>                    (the task token in FACTORY_TASK_TOKEN)",
  "  step --issue <n> --task <id>",
  "  review --issue <n>                  (the task token in FACTORY_TASK_TOKEN)",
  "  open-pr --issue <n>",
  "  acquire-test --issue <n>            (the task token in FACTORY_TASK_TOKEN)",
  "  prepare-test --issue <n>",
  "  archive --issue <n>",
  "  merge --issue <n>",
  "  prepare-prod --issue <n>",
  "  check-prod --issue <n>",
  "  check-test --issue <n>",
  "  check-qa --issue <n>                (the task token in FACTORY_TASK_TOKEN)",
  "  await-acceptance --issue <n>        (the task token in FACTORY_TASK_TOKEN)",
  "  triage --issue <n>                  (the task token in FACTORY_TASK_TOKEN)",
  `  escalate --issue <n> --reason <${ESCALATION_REASONS.join("|")}>`,
  "",
].join("\n");

/** The options each state takes besides `--issue`, and whether it needs them. */
const OPTIONS: Record<WorkerState, Partial<Record<OptionName, "optional" | "required">>> = {
  intake: { execution: "optional", resume: "optional" },
  proposal: {},
  "await-approval": { kind: "optional" },
  // Exactly one of the two: an owner's comment, or the issue was closed.
  // Exactly one of the three: an owner's comment, the issue was closed, or a pull request was closed.
  command: { comment: "optional", closed: "optional", "pull-request": "optional" },
  approved: {},
  design: {},
  plan: {},
  step: { task: "required" },
  review: {},
  "open-pr": {},
  "acquire-test": {},
  "prepare-test": {},
  archive: {},
  merge: {},
  "prepare-prod": {},
  "check-prod": {},
  "check-test": {},
  "check-qa": {},
  "await-acceptance": {},
  triage: {},
  escalate: { reason: "required" },
};
type OptionName = "execution" | "comment" | "reason" | "task" | "kind" | "closed" | "resume" | "pull-request";
const OPTION_NAMES: readonly OptionName[] = ["execution", "comment", "reason", "task", "kind", "closed", "resume", "pull-request"];

/** The approvals `await-approval` opens. */
export const APPROVAL_KINDS = ["proposal", "design"] as const;

const EXECUTION_ARN = /^arn:aws[a-z-]*:states:[a-z0-9-]+:[0-9]{12}:execution:[A-Za-z0-9_-]+:[A-Za-z0-9_-]{1,80}$/;
/** A GitHub comment id: a positive integer. */
const COMMENT_ID = /^[1-9][0-9]{0,15}$/;
/** A plan's task id, as the plan result schema has it: 1.1, 2.3.1. */
const TASK_ID = /^\d{1,4}(\.\d{1,4}){1,4}$/;

export interface WorkerArgs {
  state: WorkerState;
  /** The issue; 0 for `command --pull-request`, which names none: the task finds it by the pull request. */
  issueNumber: number;
  /** intake: the execution running it. */
  executionArn?: string;
  /** command: the id of the owner's comment; the task reads its text through the Forge. */
  commentId?: number;
  /** escalate: why, as a fixed code. */
  reason?: EscalationReason;
  /** step: the task's id in the plan. */
  taskId?: string;
  /** await-approval: which approval it opens; defaults to `proposal`. */
  kind?: (typeof APPROVAL_KINDS)[number];
  /** command: the issue was closed; there is no comment (add-work-item-resume). */
  closed?: boolean;
  /** intake: Adopt, for an execution a `/resume` started (add-work-item-resume). */
  resume?: boolean;
  /** command: a pull request was closed, merged or not (add-acceptance-release); there is no issue or comment. */
  pullRequest?: number;
}

export type ParsedArgs = ({ ok: true } & WorkerArgs) | { ok: false; message: string };

/** Reads `<state> --issue <n>` and the state's options, or `command --pull-request <n>`; never throws. */
export function parseWorkerArgs(argv: string[]): ParsedArgs {
  let positionals: string[];
  let values: Partial<Record<"issue" | Exclude<OptionName, "closed" | "resume">, string | undefined>> & { closed?: boolean; resume?: boolean };
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        issue: { type: "string" },
        execution: { type: "string" },
        comment: { type: "string" },
        reason: { type: "string" },
        task: { type: "string" },
        kind: { type: "string" },
        closed: { type: "boolean" },
        resume: { type: "boolean" },
        "pull-request": { type: "string" },
      },
    });
    positionals = parsed.positionals;
    values = parsed.values;
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const [state, ...rest] = positionals;
  if (state === undefined) return { ok: false, message: "no state given" };
  if (rest.length > 0) return { ok: false, message: `unexpected argument ${rest[0] ?? ""}` };
  if (!isWorkerState(state)) return { ok: false, message: `unknown state ${state} (known: ${WORKER_STATES.join(", ")})` };
  const { issue } = values;
  const pullRequest = values["pull-request"];
  if (pullRequest !== undefined) {
    if (state !== "command") return { ok: false, message: `${state} takes no --pull-request` };
    if (issue !== undefined || values.comment !== undefined || values.closed === true) return { ok: false, message: "command --pull-request takes no --issue, --comment or --closed" };
    if (!/^[1-9][0-9]*$/.test(pullRequest) || !Number.isSafeInteger(Number(pullRequest))) return { ok: false, message: "--pull-request must be a pull request number" };
    return { ok: true, state, issueNumber: 0, pullRequest: Number(pullRequest) };
  }
  const issueNumber = Number(issue);
  if (issue === undefined || !/^[1-9][0-9]*$/.test(issue) || !Number.isSafeInteger(issueNumber)) {
    return { ok: false, message: "--issue must be an issue number" };
  }

  const options = OPTIONS[state];
  for (const name of OPTION_NAMES) {
    if (values[name] !== undefined && options[name] === undefined) return { ok: false, message: `${state} takes no --${name}` };
    if (values[name] === undefined && options[name] === "required") return { ok: false, message: `${state} needs --${name}` };
  }
  const { execution, comment, reason, task, kind, closed, resume } = values;
  if (state === "command" && (comment === undefined) === (closed !== true)) return { ok: false, message: "command needs either --comment or --closed" };
  if (resume === true && execution === undefined) return { ok: false, message: "intake --resume needs --execution" };
  if (execution !== undefined && !EXECUTION_ARN.test(execution)) return { ok: false, message: "--execution must be a Step Functions execution ARN" };
  if (comment !== undefined && (!COMMENT_ID.test(comment) || !Number.isSafeInteger(Number(comment)))) return { ok: false, message: "--comment must be a comment id" };
  if (reason !== undefined && !isEscalationReason(reason)) return { ok: false, message: `--reason must be one of ${ESCALATION_REASONS.join(", ")}` };
  if (task !== undefined && !TASK_ID.test(task)) return { ok: false, message: "--task must be a task id such as 1.1" };
  if (kind !== undefined && !isApprovalKind(kind)) return { ok: false, message: `--kind must be one of ${APPROVAL_KINDS.join(", ")}` };

  return {
    ok: true,
    state,
    issueNumber,
    ...(execution === undefined ? {} : { executionArn: execution }),
    ...(comment === undefined ? {} : { commentId: Number(comment) }),
    ...(reason === undefined ? {} : { reason }),
    ...(task === undefined ? {} : { taskId: task }),
    ...(kind === undefined ? {} : { kind }),
    ...(closed === true ? { closed: true } : {}),
    ...(resume === true ? { resume: true } : {}),
  };
}

function isApprovalKind(value: string): value is (typeof APPROVAL_KINDS)[number] {
  return (APPROVAL_KINDS as readonly string[]).includes(value);
}

function isWorkerState(value: string): value is WorkerState {
  return (WORKER_STATES as readonly string[]).includes(value);
}

function isEscalationReason(value: string): value is EscalationReason {
  return (ESCALATION_REASONS as readonly string[]).includes(value);
}

export const ENV = {
  /** The task token of AwaitApproval and Plan, set by the state machine as an environment override. */
  taskToken: "FACTORY_TASK_TOKEN",
  /** The artifact bucket the worker and the build task share. */
  storeBucket: "FACTORY_STORE_BUCKET",
  /** The name of the target this worker serves: a folder under `targets/` in the image. */
  target: "FACTORY_TARGET",
  appId: "FACTORY_GITHUB_APP_ID",
  installationId: "FACTORY_GITHUB_APP_INSTALLATION_ID",
  slug: "FACTORY_GITHUB_APP_SLUG",
  privateKey: "FACTORY_GITHUB_APP_PRIVATE_KEY",
  /** The CloudFront distribution that serves the published QA screenshots (add-qa-explorer). */
  qaEvidenceUrl: "FACTORY_QA_EVIDENCE_URL",
} as const;

export interface WorkerConfig {
  /**
   * The ledger's connection: in the cloud from the RDS secret ECS injects as
   * FACTORY_LEDGER_SECRET, over TLS verified against the RDS CA; locally and in the Docker
   * tests from FACTORY_DATABASE_URL. The secret wins when both are set.
   */
  ledger: pg.PoolConfig;
  /** The target named by FACTORY_TARGET, from its config in the image. */
  target: Target;
  /** The owner and name of the target's repository. */
  owner: string;
  repo: string;
  app: { appId: number; installationId: number; slug: string; privateKey: string };
}

/** A missing or invalid setting; the message names the variable only. */
export class WorkerConfigError extends Error {
  override readonly name = "WorkerConfigError";
}

/** Loads a target's config by name; the real one reads `targets/<name>/target.yaml`. */
export type LoadTarget = (name: string) => Promise<Target>;

export async function workerConfig(env: Record<string, string | undefined>, load: LoadTarget = (name) => loadTarget(name)): Promise<WorkerConfig> {
  const ledger = ledgerConnection(env);

  // The repository, its owner and its paths all come from the target's config (ADR 0014).
  const name = required(env, ENV.target);
  let target: Target;
  try {
    target = await load(name);
  } catch (error) {
    if (!(error instanceof TargetConfigError)) throw error;
    throw new WorkerConfigError(`${ENV.target}: ${error.message}`);
  }
  const { owner, repo } = repositoryParts(target);

  const slug = required(env, ENV.slug);
  if (!/^[a-z0-9-]+$/.test(slug)) throw new WorkerConfigError(`${ENV.slug} must be the App's slug`);

  // Some secret stores keep a PEM's line breaks as `\n`.
  const privateKey = required(env, ENV.privateKey).replaceAll("\\n", "\n");
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]+\n-----END [A-Z ]*PRIVATE KEY-----\s*$/.test(privateKey.trim() + "\n")) {
    throw new WorkerConfigError(`${ENV.privateKey} must be a PEM private key`);
  }

  return {
    ledger,
    target,
    owner,
    repo,
    app: { appId: positiveInteger(env, ENV.appId), installationId: positiveInteger(env, ENV.installationId), slug, privateKey },
  };
}

function ledgerConnection(env: Record<string, string | undefined>): pg.PoolConfig {
  const secret = env[LEDGER_SECRET_VAR];
  if (secret !== undefined && secret.trim() !== "") {
    try {
      return connectionFromSecret(secret);
    } catch (error) {
      // connectionFromSecret names fields only, never their values.
      throw new WorkerConfigError(`${LEDGER_SECRET_VAR}: ${error instanceof Error ? error.message : "invalid"}`);
    }
  }
  const url = env[DATABASE_URL_VAR];
  if (url === undefined || url.trim() === "") throw new WorkerConfigError(`neither ${LEDGER_SECRET_VAR} nor ${DATABASE_URL_VAR} is set`);
  return { connectionString: url };
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") throw new WorkerConfigError(`${name} is not set`);
  return value;
}

function positiveInteger(env: Record<string, string | undefined>, name: string): number {
  const value = required(env, name).trim();
  const n = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(n)) throw new WorkerConfigError(`${name} must be a positive integer`);
  return n;
}
