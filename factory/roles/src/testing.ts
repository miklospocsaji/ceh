/**
 * For tests that need a role's model, limits or effort (add-reviewer, D9): read from the role's YAML as written,
 * never repeated in a test.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { Effort, type RoleConfig } from "./config.ts";

const ROLES_DIR = resolve(import.meta.dirname, "..");

export interface RoleLimits {
  maxTurns: number;
  maxBudgetUsd: number;
  effort: RoleConfig["effort"];
}

/** `model` of `factory/roles/<file>`, e.g. `reviewer.yaml`. */
export function yamlModel(file: string, rolesDir: string = ROLES_DIR): string {
  const { model } = parse(readFileSync(join(rolesDir, file), "utf8")) as Partial<RoleConfig>;
  if (typeof model !== "string") throw new Error(`factory/roles/${file} lacks a model`);
  return model;
}

/** `maxTurns`, `maxBudgetUsd` and `effort` of `factory/roles/<file>`, e.g. `reviewer.yaml` or `overlays/question.yaml`. */
export function yamlLimits(file: string, rolesDir: string = ROLES_DIR): RoleLimits {
  const data = parse(readFileSync(join(rolesDir, file), "utf8")) as Partial<RoleLimits>;
  const { maxTurns, maxBudgetUsd } = data;
  const effort = Effort.safeParse(data.effort);
  if (typeof maxTurns !== "number" || typeof maxBudgetUsd !== "number" || !effort.success) throw new Error(`factory/roles/${file} lacks maxTurns, maxBudgetUsd or a known effort`);
  return { maxTurns, maxBudgetUsd, effort: effort.data };
}
