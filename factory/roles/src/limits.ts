/**
 * Naming the limit a session stopped on (add-reviewer, D9). Each role's `maxTurns` and
 * `maxBudgetUsd` are one line each in its YAML; when a session stops on one, the escalation and
 * `/status` say which role, which limit, its value and the file that sets it, so it is clear
 * which line to raise. The values come from the loaded role, never from a literal.
 */
import type { Role } from "./config.ts";

export type LimitedRole = Pick<Role, "name" | "maxTurns" | "maxBudgetUsd" | "configFile">;

/** The file that sets the role's limits: its YAML, or the overlay's for a question session. */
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
