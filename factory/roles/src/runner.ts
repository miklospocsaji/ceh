/**
 * Runs one attempt of a role as an Agent SDK session: the role's tools, `dontAsk`
 * permissions, project-only settings, the path and read guards, and a child env built from an
 * allowlist, with only the effective auth mode's credential (ADR 0006). Worker roles get the Bash
 * sandbox of ADR 0007. Build roles run only in the build container, with the sandbox off; their
 * write boundary is the diff check after the session (ADR 0011). Every message goes to the
 * Recorder. Anything but a valid result and, for a role that writes, a valid change is an
 * AttemptFailed.
 */
import { execFile } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { query as sdkQuery, type Options, type SDKMessage, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { DENIED_BROWSER_TOOLS, DENY_LIST, RoleConfigError, writableFor, type Role, type RoleConfig } from "./config.ts";
import { createPathGuard, createReadGuard } from "./guard.ts";
import { renderPrompt, type OwnerComment, type OwnerFeedback, type PromptArtifact, type PromptIssue, type RetryEvidence } from "./prompt.ts";

const run = promisify(execFile);

/** The factory's own bin: roles run its pinned openspec, never one from the worktree. */
const FACTORY_BIN = resolve(import.meta.dirname, "../../../node_modules/.bin");
/** All a session inherits from the worker's environment; PATH is handled apart, and LC_* also passes. */
const INHERITED = new Set(["HOME", "TMPDIR", "LANG", "TZ", "NODE_EXTRA_CA_CERTS"]);
/** Per auth mode: the one credential passed to the child, and the `apiKeySource` the init message must report. */
const AUTH = {
  "api-key": { credential: "ANTHROPIC_API_KEY", apiKeySource: "ANTHROPIC_API_KEY" },
  subscription: { credential: "CLAUDE_CODE_OAUTH_TOKEN", apiKeySource: "none" },
} as const;
const RESULT_FAILURES: Record<Exclude<SDKResultMessage["subtype"], "success">, FailureReason> = {
  error_max_turns: "max-turns",
  error_max_budget_usd: "budget",
  error_during_execution: "error",
  error_max_structured_output_retries: "invalid-result",
};

export type FailureReason =
  | "max-turns"
  | "budget"
  | "error"
  | "no-result"
  | "invalid-result"
  | "invalid-change"
  | "auth-mode-mismatch"
  | "config";

export class AttemptFailed extends Error {
  readonly reason: FailureReason;
  readonly evidence: string;

  constructor(reason: FailureReason, evidence: string) {
    super(`attempt failed: ${reason}`);
    this.name = "AttemptFailed";
    this.reason = reason;
    this.evidence = evidence;
  }
}

/**
 * Where every SDK message of an attempt goes; the ledger implements it in add-local-proposal-run.
 * `attemptId`, when the work item names one, binds the message to that attempt: a question session
 * runs while a revision of the same role may run too (add-approval-feedback).
 */
export interface Recorder {
  record(itemId: string, role: string, message: SDKMessage, attemptId?: string): Promise<void>;
}

export interface WorkItem {
  id: string;
  changeId: string;
  /** The work item's worktree: the session's `cwd`. */
  worktree: string;
  issue: PromptIssue;
  changeFiles: PromptArtifact[];
  specs: PromptArtifact[];
  /** The task's new source files, for a role whose globs hold `{taskStubs}`. */
  taskStubs?: readonly string[];
  /** The contract files the task finishes, for its implementer (add-interim-contracts); no other role gets any. */
  contractFiles?: readonly string[];
  /** A prompt the caller rendered, for roles whose input is not the issue (build roles, the classifier). */
  prompt?: string;
  /** The owner's commands for the stage, on a revision of the proposal author or the architect. */
  ownerFeedback?: OwnerFeedback;
  /** The `/resume` text, for the first role that runs after a resume. */
  ownerGuidance?: OwnerComment;
  /** The attempt every message of the session is recorded into; otherwise the role's open attempt. */
  attemptId?: string;
  /**
   * A read-only folder outside the worktree the session may also read (add-reviewer: the
   * reviewer's input folder). The read guard accepts it, and the SDK gets it as an additional
   * directory so the session reads there without a prompt.
   */
  inputDir?: string;
}

/** The shape of the SDK's `query`, so tests can inject a stub. */
export type QueryFn = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export interface RunnerOptions {
  recorder: Recorder;
  /** Defaults to the SDK's `query`. */
  query?: QueryFn;
  /** The parent env the child env is built from; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Where this runner runs; defaults to the worker. Only the build entry point passes `build`
   * (ADR 0011), and only the QA entry point `qa` (add-qa-explorer, ADR 0019).
   */
  container?: "worker" | "build" | "qa";
  /**
   * The MCP servers the caller started for this runner's sessions, by name (the QA task: one
   * browser server per viewport). A session gets only those its role names.
   */
  mcpServers?: Record<string, McpServerConfig>;
}

/** An MCP server as the SDK takes it. */
export type McpServerConfig = NonNullable<Options["mcpServers"]>[string];

/** Resolves to the role's parsed result; rejects with AttemptFailed. */
export type RunRole = (role: Role, item: WorkItem, evidence?: RetryEvidence) => Promise<unknown>;

export function createRunner(options: RunnerOptions): RunRole {
  const { recorder, query = sdkQuery, env = process.env, container = "worker", mcpServers = {} } = options;

  return async (role, item, evidence) => {
    if (role.runsIn === "build" && container !== "build") {
      throw new RoleConfigError(role.name, "runsIn", `role ${role.name} runs only in the build container`);
    }
    if (role.runsIn === "qa" && container !== "qa") {
      throw new RoleConfigError(role.name, "runsIn", `role ${role.name} runs only in the QA container`);
    }
    // The QA container runs a browser on agent-written pages and holds the QA login: no other role runs there.
    if (container === "qa" && role.runsIn !== "qa") {
      throw new RoleConfigError(role.name, "runsIn", `role ${role.name} does not run in the QA container, which runs only QA roles`);
    }
    const servers = sessionServers(role, mcpServers);
    const authMode = effectiveAuthMode(role, env);
    const auth = AUTH[authMode];
    const baseEnv = childEnv(env);
    const credential = env[auth.credential];
    const abortController = new AbortController();
    const session = query({
      prompt: item.prompt ?? renderPrompt(evidence === undefined ? item : { ...item, evidence }),
      options: {
        cwd: item.worktree,
        model: role.model,
        effort: role.effort,
        systemPrompt: role.prompt,
        tools: role.tools.filter((tool) => !isAgentTool(tool)),
        allowedTools: role.allow.filter((rule) => !isAgentTool(rule)),
        // Whatever the allowlist: git push, network and install commands (design.md), and for a
        // QA role the browser tools that run page scripts or read headers or config (decision 12).
        disallowedTools: [...DENY_LIST, ...Object.keys(servers).flatMap((server) => DENIED_BROWSER_TOOLS.map((tool) => `mcp__${server}__${tool}`))],
        permissionMode: "dontAsk",
        // A QA role has no project to load (its cwd is an empty working folder), only its own
        // servers, and no claude.ai connector, which a token with that scope would fetch.
        ...(role.runsIn === "qa"
          ? { settingSources: [], mcpServers: servers, strictMcpConfig: true, settings: { disableClaudeAiConnectors: true } }
          : { settingSources: ["project" as const] }),
        skills: role.skills,
        maxTurns: role.maxTurns,
        maxBudgetUsd: role.maxBudgetUsd,
        // The CLI validates --json-schema as draft-07 and rejects zod's default 2020-12 `$schema`.
        outputFormat: { type: "json_schema", schema: z.toJSONSchema(role.schema, { target: "draft-07" }) },
        hooks: {
          PreToolUse: [
            {
              matcher: "Edit|Write|NotebookEdit",
              // A guard that throws or answers invalidly blocks the call; the SDK's default lets it go ahead.
              onFailure: "block",
              hooks: [createPathGuard({ role: role.name, worktree: item.worktree, writable: writableFor(role, item.changeId, item.taskStubs, item.contractFiles) })],
            },
            {
              matcher: "Read|Grep|Glob",
              onFailure: "block",
              hooks: [createReadGuard({ role: role.name, worktree: item.worktree, inputDir: item.inputDir })],
            },
          ],
        },
        ...(item.inputDir === undefined ? {} : { additionalDirectories: [item.inputDir] }),
        sandbox: sandboxFor(role, item),
        env: credential === undefined ? baseEnv : { ...baseEnv, [auth.credential]: credential },
        abortController,
      },
    });

    let result: SDKResultMessage | undefined;
    try {
      for await (const message of session) {
        await recorder.record(item.id, role.name, message, item.attemptId);
        if (message.type === "system" && message.subtype === "init" && message.apiKeySource !== auth.apiKeySource) {
          // Before any tool runs: stop the session and take nothing more from it.
          abortController.abort();
          throw new AttemptFailed(
            "auth-mode-mismatch",
            `role ${role.name} runs in ${authMode} mode (apiKeySource ${auth.apiKeySource}), but the session reported apiKeySource ${message.apiKeySource}`,
          );
        }
        if (message.type === "result") result = message;
      }
    } catch (error) {
      if (error instanceof AttemptFailed) throw error;
      // The SDK throws after an error result; the result itself classifies the attempt.
      if (result === undefined) throw new AttemptFailed("error", error instanceof Error ? error.message : String(error));
    }

    if (result === undefined) throw new AttemptFailed("no-result", "the session ended without a result message");
    if (result.subtype !== "success") throw new AttemptFailed(RESULT_FAILURES[result.subtype], [result.subtype, ...result.errors].join("\n"));
    if (result.is_error) throw new AttemptFailed("error", result.result);
    if (result.structured_output === undefined) throw new AttemptFailed("invalid-result", "the result has no structured output");

    const parsed = role.schema.safeParse(result.structured_output);
    if (!parsed.success) throw new AttemptFailed("invalid-result", z.prettifyError(parsed.error));

    // A role that writes nothing cannot have broken the change.
    if (role.writable.length > 0) await validateChange(item, baseEnv);
    return parsed.data;
  };
}

/**
 * Worker roles: ADR 0007's sandbox, so Bash cannot write anywhere in the worktree and files change
 * only through the guarded tools. Build roles: off, set explicitly, since bubblewrap cannot start
 * on Fargate; the diff check is their write boundary (ADR 0011).
 */
function sandboxFor(role: Role, item: WorkItem): NonNullable<Options["sandbox"]> {
  // The QA role has no Bash at all; its container is the boundary (ADR 0019).
  if (role.runsIn === "build" || role.runsIn === "qa") return { enabled: false };
  return {
    enabled: true,
    failIfUnavailable: true,
    // The SDK default (true) auto-approves every sandboxed command and bypasses the role's Bash allowlist.
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    filesystem: { denyWrite: [item.worktree] },
  };
}

/**
 * The MCP servers a session gets: exactly those its role names, from the caller's, each loaded
 * into the first prompt (`alwaysLoad`), since tool search would hide them behind a tool the role
 * does not have. A role that names a server the caller did not start is a config error.
 */
function sessionServers(role: Role, given: Readonly<Record<string, McpServerConfig>>): Record<string, McpServerConfig> {
  const names = role.mcpServers ?? [];
  const missing = names.filter((name) => !Object.hasOwn(given, name));
  if (missing.length > 0) throw new RoleConfigError(role.name, "mcpServers", `role ${role.name} uses the MCP servers ${missing.join(", ")}, which this runner was not given`);
  return Object.fromEntries(names.map((name) => [name, { ...given[name], alwaysLoad: true } as McpServerConfig]));
}

/** FACTORY_AUTH_MODE if set, otherwise the role's config. The value is not echoed, in case a secret was set there by mistake. */
export function effectiveAuthMode(role: Pick<Role, "authMode">, env: Record<string, string | undefined>): RoleConfig["authMode"] {
  const override = env["FACTORY_AUTH_MODE"];
  if (override === undefined) return role.authMode;
  if (override === "api-key" || override === "subscription") return override;
  throw new AttemptFailed("config", "FACTORY_AUTH_MODE must be api-key or subscription");
}

/** Only the allowlisted variables of the parent env, with OpenSpec quiet and the factory's bin first on PATH. The caller adds the credential. */
function childEnv(parent: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && (INHERITED.has(key) || key.startsWith("LC_"))) env[key] = value;
  }
  env["OPENSPEC_TELEMETRY"] = "0";
  env["PATH"] = [FACTORY_BIN, ...(parent["PATH"] ? [parent["PATH"]] : [])].join(delimiter);
  return env;
}

/** Roles never get the Agent tool, so they cannot start subagents. */
function isAgentTool(rule: string): boolean {
  return rule === "Agent" || rule.startsWith("Agent(");
}

/**
 * `openspec validate <id> --strict` on the worktree, run by the runner itself with its own node
 * on PATH for the bin shim. A failure carries openspec's JSON report as evidence.
 */
async function validateChange(item: WorkItem, baseEnv: Record<string, string>): Promise<void> {
  const env = { ...baseEnv, PATH: [dirname(process.execPath), baseEnv["PATH"]].join(delimiter) };
  try {
    await run(join(FACTORY_BIN, "openspec"), ["validate", item.changeId, "--strict", "--json", "--no-interactive"], { cwd: item.worktree, env });
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim() !== "") throw new AttemptFailed("invalid-change", stdout.trim());
    throw new AttemptFailed("error", `openspec validate ${item.changeId} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
