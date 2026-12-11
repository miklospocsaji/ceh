/**
 * The files of a deploy, to `test` (add-test-deploy design, "Files of a deploy") or to `prod`
 * (add-acceptance-release, decision 14), under
 * `deploys/<change-id>/` in the artifact store, apart from `work-items/*`, so a build task cannot
 * forge them:
 * - `next.json`, written by the worker: the number of the current deploy.
 * - `<n>/input.json`, written by the worker: what the synth task clones and what the deployer
 *   checks the assembly against.
 * - `<n>/synth/outcome.json` and `<n>/deploy/outcome.json`, written last by each task.
 */
import { z } from "zod";

/** The end of a task's output an outcome keeps: 16 KB. */
export const DEPLOY_LOG_LIMIT = 16 * 1024;

/** Why a synth or deployer task failed; CheckTest names the step from it. */
export const DEPLOY_FAILURE_REASONS = ["synth-failed", "no-assembly", "assembly-refused", "deploy-failed"] as const;

const name = z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "a name");

/** `next.json`: the current deploy of the change. */
export const DeployNext = z.strictObject({ deploy: z.int().min(1) });
export type DeployNext = z.infer<typeof DeployNext>;

/** The environments a deploy goes to; each is one of the target's `environments`. */
export const DEPLOY_ENVIRONMENTS = ["test", "prod"] as const;
export type DeployEnvironment = (typeof DEPLOY_ENVIRONMENTS)[number];

/**
 * `<n>/input.json`. The account, region and stacks are not here: the deployer reads them from the
 * target in its image, for the environment named here. Only the worker writes it, so no build
 * task can ask for a production deploy.
 */
export const DeployInput = z.strictObject({
  /** A folder under `targets/` in the image. */
  target: name,
  changeId: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/, "a change id"),
  /** The deploy's number, as in its prefix. */
  deploy: z.int().min(1),
  /** Whose synth command runs and whose stacks the assembly is checked against. */
  environment: z.enum(DEPLOY_ENVIRONMENTS),
  /** What is cloned: the target's `test` branch, which the worker pushed, or for `prod` the default branch. */
  branch: z.string().min(1),
  /** The commit to synthesise, whatever the branch holds later: the merge commit pushed to `test`, or the default branch's head for `prod`. */
  commit: z.string().regex(/^[0-9a-f]{40}$/, "a full commit SHA"),
  /** Cloned with no token. */
  cloneUrl: z.string().min(1),
});
export type DeployInput = z.infer<typeof DeployInput>;

/** `outcome.json` of the synth task and of the deployer task. */
export const DeployOutcome = z
  .strictObject({
    passed: z.boolean(),
    reason: z.enum(DEPLOY_FAILURE_REASONS).optional(),
    /** One line on why it failed, such as the rule an assembly broke. */
    detail: z.string().optional(),
    /** The end of the task's output, at most DEPLOY_LOG_LIMIT characters. */
    log: z.string().max(DEPLOY_LOG_LIMIT),
  })
  .superRefine((outcome, ctx) => {
    if (outcome.passed && outcome.reason !== undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a passed outcome has no reason" });
    if (!outcome.passed && outcome.reason === undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a failed outcome needs a reason" });
  });
export type DeployOutcome = z.infer<typeof DeployOutcome>;
