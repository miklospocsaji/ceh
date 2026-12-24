/**
 * The reviewer's modes at acceptance (add-acceptance-release, decisions 3 and 10): its revision
 * mode maps an owner's `/revise` onto the plan's tasks. It is the reviewer as for a review, with
 * the same model, effort, tools, limits and auth mode, read-only, with `overlays/revise.md` after its
 * prompt and a result that must be `changes-requested`. Its question mode is `questionRole` of
 * the reviewer.
 */
import { CodeReviewRevisionResult } from "@ceh/factory-artifacts";
import { RoleConfigSchema, type Role } from "./config.ts";
import { overlay } from "./prompt.ts";

/** The reviewer in revision mode. */
export function reviewerRevisionRole(reviewer: Role): Role {
  const config = RoleConfigSchema.parse({
    name: reviewer.name,
    model: reviewer.model,
    effort: reviewer.effort,
    runsIn: reviewer.runsIn,
    tools: reviewer.tools,
    allow: reviewer.allow,
    writable: reviewer.writable,
    skills: reviewer.skills,
    maxTurns: reviewer.maxTurns,
    maxBudgetUsd: reviewer.maxBudgetUsd,
    resultSchema: "code-review-revision-result",
    authMode: reviewer.authMode,
  });
  return { ...config, prompt: `${reviewer.prompt}\n\n${overlay("revise")}`, schema: CodeReviewRevisionResult, ...(reviewer.configFile === undefined ? {} : { configFile: reviewer.configFile }) };
}
