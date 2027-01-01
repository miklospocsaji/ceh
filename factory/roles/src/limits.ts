/**
 * Naming the limit a session stopped on (add-reviewer, D9). Each role's `maxTurns` and
 * `maxBudgetUsd` are one line each in its YAML; when a session stops on one, the escalation and
 * `/status` say which role, which limit, its value and the file that sets it, so it is clear
 * which line to raise. The values come from the loaded role, never from a literal. A role's mode
 * with limits of its own has them in a file beside its overlay, which `readModeLimits` reads.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { RoleConfigError, type Role } from "./config.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

/** The lines a mode's own limits file must have; a mode can add its own. */
export const ModeLimits = z.strictObject({
  maxTurns: z.int().positive(),
  maxBudgetUsd: z.number().positive(),
});
export type ModeLimits = z.infer<typeof ModeLimits>;

export interface ModeOptions {
  /** The repository root the mode's YAML is read from; defaults to this repository. */
  root?: string;
}

/** The limits in `file`, validated by `schema`; a RoleConfigError for `mode` names the file. */
export function readModeLimits<T>(mode: string, file: string, schema: z.ZodType<T>, options: ModeOptions = {}): T {
  let data: unknown;
  try {
    data = parse(readFileSync(join(options.root ?? REPO_ROOT, file), "utf8"));
  } catch (error) {
    throw new RoleConfigError(mode, "config", `${file} cannot be read: ${String(error)}`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new RoleConfigError(mode, issue?.path.join(".") || "config", `${file}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

export type LimitedRole = Pick<Role, "name" | "maxTurns" | "maxBudgetUsd" | "configFile">;

/** The file that sets the role's limits: its YAML, or the one beside the overlay for a mode with its own limits. */
export function limitsFile(role: Pick<Role, "name" | "configFile">): string {
  return role.configFile ?? `factory/roles/${role.name}.yaml`;
}

/** The sentence for a session stopped on `max-turns` or `budget`; undefined for any other failure reason. */
export function limitMessage(role: LimitedRole, reason: string | undefined): string | undefined {
  const file = limitsFile(role);
  if (reason === "max-turns") return `The \`${role.name}\` role stopped at its \`maxTurns\` of ${String(role.maxTurns)}, set in \`${file}\`. Raise that line to give it more turns.`;
  if (reason === "budget") return `The \`${role.name}\` role stopped at its \`maxBudgetUsd\` of $${role.maxBudgetUsd.toFixed(2)}, set in \`${file}\`. Raise that line to give it more budget.`;
  return undefined;
}
