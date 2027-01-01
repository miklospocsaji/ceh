/**
 * Loads a role for a target: `factory/roles/<role>.yaml`, validated with zod, plus its prompt
 * from `factory/roles/<role>.md`, which is never in `.claude/agents` (ADR 0012). The role files
 * name no target: their `{target.…}` placeholders are filled from the target's config (ADR 0014).
 * An invalid config, a missing prompt or a placeholder the target cannot fill throws a
 * RoleConfigError naming the role and the field, before any session starts.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resultSchemas } from "@ceh/factory-artifacts";
import { revisionDocuments, type Target } from "@ceh/factory-target";
import { escape } from "minimatch";
import { parse } from "yaml";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHANGE_ID = "{changeId}";
const TASK_STUBS = "{taskStubs}";
/** A whole `writable` entry: the role's globs from the target. */
const TARGET_WRITABLE = "{target.writable}";
/** The role whose paths in the target's config are only for its mode at acceptance (`proposalRevisionRole`), so loading it gives it none of them. */
const PROPOSAL_AUTHOR = "proposal-author";
/** Any placeholder a target fills, resolved or not. */
const TARGET_PLACEHOLDER = /\{target\.[^}]*\}/g;

/** True for the Bash tool and for any `Bash(...)` rule. */
const isBash = (entry: string): boolean => entry === "Bash" || entry.startsWith("Bash(");

/**
 * Bash rules the runner denies in every session, whatever the role's allowlist (SDK
 * `disallowedTools`; deny wins over allow). They match command strings, so they stop the
 * model's own commands, not code those commands run (design.md, accepted risks).
 */
export const DENY_LIST: readonly string[] = [
  "Bash(git push:*)",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "Bash(ssh:*)",
  "Bash(scp:*)",
  "Bash(nc:*)",
  "Bash(pnpm add:*)",
  "Bash(pnpm install:*)",
  "Bash(npm:*)",
  "Bash(npx:*)",
];

/** The command prefix each denied rule matches. */
const DENIED_COMMANDS = DENY_LIST.map((rule) => rule.slice("Bash(".length, -":*)".length));

/**
 * The denied command an allow rule would grant, if any: a bare `Bash` grants all; a rule with a
 * wildcard grants every command starting with the part before it; a rule without one grants that
 * command. It overlaps when one side's prefix starts with the other's.
 */
function deniedBy(rule: string): string | undefined {
  if (rule === "Bash") return DENIED_COMMANDS[0];
  if (!rule.startsWith("Bash(") || !rule.endsWith(")")) return undefined;
  const body = rule.slice("Bash(".length, -1);
  const star = body.indexOf("*");
  if (star === -1) return DENIED_COMMANDS.find((command) => body.startsWith(command));
  const prefix = body.slice(0, star).replace(/:$/, "");
  return DENIED_COMMANDS.find((command) => command.startsWith(prefix) || prefix.startsWith(command));
}

/** Built-in tools a role in the QA container may never have: it writes nothing, runs nothing and fetches nothing (add-qa-explorer). */
const QA_FORBIDDEN_TOOLS: readonly string[] = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent"];

/**
 * Browser tools no role may have (add-qa-explorer design, decision 12), by Playwright MCP 0.0.86's
 * names: a page script or code in the server (which could read the tokens from `localStorage`), a
 * request's full headers (the bearer token), the resolved config (`secrets` included). The runner
 * denies them on every server whatever a role's allowlist says.
 */
export const DENIED_BROWSER_TOOLS: readonly string[] = ["browser_evaluate", "browser_run_code_unsafe", "browser_run_code", "browser_network_request", "browser_network_requests", "browser_get_config"];
/** Any browser tool whose name says it runs code or reads requests, config, cookies or storage state. */
const DENIED_BROWSER_TOOL = /evaluate|run_code|network|config|storage|cookie|state/;

/** A pre-approved MCP tool, named exactly: `mcp__<server>__<tool>`, with no wildcard. */
const MCP_RULE = /^mcp__([a-z][a-z0-9-]*)__([a-z][a-z0-9_]*)$/;
const SERVER_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * How hard the model thinks, by the SDK's levels. Required wherever a session is configured, with
 * no default: the model's own default differs by model (upgrade-role-models design, decision 2).
 */
export const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const RoleConfigSchema = z.strictObject({
  name: z.string().min(1),
  model: z.string().min(1),
  effort: Effort,
  /**
   * Where the role may run: the worker, the build container that alone runs Bash (ADR 0011), or
   * the QA container that alone runs a browser (add-qa-explorer, ADR 0019).
   */
  runsIn: z.enum(["worker", "build", "qa"]),
  /** The role's whole tool set, passed to SDK `tools`. */
  tools: z.array(z.string().min(1)),
  /** Pre-approved calls, passed to SDK `allowedTools`. */
  allow: z.array(z.string().min(1)),
  /**
   * Globs relative to the worktree; `{changeId}` is filled in per work item. A `!` glob excludes
   * what it matches. The entry `{taskStubs}` stands for the task's new source files, and the
   * entry `{target.writable}` for the role's globs in the target's config. Empty means read-only.
   */
  writable: z.array(z.string().min(1)),
  skills: z.array(z.string().min(1)),
  maxTurns: z.int().positive(),
  maxBudgetUsd: z.number().positive(),
  resultSchema: z.string().refine((id) => Object.hasOwn(resultSchemas, id), "unknown result schema"),
  authMode: z.enum(["api-key", "subscription"]),
  /**
   * The MCP servers whose tools a `qa` role may use, by the names the QA task gives them
   * (`desktop`, `mobile`). Each tool is pre-approved by name in `allow`; no other role has any.
   */
  mcpServers: z.array(z.string().regex(SERVER_NAME, "must be a server name")).optional(),
}).superRefine((config, ctx) => {
  for (const rule of config.allow) {
    const denied = deniedBy(rule);
    if (denied !== undefined) ctx.addIssue({ code: "custom", path: ["allow"], message: `${rule} would allow ${denied}, which the runner always denies` });
  }
  if (config.runsIn === "qa") {
    qaProblems(config, ctx);
    return;
  }
  if ((config.mcpServers ?? []).length > 0) ctx.addIssue({ code: "custom", path: ["mcpServers"], message: "only a role that runs in the QA container has MCP servers" });
  for (const rule of [...config.tools, ...config.allow].filter((entry) => entry.startsWith("mcp__"))) {
    ctx.addIssue({ code: "custom", path: ["allow"], message: `${rule}: only a role that runs in the QA container has MCP tools` });
  }
  // Bash runs only in the build container: the worker holds every factory secret (ADR 0011).
  if (config.runsIn !== "worker") return;
  if (config.tools.some(isBash)) ctx.addIssue({ code: "custom", path: ["tools"], message: "a role that runs in the worker cannot have Bash" });
  if (config.allow.some(isBash)) ctx.addIssue({ code: "custom", path: ["allow"], message: "a role that runs in the worker cannot pre-approve Bash" });
});

/**
 * A role in the QA container (add-qa-explorer design, "Roles"): no tool that writes, runs or
 * fetches, no writable path, at least one MCP server, and every pre-approved call either one of
 * its built-in tools or a browser tool of one of its servers named exactly. A server-wide rule,
 * a wildcard, or a tool that runs a page script or reads headers, config or storage is refused.
 */
function qaProblems(config: { tools: string[]; allow: string[]; writable: string[]; mcpServers?: string[] | undefined }, ctx: z.RefinementCtx): void {
  const servers = config.mcpServers ?? [];
  if (servers.length === 0) ctx.addIssue({ code: "custom", path: ["mcpServers"], message: "a role that runs in the QA container names the MCP servers whose tools it uses" });
  for (const tool of config.tools.filter((entry) => QA_FORBIDDEN_TOOLS.includes(entry) || isBash(entry) || entry.startsWith("mcp__"))) {
    ctx.addIssue({ code: "custom", path: ["tools"], message: `a role that runs in the QA container cannot have ${tool}` });
  }
  if (config.writable.length > 0) ctx.addIssue({ code: "custom", path: ["writable"], message: "a role that runs in the QA container writes nothing" });
  for (const rule of config.allow) {
    if (!rule.startsWith("mcp__")) {
      if (!config.tools.includes(rule)) ctx.addIssue({ code: "custom", path: ["allow"], message: `${rule} is none of the role's tools` });
      continue;
    }
    const match = MCP_RULE.exec(rule);
    const [, server, tool] = match ?? [];
    if (server === undefined || tool === undefined) {
      ctx.addIssue({ code: "custom", path: ["allow"], message: `${rule} must name one tool of one server, as mcp__<server>__<tool>, with no wildcard` });
    } else if (!servers.includes(server)) {
      ctx.addIssue({ code: "custom", path: ["allow"], message: `${rule} names the server ${server}, which is not among the role's mcpServers` });
    } else if (DENIED_BROWSER_TOOLS.includes(tool) || DENIED_BROWSER_TOOL.test(tool)) {
      ctx.addIssue({ code: "custom", path: ["allow"], message: `${rule} runs a page script or reads requests, config or storage, which no role may` });
    }
  }
}

export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export interface Role extends RoleConfig {
  /** The system prompt: `factory/roles/<role>.md`, with any frontmatter stripped. */
  prompt: string;
  schema: z.ZodType;
  /** The repository-relative file that sets `maxTurns`, `maxBudgetUsd` and `effort` (D9); `factory/roles/<role>.yaml` when unset. */
  configFile?: string;
}

export class RoleConfigError extends Error {
  readonly role: string;
  readonly field: string;

  constructor(role: string, field: string, detail: string) {
    super(`role ${role}: invalid ${field}: ${detail}`);
    this.name = "RoleConfigError";
    this.role = role;
    this.field = field;
  }
}

export interface LoadRoleOptions {
  /** The repository (or worktree) root; defaults to this repo. */
  root?: string;
}

export async function loadRole(name: string, target: Target, options: LoadRoleOptions = {}): Promise<Role> {
  const root = options.root ?? REPO_ROOT;
  const configPath = join("factory/roles", `${name}.yaml`);
  const promptPath = join("factory/roles", `${name}.md`);

  const raw = await readText(name, "config", root, configPath);
  let data: unknown;
  try {
    data = parse(raw);
  } catch (error) {
    throw new RoleConfigError(name, "config", `${configPath} is not valid YAML: ${String(error)}`);
  }

  // Checked twice: as written, for its shape, and resolved for the target, so the deny list
  // also covers the commands the target brings.
  const written = checked(name, data);
  if (written.name !== name) {
    throw new RoleConfigError(name, "name", `${configPath} names the role ${written.name}`);
  }
  const globs = name === PROPOSAL_AUTHOR ? undefined : target.writable[name];
  if (globs !== undefined && !written.writable.includes(TARGET_WRITABLE)) {
    throw new RoleConfigError(name, "writable", `target ${target.name} gives the role writable paths, but ${configPath} has no ${TARGET_WRITABLE} entry`);
  }
  const values = targetValues(target);
  const config = checked(name, {
    ...written,
    allow: written.allow.map((rule) => fill(name, "allow", rule, values)),
    writable: written.writable.flatMap((glob) => (glob === TARGET_WRITABLE ? (globs ?? []) : [fill(name, "writable", glob, values)])),
  });

  const prompt = fill(name, "prompt", stripFrontmatter(await readText(name, "prompt", root, promptPath)), values);
  const schema = resultSchemas[config.resultSchema];
  if (schema === undefined) throw new RoleConfigError(name, "resultSchema", "unknown result schema");
  return { ...config, prompt, schema, configFile: configPath };
}

function checked(name: string, data: unknown): RoleConfig {
  const parsed = RoleConfigSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new RoleConfigError(name, issue?.path.join(".") || "config", issue?.message ?? "invalid");
}

/** What each `{target.…}` placeholder stands for. A role's globs, and the documents a revision may correct, read as code spans, for the prompts. */
function targetValues(target: Target): Map<string, string> {
  const values = new Map([
    ["{target.name}", target.name],
    ["{target.repository}", target.repository],
    ["{target.contracts}", target.contracts.replace(/\/$/, "")],
    ["{target.typecheck}", target.commands.typecheck],
    ["{target.lint}", target.commands.lint],
    ["{target.unit}", target.commands.unit],
    ["{target.revisionDocuments}", codeSpans(revisionDocuments(target)) || "no document"],
  ]);
  for (const [role, globs] of Object.entries(target.writable)) {
    values.set(`{target.writable.${role}}`, codeSpans(globs));
  }
  return values;
}

const codeSpans = (paths: readonly string[]): string => paths.map((path) => `\`${path}\``).join(", ");

/** `text` with its placeholders filled; one the target has no value for fails the load. */
function fill(role: string, field: string, text: string, values: ReadonlyMap<string, string>): string {
  return text.replaceAll(TARGET_PLACEHOLDER, (placeholder) => {
    const value = values.get(placeholder);
    if (value === undefined) throw new RoleConfigError(role, field, `the target has no value for ${placeholder}`);
    return value;
  });
}

/** What a role may write in one work item, worktree-relative. A path that matches either is writable (`isWritable`). */
export interface WritablePaths {
  /** Globs; a `!` glob excludes what it matches from the others. */
  globs: readonly string[];
  /** Files compared literally, which no `!` glob excludes: the contracts a task finishes (add-interim-contracts, decision 5). */
  files: readonly string[];
}

/**
 * The role's writable paths for one work item: its globs with `{changeId}` filled in, and the entry
 * `{taskStubs}` replaced by the given files, each matched literally. With no stubs, the entry is
 * dropped. `contractFiles` are the contract files the task may write, for the implementer only.
 */
export function writableFor(role: Pick<RoleConfig, "writable">, changeId: string, taskStubs: readonly string[] = [], contractFiles: readonly string[] = []): WritablePaths {
  const globs = role.writable.flatMap((glob) =>
    glob === TASK_STUBS ? taskStubs.map((file) => escape(file)) : [glob.replaceAll(CHANGE_ID, changeId)],
  );
  return { globs, files: [...contractFiles] };
}

export function stripFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text);
  return (match ? text.slice(match[0].length) : text).trim();
}

async function readText(role: string, field: string, root: string, path: string): Promise<string> {
  try {
    return await readFile(join(root, path), "utf8");
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : String(error);
    throw new RoleConfigError(role, field, `${path} is ${reason}`);
  }
}
