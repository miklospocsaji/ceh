import { z } from "zod";

/** The checks a gates run can report (add-build-gates design.md). */
export const GATE_CHECKS = ["typecheck", "lint", "unit", "spec", "coverage", "red"] as const;

/** The most a check's output may hold: 16 KB, counted in UTF-8 bytes. */
const OUTPUT_BYTES = 16 * 1024;

const GateTest = z.strictObject({
  file: z.string(),
  name: z.string(),
  /** `timeout`: in the red check, a test of the task that failed only by its timeout (add-test-defect-route). */
  problem: z.enum(["passed", "failed", "load-error", "missing", "timeout"]),
});

/** A test of the task that the red check accepted as passing already, since its author declared it. */
const AcceptedTest = z.strictObject({
  file: z.string(),
  /** Its full name, as in `GateTest`. */
  name: z.string(),
  scenario: z.string(),
  /** The test author's own words, so untrusted. */
  reason: z.string(),
});

const GateCheck = z.strictObject({
  name: z.enum(GATE_CHECKS),
  passed: z.boolean(),
  /** null for checks that run in process (coverage, red). */
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  output: z
    .string()
    .refine((output) => new TextEncoder().encode(output).length <= OUTPUT_BYTES, "at most 16 KB")
    .optional(),
  /** coverage and red: the scenario titles no test names. */
  missing: z.array(z.string()).optional(),
  tests: z.array(GateTest).optional(),
  /** red, outside a fix round: the declared tests it accepted. Results stored before fix-red-gate-built-scenarios have none. */
  alreadyPassing: z.array(AcceptedTest).optional(),
});

/**
 * `gates.json`: the result of the red or green gates for one task of a change, or of the base
 * gates for a commit with no task (add-interim-contracts).
 */
export const GatesResult = z
  .strictObject({
    mode: z.enum(["red", "green", "base"]),
    changeId: z.string().min(1),
    /** Set in red and green mode, and only there. */
    taskId: z.string().min(1).optional(),
    passed: z.boolean(),
    /** Set when the red gate ran in its fix-round form, where the task's tests may already pass (add-reviewer). */
    fixRound: z.literal(true).optional(),
    checks: z.array(GateCheck),
  })
  .superRefine((result, ctx) => {
    if (result.mode === "base" && result.taskId !== undefined) ctx.addIssue({ code: "custom", path: ["taskId"], message: "the base gates have no task" });
    if (result.mode !== "base" && result.taskId === undefined) ctx.addIssue({ code: "custom", path: ["taskId"], message: `the ${result.mode} gates need a task id` });
  });

export type GatesResult = z.infer<typeof GatesResult>;
export type GateCheck = z.infer<typeof GateCheck>;
