/**
 * For tests that need a role's limits (add-reviewer, D9): read from the role's YAML as written,
 * never repeated as numbers in a test.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const ROLES_DIR = resolve(import.meta.dirname, "..");

export interface RoleLimits {
  maxTurns: number;
  maxBudgetUsd: number;
}

/** `maxTurns` and `maxBudgetUsd` of `factory/roles/<file>`, e.g. `reviewer.yaml` or `overlays/question.yaml`. */
export function yamlLimits(file: string, rolesDir: string = ROLES_DIR): RoleLimits {
  const data = parse(readFileSync(join(rolesDir, file), "utf8")) as Partial<RoleLimits>;
  const { maxTurns, maxBudgetUsd } = data;
  if (typeof maxTurns !== "number" || typeof maxBudgetUsd !== "number") throw new Error(`factory/roles/${file} has no maxTurns and maxBudgetUsd`);
  return { maxTurns, maxBudgetUsd };
}
