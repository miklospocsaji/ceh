/**
 * What the factory writes on GitHub about a QA run (add-qa-explorer, decision 12; add-qa-skip-check,
 * decision 15): the report on the pull request, the blocks CheckQA's comments on the issue share,
 * and what the acceptance comment says QA covered.
 *
 * A comment holds at most COMMENT_LIMIT characters, and one more would lose the whole comment, so
 * each part gets only the room the parts before it left. The report's parts take theirs in this
 * order: the table, the findings, what the tests cover, the sessions, the notes and then the
 * images of the checks that did not pass, the images of passes, and the notes on passes. A skipped
 * check has no images here (`shownScreenshots`). A part is cut before it is fenced, so no fence
 * stays open, and the marker is always whole.
 *
 * Notes, findings and titles are written by agents: notes and findings are fenced as untrusted data.
 */
import type { QaFinding, QaProgress, QaRunCheck, QaRunReport, QaSkipReason, QaVerdict, QaViewport } from "@ceh/factory-artifacts";
import { fence } from "./evidence.ts";
import { checkedScenarios, failedScenarios } from "./qa-run.ts";

/** The most characters GitHub takes in one comment. */
export const COMMENT_LIMIT = 65_536;
/** The most characters a block of an issue comment takes, so that a comment holds its three or four. */
const BLOCK_LIMIT = 10_000;
/** The same for the open checks, which an escalation names one and all, and the scenarios QA could not check, which the acceptance comment does. */
const NAME_ALL_LIMIT = 40_000;
/** What each text of a part is shortened to, in turn, until the part fits. */
const CAPS = [Number.POSITIVE_INFINITY, 4_000, 1_000, 300, 100, 0] as const;
const CUT = " […]";

const STATUS_CELL: Readonly<Record<string, string>> = { pass: "✅ pass", fail: "❌ **fail**", blocked: "⛔ **blocked**", skipped: "⏭️ skipped" };
const OPEN_CELL = "❔ open";
const SKIP_CELL: Readonly<Record<QaSkipReason, string>> = {
  "not-observable": "no browser can observe it",
  "missing-file": "a file is missing",
  "missing-tool": "QA has no tool for it",
  "cannot-arrange": "the situation cannot be arranged",
  "other-viewport": "about the other viewport",
};

/** A session of the run for the report: its attempt, why it failed or null, its turns and its cost. */
export interface QaSessionFigures {
  attempt: number;
  failure: string | null;
  turns: number | undefined;
  costUsd: number | null;
}

export interface QaCommentInput {
  changeId: string;
  verdict: QaVerdict;
  web: string;
  commit: string;
  viewports: readonly QaViewport[];
  /** The run after its last session. */
  progress: QaProgress;
  sessions: readonly QaSessionFigures[];
  /** The published screenshots' URLs, by `imageKey`. */
  images: ReadonlyMap<string, string>;
  /** Ties the comment to the run: `qaMarker`. */
  marker: string;
}

/** The marker that ties a posted report to the QA attempt that carries it, so a repeated CheckQA posts it once. */
export function qaMarker(attemptId: string): string {
  return `<!-- factory-qa: ${attemptId} -->`;
}

/** A screenshot of a run: the same name may come back on another viewport and in another session. */
export function imageKey(attempt: number | null, viewport: string, name: string): string {
  return `${String(attempt)}/${viewport}/${name}`;
}

/**
 * The screenshots of a check that are published and shown: those of a settled check that was not
 * skipped. A skip settles nothing about the app and its note says why, so its images stay in the
 * artifact bucket with the session's output, as an open check's do.
 */
export function shownScreenshots({ settled, status, screenshots }: Pick<QaRunCheck, "settled" | "status" | "screenshots">): readonly string[] {
  return settled && status !== "skipped" ? screenshots : [];
}

/** The report as one pull request comment. */
export function reportBody(input: QaCommentInput): string {
  const { progress, images } = input;
  const cuts: string[] = [];
  const head = `## QA of \`${input.changeId}\`: ${input.verdict}`;
  const meta = `On \`test\` at ${input.web}, commit ${input.commit}. ${coverage({ checks: progress.checks, covered: progress.plan.covered })}`;
  // Room for the cut notice, which names at most every part.
  let room = COMMENT_LIMIT - head.length - meta.length - input.marker.length - 600;
  const part = (name: string, build: (cap: number) => string[], render: (lines: string[]) => string): string => {
    const { text, cut } = fitted(build, render, room - 2);
    if (cut) cuts.push(name);
    if (text !== "") room -= text.length + 2;
    return text;
  };

  const passed = (check: QaRunCheck) => check.settled && check.status === "pass";
  const others = progress.checks.filter((check) => !passed(check));
  const passes = progress.checks.filter(passed);
  const shots = (checks: readonly QaRunCheck[]) => () =>
    checks.flatMap((check) =>
      shownScreenshots(check).flatMap((name) => {
        const url = images.get(imageKey(check.attempt, check.viewport, name));
        return url === undefined ? [] : [`**${check.viewport}**, ${cell(check.scenario)} (${check.status ?? ""}):\n\n![${check.viewport} screenshot](${url})`];
      }),
    );

  const columns = `| Scenario | ${input.viewports.join(" | ")} |\n| --- | ${input.viewports.map(() => "---").join(" | ")} |`;
  const table = part("the table", (cap) => tableRows(progress, input.viewports, cap), (rows) => [columns, ...rows].join("\n"));
  const findings = part("the findings", (cap) => findingLines(progress.findings, cap), (lines) => `The findings (severity, location: summary):\n\n${fence(lines.join("\n"))}`);
  const covered = part(
    "the scenarios covered by tests",
    (cap) => progress.plan.covered.map((title) => `- ${clip(title, cap)}`),
    (lines) => `<details><summary>The scenarios covered by tests</summary>\n\n${fence(lines.join("\n"))}\n\n</details>`,
  );
  const sessions = part("the sessions", () => sessionRows(input.sessions), (rows) => ["### Sessions", ["| Session | QA attempt | Result | Turns | Estimated cost |", "| --- | --- | --- | ---: | ---: |", ...rows].join("\n")].join("\n\n"));
  const otherNotes = part("the notes on failed, blocked, skipped and open checks", (cap) => noteLines(others, cap), (lines) => `The checks that did not pass, with the QA explorer's notes as it wrote them:\n\n${fence(lines.join("\n"))}`);
  const otherShots = part("the images of checks that did not pass", shots(others), (lines) => lines.join("\n\n"));
  const passShots = part("the images of passes", shots(passes), (lines) => lines.join("\n\n"));
  const passNotes = part("the notes on passes", (cap) => noteLines(passes.filter((check) => check.note.trim() !== ""), cap), (lines) => `The QA explorer's notes on passes:\n\n${fence(lines.join("\n"))}`);

  return [
    head,
    meta,
    ...(cuts.length === 0 ? [] : [`This report was cut to fit one comment: ${cuts.join(", ")}. Each session's whole report is in the artifact store, at \`qa/${input.changeId}/<QA attempt>/output/report.json\`.`]),
    table,
    otherNotes,
    findings === "" && !cuts.includes("the findings") ? "No findings." : findings,
    passNotes,
    covered,
    sessions,
    ...(otherShots === "" && passShots === "" ? [] : ["### Screenshots", otherShots, passShots]),
    input.marker,
  ]
    .filter((text) => text !== "")
    .join("\n\n");
}

/** What the run checked, what the tests cover, and what is still open, in one or two sentences. */
export function coverage(run: Pick<QaRunReport, "checks" | "covered">): string {
  const { covered } = run;
  const browser = new Set(run.checks.map((check) => check.scenario)).size;
  const byTests = `${String(covered.length)} ${browser === 0 ? "" : "more "}${covered.length === 1 ? "scenario is" : "scenarios are"} covered by tests`;
  if (browser === 0) return `QA had nothing to check in a browser: ${byTests}.`;
  const open = openCount(run);
  return `QA checked ${String(checkedScenarios(run).size)} of ${String(browser)} browser scenarios on at least one viewport; ${byTests}.${open === "" ? "" : ` ${open}.`}`;
}

/** `2 of 66 checks are still open`; "" when none is. */
function openCount(progress: Pick<QaProgress, "checks">): string {
  const open = progress.checks.filter((check) => !check.settled).length;
  return open === 0 ? "" : `${String(open)} of ${String(progress.checks.length)} checks ${open === 1 ? "is" : "are"} still open`;
}

function tableRows(progress: QaProgress, viewports: readonly QaViewport[], cap: number): string[] {
  return progress.plan.browser.map(({ scenario }) => {
    const cells = viewports.map((viewport) => {
      const check = progress.checks.find((known) => known.scenario === scenario && known.viewport === viewport);
      if (check === undefined) return "";
      if (!check.settled) return OPEN_CELL;
      return `${STATUS_CELL[check.status ?? ""] ?? ""}${check.status === "skipped" && check.skipReason !== null ? `: ${SKIP_CELL[check.skipReason]}` : ""}`;
    });
    // A row keeps a part of its title, or it would name nothing.
    return `| ${cell(clip(scenario, Math.max(cap, 40)))} | ${cells.join(" | ")} |`;
  });
}

function sessionRows(sessions: readonly QaSessionFigures[]): string[] {
  let number = 0;
  return sessions.map(({ attempt, failure, turns, costUsd }) => {
    const signIn = failure === "login-failed";
    const result = failure === null ? "done" : signIn ? "failed sign-in, no session" : `failed: \`${failure}\``;
    return `| ${signIn ? "–" : String(++number)} | ${String(attempt)} | ${result} | ${turns === undefined ? "–" : String(turns)} | ${costUsd === null ? "–" : `$${costUsd.toFixed(2)}`} |`;
  });
}

/** `- <scenario> on <viewport> (<what came of it>): <note>` per check. */
function noteLines(checks: readonly QaRunCheck[], cap: number): string[] {
  return checks.map(({ scenario, viewport, settled, status, skipReason, note }) => {
    const said = status === null ? "not reported" : status === "skipped" && skipReason !== null ? `skipped as ${skipReason}` : status;
    return `- ${scenario} on ${viewport} (${settled ? said : `open, ${said}`})${note.trim() === "" ? "" : `: ${clip(note.trim(), cap)}`}`;
  });
}

function findingLines(findings: readonly QaFinding[], cap: number): string[] {
  return findings.map(({ severity, location, summary, scenario }) => `- ${severity} ${clip(location, cap)}: ${clip(summary, cap)}${scenario === null ? "" : ` (${scenario})`}`);
}

/** A title as a table cell: one line, with no pipe that ends the cell. */
function cell(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

/** The text, or its start and a mark; never half a character. */
function clip(text: string, cap: number): string {
  return text.length <= cap ? text : `${text.slice(0, cap).replace(/[\uD800-\uDBFF]$/, "")}${CUT}`;
}

/**
 * The part that fits the room: with its texts whole, else shortened further and further, else
 * only its first lines. "" when it has no line, or no line fits.
 */
function fitted(build: (cap: number) => string[], render: (lines: string[]) => string, room: number): { text: string; cut: boolean } {
  let lines: string[] = [];
  for (const cap of CAPS) {
    lines = build(cap);
    if (lines.length === 0) return { text: "", cut: false };
    const text = render(lines);
    if (text.length <= room) return { text, cut: cap !== CAPS[0] };
  }
  let fits = 0;
  for (let step = lines.length; step >= 1; step = Math.floor(step / 2)) {
    while (fits + step < lines.length && render(lines.slice(0, fits + step)).length <= room) fits += step;
  }
  return { text: fits === 0 ? "" : render(lines.slice(0, fits)), cut: true };
}

// ---------------------------------------------------------------------------------------------
// Blocks of the comments on the issue

const block = (build: (cap: number) => string[], limit = BLOCK_LIMIT): string => fitted(build, (lines) => fence(lines.join("\n")), limit).text;

/** A text an agent or a task wrote, fenced, and cut when it is long. */
export function untrustedBlock(text: string): string {
  return block((cap) => [clip(text, cap)]);
}

/** The run's findings, fenced; nothing when it has none. */
export function findingsBlock(findings: readonly QaFinding[]): string[] {
  return findings.length === 0 ? [] : ["The findings (severity, location: summary):", block((cap) => findingLines(findings, cap))];
}

/** The run's failed and blocked checks with their notes, fenced; "None." when it has none. */
export function failuresBlock(progress: Pick<QaProgress, "checks">): string {
  const failures = failedScenarios(progress);
  if (failures.length === 0) return "None.";
  return block((cap) => failures.map(({ scenario, viewport, status, note }) => `- ${scenario} on ${viewport}: ${status}${note.trim() === "" ? "" : `: ${clip(note.trim(), cap)}`}`));
}

/** Every open check with its last note, fenced; nothing when none is open. */
export function openChecksBlock(progress: Pick<QaProgress, "checks">): string[] {
  const open = progress.checks.filter((check) => !check.settled);
  return open.length === 0 ? [] : [`${openCount(progress)}, each with its last note:`, block((cap) => noteLines(open, cap), NAME_ALL_LIMIT)];
}

/**
 * Every browser scenario QA checked on no viewport, fenced, each with its reason by viewport and
 * whether a test names it; nothing when QA checked them all. One settled as about the other viewport
 * was checked there, so it is not among them.
 */
export function uncheckedScenariosBlock(run: Pick<QaRunReport, "checks" | "untested">): string[] {
  const checked = checkedScenarios(run);
  const unchecked = Map.groupBy(run.checks.filter((check) => !checked.has(check.scenario)), (check) => check.scenario);
  if (unchecked.size === 0) return [];
  const lines = (cap: number) =>
    [...unchecked].map(([scenario, checks]) => {
      const reasons = [...Map.groupBy(checks, whyUnchecked)].map(([reason, same]) => `on ${same.map((check) => check.viewport).join(" and ")}, because ${reason}`);
      return `- ${clip(scenario, Math.max(cap, 40))}: not checked ${reasons.join("; ")}. ${run.untested.includes(scenario) ? "No test names it." : "A test names it."}`;
    });
  const { text, cut } = fitted(lines, (shown) => fence(shown.join("\n")), NAME_ALL_LIMIT);
  return ["QA could not check these browser scenarios, named as the change's specs title them:", text, ...(cut ? ["This list was cut to fit the comment; the QA report's table has every scenario."] : [])];
}

/**
 * What the owner can do about the scenarios that QA checked on no viewport and had no tool for
 * (add-qa-swipes, decision 6); nothing when there are none. A clean run may hold them, so the
 * acceptance comment says it just above how to answer.
 */
export function missingToolWarning(run: Pick<QaRunReport, "checks">): string[] {
  const checked = checkedScenarios(run);
  const untried = new Set(run.checks.filter((check) => check.status === "skipped" && check.skipReason === "missing-tool" && !checked.has(check.scenario)).map((check) => check.scenario)).size;
  if (untried === 0) return [];
  const [scenarios, them] = untried === 1 ? ["1 scenario", "it"] : [`${String(untried)} scenarios`, "them"];
  return [
    `⚠️ **No browser tried ${scenarios},** because QA has no tool for what the user does there. The list above names ${them}. Either try ${them} by hand before \`/approve\`, or send \`/abort\`, give QA the tool, deploy the factory and send \`/resume\`, which starts a new QA run.`,
  ];
}

/** Why a check was not made, to follow "because". */
function whyUnchecked({ skipReason }: QaRunCheck): string {
  if (skipReason === null) return "no session settled it";
  return skipReason === "other-viewport" ? "it is about the other viewport" : SKIP_CELL[skipReason];
}
