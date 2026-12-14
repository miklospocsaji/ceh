/**
 * The QA explorer's report and the files of a QA run (add-qa-explorer design, "Files of a QA
 * run"), under `qa/<change-id>/` in the artifact store, apart from `work-items/*` and `deploys/*`,
 * so no build, synth or deployer task can forge them:
 * - `next.json`, written by the worker: the number of the current QA attempt.
 * - `<n>/input.json`, written by the worker: what the QA explorer may know. No diff, no code.
 * - `<n>/output/…`, written by the QA task: the screenshots, `messages.jsonl`, `report.json` if
 *   the session's result parsed, and last `outcome.json`.
 */
import { z } from "zod";

const text = z.string().min(1);

/** The viewports QA knows: desktop 1280×800, and mobile 390×844 with touch. */
export const QA_VIEWPORTS = ["desktop", "mobile"] as const;
export type QaViewport = (typeof QA_VIEWPORTS)[number];

/** A screenshot as the browser tool named it, in its viewport's output folder: a plain `.png` file name. */
const screenshotName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png$/, "a .png file name with no folder");

/**
 * Why a scenario was skipped (add-release-checks, decision 6): no browser can observe it, it needs
 * a file QA was not given, its situation cannot be arranged, or it is about the other viewport.
 */
export const QA_SKIP_REASONS = ["not-observable", "missing-file", "cannot-arrange", "other-viewport"] as const;
export type QaSkipReason = (typeof QA_SKIP_REASONS)[number];

/** One scenario on one viewport. A skipped scenario needs a reason, and a note that says more. */
const QaScenario = z
  .strictObject({
    /** The scenario's exact title, as the delta specs have it. */
    scenario: text,
    viewport: z.enum(QA_VIEWPORTS),
    /**
     * `blocked`: the page did not load, or showed the user signed out; `skipped`: it cannot be
     * checked here, for `skipReason`; `unchecked`: QA could have checked it but did not.
     */
    status: z.enum(["pass", "fail", "blocked", "skipped", "unchecked"]),
    /** Null unless the status is `skipped`; on every entry, so structured output always has it. */
    skipReason: z.enum(QA_SKIP_REASONS).nullable(),
    steps: z.array(text),
    screenshots: z.array(screenshotName),
    note: z.string(),
  })
  .refine((entry) => entry.status !== "skipped" || entry.note.trim() !== "", { message: "a skipped scenario needs a note that says why", path: ["note"] })
  .refine((entry) => (entry.status === "skipped") === (entry.skipReason !== null), { message: "a skipped scenario needs a skip reason, and any other has null", path: ["skipReason"] });

/** A finding, with severity as in a review, and the scenario it belongs to or null. */
export const QaFinding = z.strictObject({
  severity: z.enum(["blocker", "major", "minor"]),
  location: text,
  summary: text,
  scenario: text.nullable(),
});
export type QaFinding = z.infer<typeof QaFinding>;

/**
 * `report.json`, the QA explorer's result. `issues` exactly when a scenario failed or was blocked,
 * or a finding is a blocker or major. CheckQA also checks it against the change and the uploads,
 * and refuses one that is otherwise clean with a scenario `unchecked`.
 */
export const QaReport = z
  .strictObject({
    verdict: z.enum(["clean", "issues"]),
    scenarios: z.array(QaScenario).min(1),
    findings: z.array(QaFinding),
  })
  .superRefine((report, ctx) => {
    const issues =
      report.scenarios.some((entry) => entry.status === "fail" || entry.status === "blocked") || report.findings.some((finding) => finding.severity !== "minor");
    if (issues && report.verdict === "clean") ctx.addIssue({ code: "custom", path: ["verdict"], message: "clean, but a scenario failed or was blocked, or a finding is a blocker or major" });
    if (!issues && report.verdict === "issues") ctx.addIssue({ code: "custom", path: ["verdict"], message: "issues, but no scenario failed or was blocked and no finding is a blocker or major" });
  });
export type QaReport = z.infer<typeof QaReport>;

const name = z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "a name");

/** `next.json`: the current QA attempt of the change. */
export const QaNext = z.strictObject({ attempt: z.int().min(1) });
export type QaNext = z.infer<typeof QaNext>;

/**
 * `<n>/input.json`. The origins, viewports and sign-in are not here: the QA task reads them from
 * the target in its image, never from anything the worker or the session wrote.
 */
export const QaInput = z.strictObject({
  /** A folder under `targets/` in the image. */
  target: name,
  changeId: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/, "a change id"),
  /** The attempt's number, as in its prefix. */
  attempt: z.int().min(1),
  /** The commit deployed to `test`. */
  commit: z.string().regex(/^[0-9a-f]{40}$/, "a full commit SHA"),
  /** The target's web URL, from `target.yaml`. */
  web: z.url({ protocol: /^https$/ }),
  issue: z.strictObject({ number: z.int().positive(), title: z.string(), body: z.string() }),
  /** `proposal.md` at the reviewed head. */
  proposal: z.string(),
  /** The delta specs at the reviewed head. */
  specs: z.array(z.strictObject({ capability: name, content: z.string() })).min(1),
  /** Every scenario title of the delta specs, once each: the QA plan. */
  scenarios: z
    .array(text)
    .min(1)
    .refine((titles) => new Set(titles).size === titles.length, "must not list a scenario twice"),
  /** On a retry: why the QA run's previous attempt failed, and its evidence. */
  evidence: z.strictObject({ reason: text, evidence: z.string() }).optional(),
});
export type QaInput = z.infer<typeof QaInput>;

/** Why a QA attempt failed: the scripted sign-in, or the session as the runner names it. */
export const QA_FAILURE_REASONS = ["login-failed", "max-turns", "budget", "error", "no-result", "invalid-result", "auth-mode-mismatch", "config"] as const;
export type QaFailureReason = (typeof QA_FAILURE_REASONS)[number];

/** `<n>/output/outcome.json`, written last by the QA task. A failed sign-in's detail names the step. */
export const QaOutcome = z
  .strictObject({
    passed: z.boolean(),
    reason: z.enum(QA_FAILURE_REASONS).optional(),
    detail: z.string().optional(),
  })
  .superRefine((outcome, ctx) => {
    if (outcome.passed && outcome.reason !== undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a passed outcome has no reason" });
    if (!outcome.passed && outcome.reason === undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a failed outcome needs a reason" });
  });
export type QaOutcome = z.infer<typeof QaOutcome>;

/** A scenario of a report that failed or was blocked on one viewport, as the classifier and the build roles get it. */
export const QaFailedScenario = z.strictObject({
  scenario: text,
  viewport: z.enum(QA_VIEWPORTS),
  status: z.enum(["fail", "blocked"]),
  note: z.string(),
});
export type QaFailedScenario = z.infer<typeof QaFailedScenario>;

/**
 * In a QA fix round, what a reopened task's build gets (`BuildInput.qaFindings`): the report's
 * failed and blocked scenarios of that task, and its findings for them, plus, for the plan's last
 * task, those no task names.
 */
export const QaBuildFindings = z.strictObject({
  scenarios: z.array(QaFailedScenario),
  findings: z.array(QaFinding),
});
export type QaBuildFindings = z.infer<typeof QaBuildFindings>;

/** CheckQA's record of why a QA attempt failed (`qa/<change>/<n>/check.json`): the next attempt's evidence, and an escalation's. */
export const QaCheck = z.strictObject({ reason: z.string().min(1), evidence: z.string() });
export type QaCheck = z.infer<typeof QaCheck>;

/** The screenshots CheckQA published for an accepted report (`qa/<change>/<n>/published.json`): a repeated CheckQA reuses its folder. */
export const QaPublished = z.strictObject({
  folder: z.string().regex(/^[0-9a-f]{32}$/),
  files: z.array(z.strictObject({ viewport: z.string(), name: z.string(), file: z.string().regex(/^[a-z]+-[1-9][0-9]*\.png$/) })),
});
export type QaPublished = z.infer<typeof QaPublished>;
