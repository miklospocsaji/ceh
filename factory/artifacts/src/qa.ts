/**
 * The QA explorer's report and the files of a QA run (add-qa-explorer design, "Files of a QA
 * run"), under `qa/<change-id>/` in the artifact store, apart from `work-items/*` and `deploys/*`,
 * so no build, synth or deployer task can forge them:
 * - `next.json`, written by the worker: the number of the current QA attempt.
 * - `<n>/input.json`, written by the worker: what the QA explorer may know, no diff and no code,
 *   and the QA run's state before the session (add-qa-skip-check, decision 2).
 * - `<n>/output/…`, written by the QA task: the screenshots, `messages.jsonl`, `report.json` if
 *   the session's result parsed, and last `outcome.json`.
 */
import { z } from "zod";

const text = z.string().min(1);

/** The viewports QA knows: desktop 1280×800, and mobile 390×844 with touch. */
export const QA_VIEWPORTS = ["desktop", "mobile"] as const;
export type QaViewport = (typeof QA_VIEWPORTS)[number];

const SCREENSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png$/;

/**
 * A screenshot as the browser tool named it, in its viewport's output folder: a plain `.png` file
 * name. A session's report may name anything, so a name is checked before a key is built from it.
 */
export function isQaScreenshotName(name: string): boolean {
  return SCREENSHOT_NAME.test(name);
}

/**
 * Why a scenario was skipped (add-release-checks, decision 6): no browser can observe it, it needs
 * a file QA was not given, it needs a user action that none of QA's tools can make (add-qa-swipes,
 * decision 5), its situation cannot be arranged, or it is about the other viewport.
 */
export const QA_SKIP_REASONS = ["not-observable", "missing-file", "missing-tool", "cannot-arrange", "other-viewport"] as const;
export type QaSkipReason = (typeof QA_SKIP_REASONS)[number];

/**
 * What a session reports of a check. `blocked`: the page did not load, or showed the user signed
 * out; `skipped`: it cannot be checked here, for `skipReason`; `unchecked`: QA could have checked
 * it but did not.
 */
export const QA_STATUSES = ["pass", "fail", "blocked", "skipped", "unchecked"] as const;
export type QaStatus = (typeof QA_STATUSES)[number];

/** One scenario on one viewport, as a session reports it. */
const QaScenario = z.strictObject({
  /** The scenario's exact title, as the delta specs have it. */
  scenario: text,
  viewport: z.enum(QA_VIEWPORTS),
  status: z.enum(QA_STATUSES),
  /** Null unless the status is `skipped`; on every entry, so structured output always has it. */
  skipReason: z.enum(QA_SKIP_REASONS).nullable(),
  steps: z.array(z.string()),
  screenshots: z.array(z.string()),
  note: z.string(),
});

/** A finding, with severity as in a review, and the scenario it belongs to or null. */
export const QaFinding = z.strictObject({
  severity: z.enum(["blocker", "major", "minor"]),
  location: text,
  summary: text,
  scenario: text.nullable(),
});
export type QaFinding = z.infer<typeof QaFinding>;

/**
 * `report.json`, the QA explorer's result: one session's. It checks shapes only (add-qa-skip-check,
 * decision 9): a rule between two fields, or a screenshot's name, would fail a report of 20 entries
 * for one of them, so CheckQA judges each entry on its own. It has no verdict: the worker derives it.
 */
export const QaReport = z.strictObject({
  scenarios: z.array(QaScenario),
  findings: z.array(QaFinding),
});
export type QaReport = z.infer<typeof QaReport>;

/** A browser scenario of a QA run, in full. */
export const QaPlanScenario = z.strictObject({
  /** The delta spec it is in. */
  capability: z.string(),
  /** Its requirement's name and text. */
  requirement: z.string(),
  requirementText: z.string(),
  scenario: text,
  /** What comes before the first THEN, and from it on, further AND lines included. */
  when: z.string(),
  then: z.string(),
});
export type QaPlanScenario = z.infer<typeof QaPlanScenario>;

/** What an earlier session said of a check that is still open. */
export const QaEarlierResult = z.strictObject({
  viewport: z.enum(QA_VIEWPORTS),
  /** The QA attempt that reported it. */
  attempt: z.int().min(1),
  status: z.enum(QA_STATUSES),
  skipReason: z.enum(QA_SKIP_REASONS).nullable(),
  note: z.string(),
});
export type QaEarlierResult = z.infer<typeof QaEarlierResult>;

/** A scenario as a session is given it: in full, with the viewports where it is open. */
export const QaBatchScenario = QaPlanScenario.extend({
  viewports: z.array(z.enum(QA_VIEWPORTS)).min(1),
  /** The viewports where the run already has a `pass` or a `fail` of it. */
  checkedOn: z.array(z.enum(QA_VIEWPORTS)),
  /** At most one per open viewport. */
  earlier: z.array(QaEarlierResult),
});
export type QaBatchScenario = z.infer<typeof QaBatchScenario>;

/** One session's scenarios; none when the change has no browser scenario (add-qa-skip-check, decision 10). */
export const QaBatch = z.array(QaBatchScenario);
export type QaBatch = z.infer<typeof QaBatch>;

/** A check of a QA run: one browser scenario on one viewport, with the last result a session gave it. */
export const QaRunCheck = z.strictObject({
  scenario: text,
  viewport: z.enum(QA_VIEWPORTS),
  /** An open check may have a status too: a result that did not settle it, with a note that says why. */
  settled: z.boolean(),
  /** Null until a session was given it and ended with a report. */
  status: z.enum(QA_STATUSES).nullable(),
  /** Null on a skip that does not count, for want of a reason or a note. */
  skipReason: z.enum(QA_SKIP_REASONS).nullable(),
  note: z.string(),
  steps: z.array(z.string()),
  /** The names that can be published: files that were uploaded and are PNG images. */
  screenshots: z.array(z.string().regex(SCREENSHOT_NAME, "a .png file name with no folder")),
  /** The QA attempt the result came from, which has the screenshots. */
  attempt: z.int().min(1).nullable(),
  /** The sessions that skipped it with a reason and a note. */
  skips: z.int().min(0),
});
export type QaRunCheck = z.infer<typeof QaRunCheck>;

/** A QA run as it stood before a session (add-qa-skip-check, decision 2). Only the worker writes it. */
export const QaProgress = z.strictObject({
  plan: z.strictObject({
    browser: z.array(QaPlanScenario),
    /** The number of batches at the run's start, which its session limit follows. */
    batches: z.int().min(0),
    /** The titles covered by tests, which no session is given. */
    covered: z.array(text),
    /** The browser scenarios that no test names. */
    untested: z.array(text),
  }),
  checks: z.array(QaRunCheck),
  /** The batches still to give after the current one, as scenario titles. */
  queue: z.array(z.array(text).min(1)),
  findings: z.array(QaFinding),
  /** The run's sessions so far, oldest first, each with why it failed or null. */
  sessions: z.array(z.strictObject({ attempt: z.int().min(1), failure: text.nullable() })),
});
export type QaProgress = z.infer<typeof QaProgress>;

/**
 * A QA run's report so far: the result of its attempts that succeeded (add-qa-skip-check, decision
 * 3). The open checks are those not `settled`. The verdict is not here: `qaVerdict` derives it.
 */
export const QaRunReport = z.strictObject({
  /** The commit deployed to `test`. */
  commit: z.string().regex(/^[0-9a-f]{40}$/, "a full commit SHA"),
  checks: z.array(QaRunCheck),
  covered: z.array(text),
  untested: z.array(text),
  findings: z.array(QaFinding),
});
export type QaRunReport = z.infer<typeof QaRunReport>;

export type QaVerdict = "clean" | "issues";

/**
 * A QA run's verdict: `issues` when a check is `fail` or `blocked`, or a finding is a `blocker` or
 * `major`, also while checks are open; `clean` when every check is settled and none of that holds.
 * Undefined with neither: the run has no verdict yet, and never goes to acceptance.
 */
export function qaVerdict(run: Pick<QaRunReport, "checks" | "findings">): QaVerdict | undefined {
  if (run.checks.some((check) => check.status === "fail" || check.status === "blocked") || run.findings.some((finding) => finding.severity !== "minor")) return "issues";
  return run.checks.every((check) => check.settled) ? "clean" : undefined;
}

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
  /** What this session is to check: its whole task. */
  batch: QaBatch,
  /** The run as it stood before this session. */
  progress: QaProgress,
  /** On a retry: why the QA run's previous session failed, and its evidence. */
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

/** CheckQA's record of why a QA attempt failed (`qa/<change>/<n>/check.json`), for whoever reads the run's files: nothing in the factory does. */
export const QaCheck = z.strictObject({ reason: z.string().min(1), evidence: z.string() });
export type QaCheck = z.infer<typeof QaCheck>;

/** The screenshots CheckQA published for a QA run (`qa/<change>/<n>/published.json`, of the attempt that carries its report): a repeated CheckQA reuses its folder. */
export const QaPublished = z.strictObject({
  folder: z.string().regex(/^[0-9a-f]{32}$/),
  files: z.array(z.strictObject({ /** The QA attempt that took it. */ attempt: z.int().min(1), viewport: z.string(), name: z.string(), file: z.string().regex(/^[a-z]+-[1-9][0-9]*\.png$/) })),
});
export type QaPublished = z.infer<typeof QaPublished>;
