/**
 * Typed queries over the ledger. Ids are Postgres bigints, returned as strings; costs are
 * `numeric`, returned as numbers.
 */
import type { FailureReason as RoleFailureReason } from "@ceh/factory-roles";
import pg from "pg";
import type { Db } from "./db.ts";
import type { TokenUsage } from "./recorder.ts";

export type AuthMode = "api-key" | "subscription";
/** Why an attempt failed: a runner reason, a build reason, or a build task that left no outcome. */
/** Since add-test-deploy also a failed test deploy, naming its step; since add-qa-skip-check a QA session that settled nothing; since add-test-defect-route a patch that does not apply on corrected tests; since add-interim-contracts a design's commit that fails the base gates (`base`). */
export type FailureReason =
  | RoleFailureReason
  | "diff-check"
  | "red"
  | "green"
  | "base"
  | "patch-conflict"
  | "no-outcome"
  | "no-what-changed"
  | "abandoned"
  | "synth-failed"
  | "assembly-refused"
  | "deploy-failed"
  | "smoke-failed"
  | "login-failed"
  | "no-progress";
export type AttemptOutcome = "succeeded" | "failed" | "aborted";

export interface WorkItemRow {
  id: string;
  /** The repository it belongs to, as `<owner>/<repo>`. */
  repository: string;
  issueNumber: number;
  changeId: string;
  branch: string;
  state: string;
  /** The Step Functions execution that created it; null for a local run. */
  executionArn: string | null;
  /** How many times the build loop sent the change back to Design. */
  designFlaws: number;
  /** The state an `aborted` or `escalated` work item stopped in; null otherwise (migration 0007). */
  stoppedIn: string | null;
  /** The `changes-requested` reviews counted toward the round limit (migration 0008). */
  reviewRounds: number;
  /** The QA reports labelled `bug` counted toward the QA round limit (migration 0010). */
  qaRounds: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewWorkItem {
  /** `<owner>/<repo>`. */
  repository: string;
  issueNumber: number;
  changeId: string;
  branch: string;
  state: string;
  executionArn?: string;
}

export interface AttemptRow {
  id: string;
  workItemId: string;
  state: string;
  role: string;
  /** 1-based, per work item and state. */
  n: number;
  startedAt: Date;
  endedAt: Date | null;
  outcome: AttemptOutcome | null;
  failureReason: FailureReason | null;
  authMode: AuthMode | null;
  costUsdEstimate: number | null;
  /** The role's validated result, on a succeeded attempt only. */
  result: unknown;
  /** The plan task a build attempt is for; null outside the build loop. */
  taskId: string | null;
  /** The artifact store prefix of a build attempt's input and outputs. */
  storePrefix: string | null;
  /** The failure classifier's label for a failed build attempt. */
  classification: unknown;
  /** The gates result of a build attempt. */
  gates: unknown;
  /** The owner commands (`comments.id`) the role was given, oldest first; empty for most attempts. */
  commentIds: string[];
}

export interface NewAttempt {
  workItemId: string;
  state: string;
  role: string;
  taskId?: string;
  storePrefix?: string;
  /** The owner commands (`comments.id`) the role is given; defaults to none. */
  commentIds?: readonly string[];
}

export type AttemptEnd =
  | { outcome: "succeeded"; result?: unknown; gates?: unknown }
  | { outcome: "failed"; failureReason: FailureReason; gates?: unknown }
  | { outcome: "aborted" };

export type ApprovalState = "open" | "closed";
/** What awaits the owner: the proposal, a `large` change's design, or the change as built (migration 0011). */
export type ApprovalKind = "proposal" | "design" | "acceptance";
/**
 * How a closed approval was closed: by `/approve` or `/revise` (migration 0006), by `/abort` or a
 * closed issue (0007), and, for an acceptance only, by its pull request closed unmerged or merged by
 * hand (0011).
 */
export type ApprovalOutcome = "approved" | "revise" | "aborted" | "rejected" | "merged-by-hand";
/** What awaits the owner's approval: the proposal, a `large` change's design, or the change's acceptance. */
export type Stage = "proposal" | "design" | "acceptance";

/** The work item state in which the owner's commands are about the stage. */
const AWAITING_STATE: Record<Stage, string> = { proposal: "awaiting-proposal-approval", design: "awaiting-design-approval", acceptance: "awaiting-acceptance" };

export interface ApprovalRow {
  id: string;
  workItemId: string;
  kind: ApprovalKind;
  state: ApprovalState;
  taskToken: string;
  requestedAt: Date;
  resolvedAt: Date | null;
  /** The login that resolved it. */
  resolvedBy: string | null;
  /** How it was closed; null while open. */
  outcome: ApprovalOutcome | null;
}

export interface NewApproval {
  workItemId: string;
  taskToken: string;
  /** Defaults to `proposal`. */
  kind?: ApprovalKind;
}

export type TaskStatus = "pending" | "done" | "superseded";

/** One task of a plan, as the planner's `tasks.json` lists it. */
export interface PlanTaskInput {
  id: string;
  title: string;
  dependsOn: readonly string[];
  files: readonly string[];
  scenarios: readonly string[];
  tests: readonly string[];
}

export interface TaskRow {
  id: string;
  workItemId: string;
  /** The id in `tasks.md`, such as `1.2`. */
  taskId: string;
  /** 1-based, in the plan's order. */
  position: number;
  title: string;
  dependsOn: string[];
  files: string[];
  scenarios: string[];
  tests: string[];
  status: TaskStatus;
  /** The commit that ticked it. */
  doneCommit: string | null;
  /** The planner attempt whose plan it came from. */
  planAttemptId: string;
  /** The review attempt that reopened it for a fix round; null if it never was (migration 0008). */
  reopenedBy: string | null;
}

export interface NewPlan {
  workItemId: string;
  planAttemptId: string;
  tasks: readonly PlanTaskInput[];
}

export interface MessageRow {
  id: string;
  attemptId: string;
  seq: number;
  type: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  raw: unknown;
}

export class ChangeIdTaken extends Error {
  readonly changeId: string;

  constructor(changeId: string, options?: ErrorOptions) {
    super(`change id ${changeId} is taken by another work item`, options);
    this.name = "ChangeIdTaken";
    this.changeId = changeId;
  }
}

export class IssueHasWorkItem extends Error {
  readonly issueNumber: number;

  constructor(issueNumber: number, options?: ErrorOptions) {
    super(`issue #${String(issueNumber)} has a work item already`, options);
    this.name = "IssueHasWorkItem";
    this.issueNumber = issueNumber;
  }
}

export class ApprovalAlreadyOpen extends Error {
  readonly workItemId: string;

  constructor(workItemId: string, options?: ErrorOptions) {
    super(`work item ${workItemId} has an open approval already`, options);
    this.name = "ApprovalAlreadyOpen";
    this.workItemId = workItemId;
  }
}

const UNIQUE_VIOLATION = "23505";
const CHANGE_ID_KEY = "work_items_repository_change_id_key";
const ISSUE_NUMBER_KEY = "work_items_repository_issue_number_key";
const ONE_OPEN_APPROVAL = "approvals_one_open_idx";

interface WorkItemRecord {
  id: string;
  repository: string;
  issue_number: number;
  change_id: string;
  branch: string;
  state: string;
  execution_arn: string | null;
  design_flaws: number;
  stopped_in: string | null;
  review_rounds: number;
  qa_rounds: number;
  created_at: Date;
  updated_at: Date;
}

interface AttemptRecord {
  id: string;
  work_item_id: string;
  state: string;
  role: string;
  n: number;
  started_at: Date;
  ended_at: Date | null;
  outcome: AttemptOutcome | null;
  failure_reason: FailureReason | null;
  auth_mode: AuthMode | null;
  cost_usd_estimate: string | null;
  result: unknown;
  task_id: string | null;
  store_prefix: string | null;
  classification: unknown;
  gates: unknown;
  comment_ids: string[];
}

interface ApprovalRecord {
  id: string;
  work_item_id: string;
  kind: ApprovalKind;
  state: ApprovalState;
  task_token: string;
  requested_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
  outcome: ApprovalOutcome | null;
}

interface TaskRecord {
  id: string;
  work_item_id: string;
  task_id: string;
  position: number;
  title: string;
  depends_on: string[];
  files: string[];
  scenarios: string[];
  tests: string[];
  status: TaskStatus;
  done_commit: string | null;
  plan_attempt_id: string;
  reopened_by: string | null;
}

interface MessageRecord {
  id: string;
  attempt_id: string;
  seq: number;
  type: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  raw: unknown;
}

const WORK_ITEM_COLUMNS = "id, repository, issue_number, change_id, branch, state, execution_arn, design_flaws, stopped_in, review_rounds, qa_rounds, created_at, updated_at";
const ATTEMPT_COLUMNS =
  "id, work_item_id, state, role, n, started_at, ended_at, outcome, failure_reason, auth_mode, cost_usd_estimate, result, task_id, store_prefix, classification, gates, comment_ids";
const APPROVAL_COLUMNS = "id, work_item_id, kind, state, task_token, requested_at, resolved_at, resolved_by, outcome";
const TASK_COLUMNS = "id, work_item_id, task_id, position, title, depends_on, files, scenarios, tests, status, done_commit, plan_attempt_id, reopened_by";

function toWorkItem(row: WorkItemRecord): WorkItemRow {
  return {
    id: row.id,
    repository: row.repository,
    issueNumber: row.issue_number,
    changeId: row.change_id,
    branch: row.branch,
    state: row.state,
    executionArn: row.execution_arn,
    designFlaws: row.design_flaws,
    stoppedIn: row.stopped_in,
    reviewRounds: row.review_rounds,
    qaRounds: row.qa_rounds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAttempt(row: AttemptRecord): AttemptRow {
  return {
    id: row.id,
    workItemId: row.work_item_id,
    state: row.state,
    role: row.role,
    n: row.n,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome,
    failureReason: row.failure_reason,
    authMode: row.auth_mode,
    costUsdEstimate: row.cost_usd_estimate === null ? null : Number(row.cost_usd_estimate),
    result: row.result,
    taskId: row.task_id,
    storePrefix: row.store_prefix,
    classification: row.classification,
    gates: row.gates,
    // bigint[] comes back as strings, like every other id.
    commentIds: row.comment_ids.map(String),
  };
}

function toTask(row: TaskRecord): TaskRow {
  return {
    id: row.id,
    workItemId: row.work_item_id,
    taskId: row.task_id,
    position: row.position,
    title: row.title,
    dependsOn: row.depends_on,
    files: row.files,
    scenarios: row.scenarios,
    tests: row.tests,
    status: row.status,
    doneCommit: row.done_commit,
    planAttemptId: row.plan_attempt_id,
    reopenedBy: row.reopened_by,
  };
}

function toMessage(row: MessageRecord): MessageRow {
  return {
    id: row.id,
    attemptId: row.attempt_id,
    seq: row.seq,
    type: row.type,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
    raw: row.raw,
  };
}

function toApproval(row: ApprovalRecord): ApprovalRow {
  return {
    id: row.id,
    workItemId: row.work_item_id,
    kind: row.kind,
    state: row.state,
    taskToken: row.task_token,
    requestedAt: row.requested_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    outcome: row.outcome,
  };
}

function only<T>(rows: T[], what: string): T {
  const [row] = rows;
  if (row === undefined) throw new Error(`${what}: no row`);
  return row;
}

/**
 * Rejects with ChangeIdTaken when another work item of the repository has the change id, and
 * with IssueHasWorkItem when the repository's issue has one already (a concurrent Intake that lost).
 */
export async function createWorkItem(db: Db, item: NewWorkItem): Promise<WorkItemRow> {
  try {
    const { rows } = await db.query<WorkItemRecord>(
      `INSERT INTO work_items (repository, issue_number, change_id, branch, state, execution_arn) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${WORK_ITEM_COLUMNS}`,
      [item.repository, item.issueNumber, item.changeId, item.branch, item.state, item.executionArn ?? null],
    );
    return toWorkItem(only(rows, "createWorkItem"));
  } catch (error) {
    if (isUniqueViolation(error, CHANGE_ID_KEY)) throw new ChangeIdTaken(item.changeId, { cause: error });
    if (isUniqueViolation(error, ISSUE_NUMBER_KEY)) throw new IssueHasWorkItem(item.issueNumber, { cause: error });
    throw error;
  }
}

/** The work item of a repository's issue; an issue has at most one (migration 0004). */
export async function findWorkItemByIssue(db: Db, repository: string, issueNumber: number): Promise<WorkItemRow | undefined> {
  const { rows } = await db.query<WorkItemRecord>(
    `SELECT ${WORK_ITEM_COLUMNS} FROM work_items WHERE repository = $1 AND issue_number = $2`,
    [repository, issueNumber],
  );
  return rows[0] === undefined ? undefined : toWorkItem(rows[0]);
}

export async function findWorkItemByChangeId(db: Db, repository: string, changeId: string): Promise<WorkItemRow | undefined> {
  const { rows } = await db.query<WorkItemRecord>(`SELECT ${WORK_ITEM_COLUMNS} FROM work_items WHERE repository = $1 AND change_id = $2`, [repository, changeId]);
  return rows[0] === undefined ? undefined : toWorkItem(rows[0]);
}

/** A state update refused: the work item was not in the state its writer expected. */
export class StateChanged extends Error {
  override readonly name = "StateChanged";
  readonly workItemId: string;
  readonly expected: string;
  /** The state found instead. */
  readonly actual: string;

  constructor(workItemId: string, expected: string, actual: string) {
    super(`work item ${workItemId} is ${actual}, not ${expected}, so its state was not changed`);
    this.workItemId = workItemId;
    this.expected = expected;
    this.actual = actual;
  }
}

/** The states a work item stops in; `stopped_in` records where it was. A rejected work item stopped for good (add-acceptance-release). */
const STOPPED = ["aborted", "escalated", "rejected"];

/**
 * Moves the work item from `from` to `state` and returns it (compare-and-set, add-work-item-resume):
 * one statement that changes the row only while it is in `from`, so a stopped worker that writes
 * late cannot move an aborted work item. A work item in another state rejects with StateChanged; a
 * missing one is an error. Stopping (`aborted`, `escalated`, `rejected`) records the state it stopped in as
 * `stopped_in`, kept from one stopped state to the other; any other state clears it.
 */
export async function setWorkItemState(db: Db, workItemId: string, state: string, expected: { from: string }): Promise<WorkItemRow> {
  const { rows } = await db.query<WorkItemRecord>(
    `UPDATE work_items SET state = $2, updated_at = now(),
       stopped_in = CASE WHEN $2 = ANY($4::text[]) THEN (CASE WHEN state = ANY($4::text[]) THEN stopped_in ELSE state END) ELSE NULL END
     WHERE id = $1 AND state = $3 RETURNING ${WORK_ITEM_COLUMNS}`,
    [workItemId, state, expected.from, STOPPED],
  );
  if (rows[0] !== undefined) return toWorkItem(rows[0]);
  const found = await db.query<{ state: string }>("SELECT state FROM work_items WHERE id = $1", [workItemId]);
  const actual = found.rows[0]?.state;
  if (actual === undefined) throw new Error(`work item ${workItemId} not found`);
  throw new StateChanged(workItemId, expected.from, actual);
}

export interface Adoption {
  /** The state the adopting execution read. */
  from: string;
  /** The state its entry state runs in. */
  to: string;
  executionArn: string;
  /** Whether the design-flaw count starts again, as for a resumed escalation. */
  freshDesignFlaws: boolean;
  /** Whether the QA round count starts again: a resumed escalation (add-qa-explorer). */
  freshRounds?: boolean;
}

/**
 * A resumed execution takes the work item over (add-work-item-resume, Adopt): its ARN is stored,
 * and the work item moves from `from` to `to` (compare-and-set, as `setWorkItemState`), which
 * clears `stopped_in`. A resumed escalation may start the design-flaw and QA round counts again.
 */
export async function adoptWorkItem(db: Db, workItemId: string, adoption: Adoption): Promise<WorkItemRow> {
  const { rows } = await db.query<WorkItemRecord>(
    `UPDATE work_items SET state = $2, execution_arn = $4, stopped_in = NULL, updated_at = now(),
       design_flaws = CASE WHEN $5 THEN 0 ELSE design_flaws END,
       qa_rounds = CASE WHEN $6 THEN 0 ELSE qa_rounds END
     WHERE id = $1 AND state = $3 RETURNING ${WORK_ITEM_COLUMNS}`,
    [workItemId, adoption.to, adoption.from, adoption.executionArn, adoption.freshDesignFlaws, adoption.freshRounds ?? false],
  );
  if (rows[0] !== undefined) return toWorkItem(rows[0]);
  const found = await db.query<{ state: string }>("SELECT state FROM work_items WHERE id = $1", [workItemId]);
  const actual = found.rows[0]?.state;
  if (actual === undefined) throw new Error(`work item ${workItemId} not found`);
  throw new StateChanged(workItemId, adoption.from, actual);
}

/** Closes the work item's open attempts `aborted` and returns them, oldest first. */
export async function abortOpenAttempts(db: Db, workItemId: string): Promise<AttemptRow[]> {
  const { rows } = await db.query<AttemptRecord>(
    `UPDATE attempts SET ended_at = clock_timestamp(), outcome = 'aborted' WHERE work_item_id = $1 AND ended_at IS NULL RETURNING ${ATTEMPT_COLUMNS}`,
    [workItemId],
  );
  return rows.map(toAttempt).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

/** Opens the next attempt for the work item's state, numbered from 1. */
export async function openAttempt(db: Db, attempt: NewAttempt): Promise<AttemptRow> {
  const { rows } = await db.query<AttemptRecord>(
    `INSERT INTO attempts (work_item_id, state, role, n, task_id, store_prefix, comment_ids)
     SELECT $1, $2, $3, COALESCE(MAX(n), 0) + 1, $4, $5, $6::bigint[] FROM attempts WHERE work_item_id = $1 AND state = $2
     RETURNING ${ATTEMPT_COLUMNS}`,
    [attempt.workItemId, attempt.state, attempt.role, attempt.taskId ?? null, attempt.storePrefix ?? null, [...(attempt.commentIds ?? [])]],
  );
  return toAttempt(only(rows, "openAttempt"));
}

/** Closes an open attempt, with the role's result if it succeeded; closing one twice is an error. */
export async function closeAttempt(db: Db, attemptId: string, end: AttemptEnd): Promise<AttemptRow> {
  const failureReason = end.outcome === "failed" ? end.failureReason : null;
  const gatesOf = end.outcome === "aborted" ? undefined : end.gates;
  const result = end.outcome === "succeeded" && end.result !== undefined ? JSON.stringify(end.result) : null;
  const gates = gatesOf === undefined ? null : JSON.stringify(gatesOf);
  const { rows } = await db.query<AttemptRecord>(
    `UPDATE attempts SET ended_at = clock_timestamp(), outcome = $2, failure_reason = $3, result = $4::jsonb, gates = $5::jsonb
     WHERE id = $1 AND ended_at IS NULL
     RETURNING ${ATTEMPT_COLUMNS}`,
    [attemptId, end.outcome, failureReason, result, gates],
  );
  if (rows[0] === undefined) throw new Error(`attempt ${attemptId} is not open`);
  return toAttempt(rows[0]);
}

export async function listAttempts(db: Db, workItemId: string): Promise<AttemptRow[]> {
  const { rows } = await db.query<AttemptRecord>(`SELECT ${ATTEMPT_COLUMNS} FROM attempts WHERE work_item_id = $1 ORDER BY id`, [
    workItemId,
  ]);
  return rows.map(toAttempt);
}

export async function listMessages(db: Db, attemptId: string): Promise<MessageRow[]> {
  const { rows } = await db.query<MessageRecord>(
    `SELECT id, attempt_id, seq, type, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, raw
     FROM messages WHERE attempt_id = $1 ORDER BY seq`,
    [attemptId],
  );
  return rows.map(toMessage);
}

/** The work item's estimated cost in USD: the sum over its attempts; attempts without an estimate count as 0. */
export async function workItemCost(db: Db, workItemId: string): Promise<number> {
  const { rows } = await db.query<{ total: string }>(
    "SELECT COALESCE(SUM(cost_usd_estimate), 0) AS total FROM attempts WHERE work_item_id = $1",
    [workItemId],
  );
  return Number(only(rows, "workItemCost").total);
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === UNIQUE_VIOLATION &&
    (error as { constraint?: unknown }).constraint === constraint
  );
}

/** An attempt's token usage: the sum over its result messages, which carry each session's totals. */
export interface AttemptUsage extends TokenUsage {
  attemptId: string;
}

/** Token usage per attempt of the work item, in attempt order; an attempt without a result message has zeros. */
export async function listAttemptUsage(db: Db, workItemId: string): Promise<AttemptUsage[]> {
  const { rows } = await db.query<{ attempt_id: string; input: string; output: string; cache_read: string; cache_creation: string }>(
    `SELECT a.id AS attempt_id,
            COALESCE(SUM(m.input_tokens), 0) AS input,
            COALESCE(SUM(m.output_tokens), 0) AS output,
            COALESCE(SUM(m.cache_read_tokens), 0) AS cache_read,
            COALESCE(SUM(m.cache_creation_tokens), 0) AS cache_creation
     FROM attempts a LEFT JOIN messages m ON m.attempt_id = a.id AND m.type = 'result'
     WHERE a.work_item_id = $1
     GROUP BY a.id ORDER BY a.id`,
    [workItemId],
  );
  return rows.map((row) => ({
    attemptId: row.attempt_id,
    inputTokens: Number(row.input),
    outputTokens: Number(row.output),
    cacheReadTokens: Number(row.cache_read),
    cacheCreationTokens: Number(row.cache_creation),
  }));
}

/** The turns of each attempt's sessions, from its result messages, by attempt id; an attempt without one is left out. */
export async function listAttemptTurns(db: Db, workItemId: string): Promise<Map<string, number>> {
  const { rows } = await db.query<{ attempt_id: string; turns: string | null }>(
    `SELECT a.id AS attempt_id, SUM((m.raw->>'num_turns')::int) AS turns
     FROM attempts a JOIN messages m ON m.attempt_id = a.id AND m.type = 'result'
     WHERE a.work_item_id = $1
     GROUP BY a.id`,
    [workItemId],
  );
  return new Map(rows.flatMap((row) => (row.turns === null ? [] : [[row.attempt_id, Number(row.turns)] as const])));
}

/** Stores an open approval with its task token; rejects with ApprovalAlreadyOpen if one is open. */
export async function openApproval(db: Db, approval: NewApproval): Promise<ApprovalRow> {
  try {
    const { rows } = await db.query<ApprovalRecord>(
      `INSERT INTO approvals (work_item_id, kind, state, task_token) VALUES ($1, $2, 'open', $3) RETURNING ${APPROVAL_COLUMNS}`,
      [approval.workItemId, approval.kind ?? "proposal", approval.taskToken],
    );
    return toApproval(only(rows, "openApproval"));
  } catch (error) {
    if (isUniqueViolation(error, ONE_OPEN_APPROVAL)) throw new ApprovalAlreadyOpen(approval.workItemId, { cause: error });
    throw error;
  }
}

/**
 * Puts a new task token on an open approval: a retried waiting task got a new token, and the old
 * one is dead (add-acceptance-release, decision 7). Undefined when the approval is no longer open.
 */
export async function replaceApprovalToken(db: Db, approvalId: string, taskToken: string): Promise<ApprovalRow | undefined> {
  const { rows } = await db.query<ApprovalRecord>(`UPDATE approvals SET task_token = $2 WHERE id = $1 AND state = 'open' RETURNING ${APPROVAL_COLUMNS}`, [approvalId, taskToken]);
  return rows[0] === undefined ? undefined : toApproval(rows[0]);
}

/** The approval of a kind that was asked for last, open or closed; undefined before the first. */
export async function latestApproval(db: Db, workItemId: string, kind: ApprovalKind): Promise<ApprovalRow | undefined> {
  const { rows } = await db.query<ApprovalRecord>(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE work_item_id = $1 AND kind = $2 ORDER BY id DESC LIMIT 1`, [workItemId, kind]);
  return rows[0] === undefined ? undefined : toApproval(rows[0]);
}

export async function findOpenApproval(db: Db, workItemId: string): Promise<ApprovalRow | undefined> {
  const { rows } = await db.query<ApprovalRecord>(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE work_item_id = $1 AND state = 'open'`, [
    workItemId,
  ]);
  return rows[0] === undefined ? undefined : toApproval(rows[0]);
}

/**
 * Closes the work item's open approval, resolved by `resolvedBy` with `outcome`, and returns it
 * with its task token. One statement, so of two concurrent closes only one gets the approval; the
 * other, and a close with nothing open, get undefined.
 */
export async function closeApproval(db: Db, workItemId: string, resolvedBy: string, outcome: ApprovalOutcome = "approved"): Promise<ApprovalRow | undefined> {
  const { rows } = await db.query<ApprovalRecord>(
    `UPDATE approvals SET state = 'closed', resolved_at = clock_timestamp(), resolved_by = $2, outcome = $3
     WHERE work_item_id = $1 AND state = 'open'
     RETURNING ${APPROVAL_COLUMNS}`,
    [workItemId, resolvedBy, outcome],
  );
  return rows[0] === undefined ? undefined : toApproval(rows[0]);
}

/**
 * Opens a closed approval again, so the owner can retry after resuming the execution failed.
 * Rejects with ApprovalAlreadyOpen if the work item has another open approval.
 */
export async function reopenApproval(db: Db, approvalId: string): Promise<ApprovalRow> {
  let rows: ApprovalRecord[];
  try {
    ({ rows } = await db.query<ApprovalRecord>(
      `UPDATE approvals SET state = 'open', resolved_at = NULL, resolved_by = NULL, outcome = NULL WHERE id = $1 RETURNING ${APPROVAL_COLUMNS}`,
      [approvalId],
    ));
  } catch (error) {
    if (isUniqueViolation(error, ONE_OPEN_APPROVAL)) {
      const workItemId = (await db.query<{ work_item_id: string }>("SELECT work_item_id FROM approvals WHERE id = $1", [approvalId])).rows[0]?.work_item_id;
      throw new ApprovalAlreadyOpen(workItemId ?? "unknown", { cause: error });
    }
    throw error;
  }
  if (rows[0] === undefined) throw new Error(`approval ${approvalId} not found`);
  return toApproval(rows[0]);
}


/** The classifier's label for a build attempt; a missing attempt is an error. */
export async function setAttemptClassification(db: Db, attemptId: string, classification: unknown): Promise<AttemptRow> {
  const { rows } = await db.query<AttemptRecord>(`UPDATE attempts SET classification = $2::jsonb WHERE id = $1 RETURNING ${ATTEMPT_COLUMNS}`, [
    attemptId,
    JSON.stringify(classification),
  ]);
  if (rows[0] === undefined) throw new Error(`attempt ${attemptId} not found`);
  return toAttempt(rows[0]);
}

/** Counts one more design flaw on the work item and returns it; a missing work item is an error. */
export async function incrementDesignFlaws(db: Db, workItemId: string): Promise<WorkItemRow> {
  const { rows } = await db.query<WorkItemRecord>(
    `UPDATE work_items SET design_flaws = design_flaws + 1, updated_at = now() WHERE id = $1 RETURNING ${WORK_ITEM_COLUMNS}`,
    [workItemId],
  );
  if (rows[0] === undefined) throw new Error(`work item ${workItemId} not found`);
  return toWorkItem(rows[0]);
}

/**
 * Stores an accepted plan's tasks and returns the work item's live tasks. The unfinished rows of
 * an earlier plan are superseded; done rows stay as they are, and a plan entry with a done
 * task's id keeps that row. A superseded row that a review reopened passes its `reopened_by` to
 * the new row of the same task id (add-reviewer). Runs in one transaction.
 */
export async function storePlan(db: Db, plan: NewPlan): Promise<TaskRow[]> {
  await inTransaction(db, async (client) => {
    const superseded = await client.query<{ task_id: string; reopened_by: string | null }>(
      "UPDATE tasks SET status = 'superseded' WHERE work_item_id = $1 AND status = 'pending' RETURNING task_id, reopened_by",
      [plan.workItemId],
    );
    const reopenedBy = new Map(superseded.rows.filter((row) => row.reopened_by !== null).map((row) => [row.task_id, row.reopened_by]));
    const { rows } = await client.query<{ task_id: string }>("SELECT task_id FROM tasks WHERE work_item_id = $1 AND status = 'done'", [plan.workItemId]);
    const done = new Set(rows.map((row) => row.task_id));
    for (const [index, task] of plan.tasks.entries()) {
      if (done.has(task.id)) continue;
      await client.query(
        `INSERT INTO tasks (work_item_id, task_id, position, title, depends_on, files, scenarios, tests, status, plan_attempt_id, reopened_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, 'pending', $9, $10)`,
        [
          plan.workItemId,
          task.id,
          index + 1,
          task.title,
          JSON.stringify(task.dependsOn),
          JSON.stringify(task.files),
          JSON.stringify(task.scenarios),
          JSON.stringify(task.tests),
          plan.planAttemptId,
          reopenedBy.get(task.id) ?? null,
        ],
      );
    }
  });
  return listTasks(db, plan.workItemId);
}

/** The work item's live (not superseded) tasks, in plan order. */
export async function listTasks(db: Db, workItemId: string): Promise<TaskRow[]> {
  const { rows } = await db.query<TaskRecord>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE work_item_id = $1 AND status <> 'superseded' ORDER BY position, id`,
    [workItemId],
  );
  return rows.map(toTask);
}

/** Marks a pending task done with the commit that ticked it; any other task is an error. */
export async function markTaskDone(db: Db, workItemId: string, taskId: string, commit: string): Promise<TaskRow> {
  const { rows } = await db.query<TaskRecord>(
    `UPDATE tasks SET status = 'done', done_commit = $3 WHERE work_item_id = $1 AND task_id = $2 AND status = 'pending' RETURNING ${TASK_COLUMNS}`,
    [workItemId, taskId, commit],
  );
  if (rows[0] === undefined) throw new Error(`task ${taskId} of work item ${workItemId} is not pending`);
  return toTask(rows[0]);
}

/**
 * Reopens a done task for a fix round (add-reviewer): it becomes pending, with no commit and the
 * review attempt that reopened it. A task this attempt reopened or took over (`takeOverTasks`)
 * already is returned as it is; any other task that is not done is an error.
 */
export async function reopenTask(db: Db, workItemId: string, taskId: string, attemptId: string): Promise<TaskRow> {
  const { rows } = await db.query<TaskRecord>(
    `UPDATE tasks SET status = 'pending', done_commit = NULL, reopened_by = $3
     WHERE work_item_id = $1 AND task_id = $2 AND status = 'done' RETURNING ${TASK_COLUMNS}`,
    [workItemId, taskId, attemptId],
  );
  if (rows[0] !== undefined) return toTask(rows[0]);
  const again = await db.query<TaskRecord>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE work_item_id = $1 AND task_id = $2 AND status = 'pending' AND reopened_by = $3`,
    [workItemId, taskId, attemptId],
  );
  if (again.rows[0] !== undefined) return toTask(again.rows[0]);
  throw new Error(`task ${taskId} of work item ${workItemId} is not done, and attempt ${attemptId} did not reopen it`);
}

/**
 * An owner revision's mapping takes unfinished tasks over (fix-revise-updates-spec, decision 6):
 * every pending task an older attempt reopened, and those in `named` that no attempt reopened yet.
 * They name `attemptId` from then on. Returns the work item's tasks that changed hands, in plan
 * order; none when it is repeated.
 */
export async function takeOverTasks(db: Db, workItemId: string, attemptId: string, named: readonly string[]): Promise<TaskRow[]> {
  const { rows } = await db.query<TaskRecord>(
    `UPDATE tasks SET reopened_by = $2
     WHERE work_item_id = $1 AND status = 'pending' AND (reopened_by < $2 OR (reopened_by IS NULL AND task_id = ANY($3))) RETURNING ${TASK_COLUMNS}`,
    [workItemId, attemptId, [...named]],
  );
  return rows.map(toTask).sort((a, b) => a.position - b.position);
}

/** Stores the work item's review round count; a missing work item is an error. */
export async function setReviewRounds(db: Db, workItemId: string, rounds: number): Promise<WorkItemRow> {
  const { rows } = await db.query<WorkItemRecord>(`UPDATE work_items SET review_rounds = $2, updated_at = now() WHERE id = $1 RETURNING ${WORK_ITEM_COLUMNS}`, [workItemId, rounds]);
  if (rows[0] === undefined) throw new Error(`work item ${workItemId} not found`);
  return toWorkItem(rows[0]);
}

/** Stores the work item's QA round count (add-qa-explorer); a missing work item is an error. */
export async function setQaRounds(db: Db, workItemId: string, rounds: number): Promise<WorkItemRow> {
  const { rows } = await db.query<WorkItemRecord>(`UPDATE work_items SET qa_rounds = $2, updated_at = now() WHERE id = $1 RETURNING ${WORK_ITEM_COLUMNS}`, [workItemId, rounds]);
  if (rows[0] === undefined) throw new Error(`work item ${workItemId} not found`);
  return toWorkItem(rows[0]);
}

/**
 * The work item's finished reviews: its succeeded reviewer attempts in Review (state `review`),
 * oldest first. The reviewer's question sessions and its Triage mappings (add-acceptance-release)
 * are not reviews.
 */
export async function listReviews(db: Db, workItemId: string): Promise<AttemptRow[]> {
  const { rows } = await db.query<AttemptRecord>(
    `SELECT ${ATTEMPT_COLUMNS} FROM attempts WHERE work_item_id = $1 AND role = 'reviewer' AND state = 'review' AND outcome = 'succeeded' ORDER BY id`,
    [workItemId],
  );
  return rows.map(toAttempt);
}

/** The newest finished review of the work item, or undefined if there is none. */
export async function latestReview(db: Db, workItemId: string): Promise<AttemptRow | undefined> {
  return (await listReviews(db, workItemId)).at(-1);
}

/** Runs `fn` in a transaction: on a client of its own for a pool, or in the caller's for a client. */
async function inTransaction(db: Db, fn: (client: pg.PoolClient | pg.Client) => Promise<void>): Promise<void> {
  if (!(db instanceof pg.Pool)) {
    await fn(db);
    return;
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** What an owner command came to (add-owner-commands design, "Ledger"). */
export type CommentOutcome = "applied" | "busy" | "refused" | "unknown";

export interface CommentRow {
  id: string;
  /** Null when the issue had no work item. */
  workItemId: string | null;
  repository: string;
  issueNumber: number;
  githubCommentId: number;
  author: string;
  /** As written, unknown verbs too. */
  verb: string;
  /** The comment's body as read at receipt. */
  body: string;
  receivedAt: Date;
  outcome: CommentOutcome;
  /** The work item's state the command met; null without a work item. */
  stateMet: string | null;
}

export type NewComment = Omit<CommentRow, "id" | "receivedAt">;

interface CommentRecord {
  id: string;
  work_item_id: string | null;
  repository: string;
  issue_number: number;
  github_comment_id: string;
  author: string;
  verb: string;
  body: string;
  received_at: Date;
  outcome: CommentOutcome;
  state_met: string | null;
}

const COMMENT_COLUMNS = "id, work_item_id, repository, issue_number, github_comment_id, author, verb, body, received_at, outcome, state_met";

/** The verbs whose applied command counts as an owner intervention (docs/m3.5-owner-commands.md, section 3). */
const INTERVENTION_VERBS = ["approve", "revise", "abort", "resume"];

function toComment(row: CommentRecord): CommentRow {
  return {
    id: row.id,
    workItemId: row.work_item_id,
    repository: row.repository,
    issueNumber: row.issue_number,
    // GitHub's ids are 64-bit; today's fit a double exactly (checked on the way in).
    githubCommentId: Number(row.github_comment_id),
    author: row.author,
    verb: row.verb,
    body: row.body,
    receivedAt: row.received_at,
    outcome: row.outcome,
    stateMet: row.state_met,
  };
}

/**
 * The issue's work item, locked (`SELECT … FOR UPDATE`) until the caller's transaction ends, so
 * commands on one work item are decided one at a time. `db` must be a client inside a
 * transaction; on a pool the lock would end with the statement. Undefined without a work item:
 * nothing is locked then.
 */
export async function lockWorkItem(db: Db, repository: string, issueNumber: number): Promise<WorkItemRow | undefined> {
  const { rows } = await db.query<WorkItemRecord>(`SELECT ${WORK_ITEM_COLUMNS} FROM work_items WHERE repository = $1 AND issue_number = $2 FOR UPDATE`, [
    repository,
    issueNumber,
  ]);
  return rows[0] === undefined ? undefined : toWorkItem(rows[0]);
}

/**
 * Records an owner command; undefined when its GitHub comment id is recorded already, which then
 * stays as it was. A concurrent record of the same id waits for the first to commit, then gets
 * undefined.
 */
export async function recordComment(db: Db, comment: NewComment): Promise<CommentRow | undefined> {
  if (!Number.isSafeInteger(comment.githubCommentId) || comment.githubCommentId <= 0) {
    throw new Error(`not a GitHub comment id: ${String(comment.githubCommentId)}`);
  }
  const { rows } = await db.query<CommentRecord>(
    `INSERT INTO comments (work_item_id, repository, issue_number, github_comment_id, author, verb, body, outcome, state_met)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (github_comment_id) DO NOTHING
     RETURNING ${COMMENT_COLUMNS}`,
    [comment.workItemId, comment.repository, comment.issueNumber, comment.githubCommentId, comment.author, comment.verb, comment.body, comment.outcome, comment.stateMet],
  );
  return rows[0] === undefined ? undefined : toComment(rows[0]);
}

/** Sets what a recorded command came to, once its effect is known; a missing row is an error. */
export async function setCommentOutcome(db: Db, commentId: string, outcome: CommentOutcome): Promise<CommentRow> {
  const { rows } = await db.query<CommentRecord>(`UPDATE comments SET outcome = $2 WHERE id = $1 RETURNING ${COMMENT_COLUMNS}`, [commentId, outcome]);
  if (rows[0] === undefined) throw new Error(`comment ${commentId} not found`);
  return toComment(rows[0]);
}

/** The work item's owner commands, oldest first. */
export async function listComments(db: Db, workItemId: string): Promise<CommentRow[]> {
  const { rows } = await db.query<CommentRecord>(`SELECT ${COMMENT_COLUMNS} FROM comments WHERE work_item_id = $1 ORDER BY received_at, id`, [workItemId]);
  return rows.map(toComment);
}

/** The work item's owner interventions: its applied `/approve`, `/revise`, `/abort` and `/resume`. */
export async function countInterventions(db: Db, workItemId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM comments WHERE work_item_id = $1 AND outcome = 'applied' AND verb = ANY($2)", [
    workItemId,
    INTERVENTION_VERBS,
  ]);
  return Number(rows[0]?.n ?? 0);
}

/** One of a stage's questions, with the attempt that answers or answered it, if one was opened. */
export interface StageQuestion {
  comment: CommentRow;
  attempt: AttemptRow | undefined;
}

/**
 * The stage's applied owner commands, oldest first: the comments applied while the work item
 * awaited the stage's approval (`/approve`, `/revise`, `/question`).
 */
export async function stageComments(db: Db, workItemId: string, stage: Stage): Promise<CommentRow[]> {
  const { rows } = await db.query<CommentRecord>(
    `SELECT ${COMMENT_COLUMNS} FROM comments WHERE work_item_id = $1 AND state_met = $2 AND outcome = 'applied' ORDER BY received_at, id`,
    [workItemId, AWAITING_STATE[stage]],
  );
  return rows.map(toComment);
}

/** The stage's applied `/question`s, oldest first, each with the `<stage>-question` attempt that names it. */
export async function stageQuestions(db: Db, workItemId: string, stage: Stage): Promise<StageQuestion[]> {
  const questions = (await stageComments(db, workItemId, stage)).filter((comment) => comment.verb === "question");
  const attempts = (await listAttempts(db, workItemId)).filter((attempt) => attempt.state === `${stage}-question`);
  return questions.map((comment) => ({ comment, attempt: attempts.filter((attempt) => attempt.commentIds.includes(comment.id)).at(-1) }));
}

/** The work item's open question attempt, of any stage; a work item answers one question at a time. */
export async function openQuestionAttempt(db: Db, workItemId: string): Promise<AttemptRow | undefined> {
  const { rows } = await db.query<AttemptRecord>(
    `SELECT ${ATTEMPT_COLUMNS} FROM attempts WHERE work_item_id = $1 AND state IN ('proposal-question', 'design-question', 'acceptance-question') AND ended_at IS NULL ORDER BY id DESC LIMIT 1`,
    [workItemId],
  );
  return rows[0] === undefined ? undefined : toAttempt(rows[0]);
}

// Environments and their queue (migration 0009; add-test-deploy design, "The lock"). The
// orchestrator decides who holds an environment, under the environment's row lock; these
// queries only read and write the rows.

export interface EnvironmentRow {
  id: string;
  /** `<owner>/<repo>`. */
  repository: string;
  /** Such as `test`. */
  name: string;
  /** The work item that holds it; null while it is free. */
  holder: string | null;
  /** When the holder took it; null while it is free. */
  heldSince: Date | null;
}

export interface QueueEntryRow {
  /** The order of the queue. */
  id: string;
  environmentId: string;
  workItemId: string;
  /** The task token of the work item's paused AcquireTest. */
  taskToken: string;
  queuedAt: Date;
}

/** Who holds an environment and who waits for it, with their issues, for replies and comments. */
export interface EnvironmentStatus {
  holder: { workItemId: string; issueNumber: number; heldSince: Date } | undefined;
  /** First in line first. */
  queue: { workItemId: string; issueNumber: number; queuedAt: Date }[];
}

/** What a release found: whether the work item held the environment, and whether it waited for it. */
export interface Release {
  held: boolean;
  queued: boolean;
}

/** An environment given to a work item while another holds it. */
export class EnvironmentHeld extends Error {
  override readonly name = "EnvironmentHeld";
  readonly environmentId: string;

  constructor(environmentId: string) {
    super(`environment ${environmentId} is held already`);
    this.environmentId = environmentId;
  }
}

interface EnvironmentRecord {
  id: string;
  repository: string;
  name: string;
  holder: string | null;
  held_since: Date | null;
}

interface QueueEntryRecord {
  id: string;
  environment_id: string;
  work_item_id: string;
  task_token: string;
  queued_at: Date;
}

const ENVIRONMENT_COLUMNS = "id, repository, name, holder, held_since";
const QUEUE_COLUMNS = "id, environment_id, work_item_id, task_token, queued_at";

function toEnvironment(row: EnvironmentRecord): EnvironmentRow {
  return { id: row.id, repository: row.repository, name: row.name, holder: row.holder, heldSince: row.held_since };
}

function toQueueEntry(row: QueueEntryRecord): QueueEntryRow {
  return { id: row.id, environmentId: row.environment_id, workItemId: row.work_item_id, taskToken: row.task_token, queuedAt: row.queued_at };
}

/**
 * The repository's environment of that name, created free on first use, and locked
 * (`SELECT … FOR UPDATE`) until the caller's transaction ends. `db` must be a client inside a
 * transaction for the lock to last; lock the work item's row first, if both are locked.
 */
export async function lockEnvironment(db: Db, repository: string, name: string): Promise<EnvironmentRow> {
  await db.query("INSERT INTO environments (repository, name) VALUES ($1, $2) ON CONFLICT (repository, name) DO NOTHING", [repository, name]);
  const { rows } = await db.query<EnvironmentRecord>(`SELECT ${ENVIRONMENT_COLUMNS} FROM environments WHERE repository = $1 AND name = $2 FOR UPDATE`, [repository, name]);
  return toEnvironment(only(rows, "lockEnvironment"));
}

/**
 * Puts the work item at the end of the environment's queue with its task token. A work item that
 * waits already keeps its place and gets the new token, since a repeated AcquireTest has a new one.
 */
export async function queueForEnvironment(db: Db, environmentId: string, workItemId: string, taskToken: string): Promise<QueueEntryRow> {
  const { rows } = await db.query<QueueEntryRecord>(
    `INSERT INTO environment_queue (environment_id, work_item_id, task_token) VALUES ($1, $2, $3)
     ON CONFLICT (work_item_id) DO UPDATE SET task_token = EXCLUDED.task_token
     RETURNING ${QUEUE_COLUMNS}`,
    [environmentId, workItemId, taskToken],
  );
  return toQueueEntry(only(rows, "queueForEnvironment"));
}

/** The first work item waiting for the environment; undefined if none waits. */
export async function firstInQueue(db: Db, environmentId: string): Promise<QueueEntryRow | undefined> {
  const { rows } = await db.query<QueueEntryRecord>(`SELECT ${QUEUE_COLUMNS} FROM environment_queue WHERE environment_id = $1 ORDER BY id LIMIT 1`, [environmentId]);
  return rows[0] === undefined ? undefined : toQueueEntry(rows[0]);
}

/**
 * Makes the work item the holder of a free environment, from now, and takes it off the queue.
 * Rejects with EnvironmentHeld, changing nothing, while another work item or this one holds it.
 */
export async function holdEnvironment(db: Db, environmentId: string, workItemId: string): Promise<EnvironmentRow> {
  const { rows } = await db.query<EnvironmentRecord>(
    `UPDATE environments SET holder = $2, held_since = clock_timestamp() WHERE id = $1 AND holder IS NULL RETURNING ${ENVIRONMENT_COLUMNS}`,
    [environmentId, workItemId],
  );
  if (rows[0] === undefined) throw new EnvironmentHeld(environmentId);
  await db.query("DELETE FROM environment_queue WHERE work_item_id = $1", [workItemId]);
  return toEnvironment(rows[0]);
}

/**
 * Frees the environment if the work item holds it, and takes the work item off its queue. For a
 * work item that neither holds nor waits it changes nothing, so every stop can call it.
 */
/** One event of a work item: what a step did, for `/status` (add-acceptance-release: the release step). */
export interface EventRow {
  kind: string;
  data: unknown;
  at: Date;
}

export async function recordEvent(db: Db, workItemId: string, kind: string, data: unknown): Promise<void> {
  await db.query("INSERT INTO events (work_item_id, at, kind, data) VALUES ($1, clock_timestamp(), $2, $3::jsonb)", [workItemId, kind, JSON.stringify(data)]);
}

/** The work item's latest event of `kind`; undefined if it has none. */
export async function latestEvent(db: Db, workItemId: string, kind: string): Promise<EventRow | undefined> {
  const { rows } = await db.query<{ kind: string; data: unknown; at: Date }>("SELECT kind, data, at FROM events WHERE work_item_id = $1 AND kind = $2 ORDER BY at DESC, id DESC LIMIT 1", [workItemId, kind]);
  return rows[0];
}

/** Takes the work item out of the environment's queue, keeping it the holder if it is; whether it waited. */
export async function leaveEnvironmentQueue(db: Db, environmentId: string, workItemId: string): Promise<boolean> {
  const left = await db.query("DELETE FROM environment_queue WHERE environment_id = $1 AND work_item_id = $2", [environmentId, workItemId]);
  return (left.rowCount ?? 0) > 0;
}

export async function releaseEnvironment(db: Db, environmentId: string, workItemId: string): Promise<Release> {
  const freed = await db.query("UPDATE environments SET holder = NULL, held_since = NULL WHERE id = $1 AND holder = $2", [environmentId, workItemId]);
  const left = await db.query("DELETE FROM environment_queue WHERE environment_id = $1 AND work_item_id = $2", [environmentId, workItemId]);
  return { held: (freed.rowCount ?? 0) > 0, queued: (left.rowCount ?? 0) > 0 };
}

/** The environment the work item holds; undefined if it holds none. */
export async function heldEnvironment(db: Db, workItemId: string): Promise<EnvironmentRow | undefined> {
  const { rows } = await db.query<EnvironmentRecord>(`SELECT ${ENVIRONMENT_COLUMNS} FROM environments WHERE holder = $1`, [workItemId]);
  return rows[0] === undefined ? undefined : toEnvironment(rows[0]);
}

/** Who holds the repository's environment and who waits for it; an environment never used has neither. Locks nothing. */
export async function environmentStatus(db: Db, repository: string, name: string): Promise<EnvironmentStatus> {
  const holder = await db.query<{ work_item_id: string; issue_number: number; held_since: Date }>(
    `SELECT e.holder AS work_item_id, w.issue_number, e.held_since FROM environments e JOIN work_items w ON w.id = e.holder
     WHERE e.repository = $1 AND e.name = $2`,
    [repository, name],
  );
  const queue = await db.query<{ work_item_id: string; issue_number: number; queued_at: Date }>(
    `SELECT q.work_item_id, w.issue_number, q.queued_at FROM environment_queue q
     JOIN environments e ON e.id = q.environment_id JOIN work_items w ON w.id = q.work_item_id
     WHERE e.repository = $1 AND e.name = $2 ORDER BY q.id`,
    [repository, name],
  );
  const held = holder.rows[0];
  return {
    holder: held === undefined ? undefined : { workItemId: held.work_item_id, issueNumber: held.issue_number, heldSince: held.held_since },
    queue: queue.rows.map((row) => ({ workItemId: row.work_item_id, issueNumber: row.issue_number, queuedAt: row.queued_at })),
  };
}
