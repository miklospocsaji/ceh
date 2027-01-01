/**
 * The replies to owner commands (add-owner-commands design, "Replies"): fixed templates, with only
 * these values filled in: the verb, the quoted first line, the change id, the state, the pull
 * request's link, the `/status` figures, and for `/revise` and `/question` (add-approval-feedback)
 * the cost figures, the commit read and the question session's answer. No error message ever
 * reaches a reply.
 */
import type { AuthMode, WorkItemRow } from "@ceh/factory-ledger";
import type { QaProgressEvent } from "../qa-run.ts";
import type { UnfinishedRevision } from "../resume.ts";
import { AFTER_RESET, resetCommands, type ResetCommands } from "../reset-commands.ts";
import { KNOWN_VERBS, type Command, type KnownVerb } from "./parse.ts";

/** How much of a command's first line a reply quotes. */
export const QUOTE_LIMIT = 200;

/** What each command is for, as `/help` lists it (docs/m3.5-owner-commands.md, section 3). */
const HELP: Record<KnownVerb, { when: string; does: string }> = {
  approve: { when: "a proposal or design awaits your approval", does: "approves it, and the work item goes on" },
  revise: { when: "a proposal or design awaits your approval", does: "its author revises it after your text (answers or changes), then asks for your approval again" },
  question: { when: "a proposal or design awaits your approval", does: "its author answers your question; nothing changes, and the approval stays open" },
  abort: { when: "the work item's execution is running", does: "stops it; `/resume` continues it later" },
  resume: { when: "the work item has stopped, the issue is open and no pull request is open", does: "continues it from where it stopped, with your text as guidance" },
  status: { when: "always", does: "replies with the state, the current step, task progress, attempts, cost so far and what the factory waits for" },
  help: { when: "always", does: "replies with this table" },
};

/** The `/help` reply: one table, built from the parser's verbs. */
export function helpReply(): string {
  const rows = KNOWN_VERBS.map((verb) => `| \`/${verb}\` | ${HELP[verb].when} | ${HELP[verb].does} |`);
  return [
    "The factory takes these commands from the owner, on the first line of a comment on this issue:",
    "",
    "| Command | When | What it does |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}

export function unknownReply(command: Command): string {
  return `${inlineCode(cut(`/${command.written}`))} is an unknown command, so nothing was done.\n\n${helpReply()}`;
}

/** The busy reply of docs/m3.5-owner-commands.md section 6, quoting the command's first line. */
export function busyReply(state: string, command: Command): string {
  return `${quote(command)}\n\n\`${state}\` is running, so your \`/${command.written}\` was not applied and is not kept. Send it again when the factory asks for your approval.`;
}

/**
 * A command on a `released` or `rejected` work item (add-acceptance-release): it is done, and a new
 * issue starts new work.
 */
export function doneReply(command: Command, workItem: WorkItemRow): string {
  const done = workItem.state === "released" ? "is released: its change is merged and deployed to production" : "is rejected: its pull request was closed without a merge";
  const why = command.verb === "revise" || command.verb === "resume" ? " It does not change or resume: open a new issue that says what you want, and label it `factory`." : " Nothing awaits approval.";
  return `${quote(command)}\n\nThe work item \`${workItem.changeId}\` ${done}, so your \`/${command.written}\` was not applied.${why} A new issue starts new work.`;
}

/** The states a work item stops in; `/resume` continues it from there. */
const STOPPED: readonly string[] = ["aborted", "escalated"];

/**
 * `/approve`, `/revise` or `/question` with nothing to approve: no work item, no open approval, or
 * a state that awaits none. A stopped work item's reply points to `/resume`.
 */
export function nothingAwaitsReply(workItem: WorkItemRow | undefined): string {
  if (workItem === undefined) return "Nothing awaits approval on this issue: it has no factory work item. Labelling it `factory` starts one.";
  if (STOPPED.includes(workItem.state)) {
    return `Nothing awaits approval: the work item \`${workItem.changeId}\` is \`${workItem.state}\`${stoppedIn(workItem)}. Reply \`/resume\` to continue it, with guidance for the next role after the verb if you like.`;
  }
  return `Nothing awaits approval: the work item \`${workItem.changeId}\` is \`${workItem.state}\`. \`/status\` says where it stands.`;
}

/** `/revise` or `/question` during the build: the plan is being built, so only stopping it changes anything. */
export function nothingAwaitsDuringBuildReply(command: Command, workItem: WorkItemRow): string {
  return `${quote(command)}\n\nNothing awaits approval: the work item \`${workItem.changeId}\` is \`${workItem.state}\`, and the build follows the approved change. To change it, reply \`/abort\` to stop the build, or open a new issue that says what you want.`;
}

function stoppedIn(workItem: WorkItemRow): string {
  return workItem.stoppedIn === null ? "" : ` (it stopped in \`${workItem.stoppedIn}\`)`;
}

/** `/abort` that stopped the work item. */
export function abortedReply(workItem: WorkItemRow, from: string, freedTest = false): string {
  if (from === "pr-open") {
    return `The work item \`${workItem.changeId}\` is aborted, and \`test\` is free for the next work item; its pull request stays as it is. Nothing was pushed or deployed: \`test\` keeps running this change until the next deploy. Reply \`/resume\`: the factory reviews the change again and deploys the change again to \`test\`.`;
  }
  const test = freedTest ? " `test` is free for the next work item." : "";
  return `The work item \`${workItem.changeId}\` is aborted: the factory stopped it in \`${from}\`.${test} Nothing of it is lost. Reply \`/resume\` to continue it from there, with guidance for the next role after the verb if you like.`;
}

/** The one comment on a closed issue whose `pr-open` work item held `test`, as a merge closes it. */
export function testFreedOnCloseComment(workItem: WorkItemRow, next: number | undefined): string {
  const handed = next === undefined ? "" : ` It goes to #${String(next)}.`;
  return `The issue was closed, so \`test\` is free: the work item \`${workItem.changeId}\` no longer holds it.${handed} Nothing was pushed or deployed; \`test\` keeps running this change until the next deploy.`;
}

/** `/approve`, `/revise` or `/question` while the work item waits for `test`. */
export function waitingForTestReply(command: Command, workItem: WorkItemRow, holder: number | undefined): string {
  const held = holder === undefined ? "No work item holds it right now; it is handed over shortly." : `#${String(holder)} holds it, until its issue closes or it is stopped with \`/abort\`.`;
  return `${quote(command)}\n\nNothing awaits approval: the work item \`${workItem.changeId}\` passed its review and waits for \`test\`. ${held} Nothing was changed.`;
}

/** The one comment on a closed issue whose work item was stopped. */
export function issueClosedComment(workItem: WorkItemRow, from: string): string {
  return `The issue was closed, so the factory stopped the work item \`${workItem.changeId}\` in \`${from}\`; it is \`aborted\` now. To continue it, reopen the issue and reply \`/resume\`.`;
}

/** `/abort` with nothing to stop. */
export function nothingRunsReply(command: Command, workItem: WorkItemRow | undefined): string {
  if (workItem === undefined) return `${quote(command)}\n\nNothing runs on this issue: it has no factory work item, so nothing was done.`;
  const next = STOPPED.includes(workItem.state) ? " Reply `/resume` to continue it." : workItem.state === "pr-open" ? " Its pull request is open for review." : "";
  return `${quote(command)}\n\nNothing runs: the work item \`${workItem.changeId}\` is \`${workItem.state}\`, so nothing was done.${next}`;
}

/** `/abort` or `/resume` on a local run's work item, which has no execution. */
export function localRunReply(command: Command, workItem: WorkItemRow): string {
  return `${quote(command)}\n\nThe work item \`${workItem.changeId}\` is a local run's: it has no execution to stop or start, so nothing was done. Local runs stop and go on with \`pnpm factory run --issue ${String(workItem.issueNumber)}\`.`;
}

/** Who approves a design, which the change's complexity decides. */
const APPROVER = "the owner's approval for a `large` change, the design reviewer's for a `medium` one.";

/**
 * The text of a `/resume`: `none`; `given`, for the next role; or `after-mapping`, for the next role
 * too, once the latest `/revise` at acceptance is mapped, so that it no longer reaches the specs
 * (fix-revise-updates-spec, decision 14).
 */
export type Guidance = "none" | "given" | "after-mapping";

function guidanceSentence(guidance: Guidance): string {
  if (guidance === "none") return "";
  const next = " The next role gets your text as guidance";
  return guidance === "given" ? `${next}.` : `${next}, but it does not change the specs. A value other than theirs belongs in a \`/revise\` at the next acceptance.`;
}

/**
 * `/resume` that started a new execution. `design` is set when it enters Design for a design that was
 * never checked (add-interim-contracts, decision 10): `unchecked`, or `flawed` when the build found a
 * flaw in it, which skips its check.
 */
export function resumingReply(workItem: WorkItemRow, text: Guidance, design?: "unchecked" | "flawed"): string {
  const from = workItem.stoppedIn ?? workItem.state;
  const guidance = guidanceSentence(text);
  if (design !== undefined) {
    const why =
      design === "flawed"
        ? `the build found a flaw in its design, so the architect gets the flaw and revises the design. The new design's contracts are checked, and it needs a new approval: ${APPROVER}`
        : `its design's contracts were never checked, so the factory checks them first. If the check fails, the architect revises the design, and the new one needs a new approval: ${APPROVER}`;
    return `The work item \`${workItem.changeId}\` goes back to Design in a new execution: ${why}${guidance}`;
  }
  return `The work item \`${workItem.changeId}\` resumes from \`${from}\` in a new execution.${guidance} Nothing already approved is asked for again, and no finished task is built again.`;
}

/** `/resume` that started a new execution in Triage, which finishes the owner's `/revise` at acceptance (fix-revise-updates-spec, decision 7). */
export function finishingRevisionReply(workItem: WorkItemRow, text: Guidance, revision: UnfinishedRevision): string {
  const first =
    revision === "unmapped"
      ? `Your revision is finished first: it is written into the specs of the change, unless that is done already, and then mapped onto the plan's tasks.${text === "none" ? "" : " Your text is added to it."}`
      : `Your revision is mapped onto the plan already, so its tasks are reopened now.${guidanceSentence(text)}`;
  return `The work item \`${workItem.changeId}\` goes back to your \`/revise\` in a new execution. ${first} The change is then built, reviewed, deployed to \`test\` once that is free and checked by QA, and the factory asks for your acceptance again.`;
}

/** `/resume` while the execution runs. */
export function resumeRunningReply(command: Command, workItem: WorkItemRow): string {
  return `${quote(command)}\n\nThe work item \`${workItem.changeId}\` is running (\`${workItem.state}\`), so there is nothing to resume. Reply \`/abort\` first if you want to stop it.`;
}

/** `/resume` on a closed issue. */
export function resumeClosedIssueReply(command: Command, workItem: WorkItemRow): string {
  return `${quote(command)}\n\nThis issue is closed, so the work item \`${workItem.changeId}\` was not resumed. Reopen the issue first, then reply \`/resume\`.`;
}

/** `/resume` in `releasing` on a branch changed after its archive commit (fix-spec-length-at-release, decision 7). */
export function resumeArchivedBranchReply(command: Command, workItem: WorkItemRow, reset: ResetCommands): string {
  return [
    quote(command),
    `The work item \`${workItem.changeId}\` was not resumed: \`${reset.branch}\` was changed after its archive commit. The change's folder is archived there, so the new head can't be reviewed. Reset the branch to the accepted commit and commit the fix there:`,
    resetCommands(reset),
    `${AFTER_RESET} Or merge the pull request by hand, which releases this head as it is.`,
  ].join("\n\n");
}

/** `/resume` once the pull request is open. */
export function resumePullRequestOpenReply(command: Command, workItem: WorkItemRow, url: string | undefined): string {
  const link = url === undefined ? "" : `, at ${url}`;
  return `${quote(command)}\n\nThe pull request is open for review${link}, so there is nothing to resume. The work item \`${workItem.changeId}\` is \`${workItem.state}\`.`;
}

/** A `/resume` with no text of a work item escalated after a review (add-reviewer) or on a QA report (add-qa-explorer). */
export function resumeNeedsGuidanceReply(command: Command, source: "review" | "qa" = "review"): string {
  const why = source === "qa" ? "The work item escalated on QA's report, and resuming sends it back to the builders." : "The review sent this back to the builders.";
  return `${quote(command)}\n\n${why} Reply \`/resume <what they should change>\` so they get your guidance.`;
}

/** `/resume` on an issue with no work item. */
export function resumeNoWorkItemReply(command: Command): string {
  return `${quote(command)}\n\nThis issue has no factory work item, so there is nothing to resume. Labelling it \`factory\` starts one.`;
}

/** `/approve` once the pull request is open; `url` is undefined if the forge has no open one. */
export function pullRequestOpenReply(workItem: WorkItemRow, url: string | undefined): string {
  const link = url === undefined ? "" : `, at ${url}`;
  return `Nothing awaits approval: the pull request is open for review${link}. The work item \`${workItem.changeId}\` is \`${workItem.state}\`; review and merge it there.`;
}

export function resumeFailedReply(workItem: WorkItemRow, approval: StageName): string {
  return `Your approval of ${subject(approval, workItem)} did not go through: the factory could not resume the work item, so it still awaits your approval. Reply \`/approve\` again to retry.`;
}

/** What awaits approval, as a reply names it: the proposal, the design, or the change as built (add-acceptance-release). */
export type StageName = "proposal" | "design" | "acceptance";

/** Whose session revises or answers at each stage; at acceptance the reviewer (add-acceptance-release, decision 3). */
const AUTHOR: Record<StageName, string> = { proposal: "proposal author", design: "architect", acceptance: "reviewer" };

function subject(stage: StageName, workItem: WorkItemRow): string {
  switch (stage) {
    case "design":
      return `the design of \`${workItem.changeId}\``;
    case "acceptance":
      return `the change \`${workItem.changeId}\` as built`;
    case "proposal":
      return `the proposal \`${workItem.changeId}\``;
  }
}

function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function reviseNeedsTextReply(command: Command): string {
  return `${quote(command)}\n\n\`/revise\` needs the answers or changes you want after the verb, such as \`/revise Use SQLite, not CSV, for the export\`. Nothing was done, and the approval is still open.`;
}

export function questionNeedsTextReply(command: Command): string {
  return `${quote(command)}\n\n\`/question\` needs the question after the verb, such as \`/question Why is the importer in the domain package?\`. No session ran, and the approval is still open.`;
}

export function revisionLimitReply(command: Command, workItem: WorkItemRow, stage: StageName, limit: number): string {
  return `${quote(command)}\n\n${capital(subject(stage, workItem))} has reached the limit of ${String(limit)} revisions, so this \`/revise\` was not applied. Approve it as it is with \`/approve\`, or open a new issue that says what you want. The approval is still open.`;
}

export function questionLimitReply(command: Command, workItem: WorkItemRow, stage: StageName, limit: number): string {
  return `${quote(command)}\n\n${capital(subject(stage, workItem))} has reached the limit of ${String(limit)} questions, so no session ran. Reply \`/approve\` or \`/revise\`. The approval is still open.`;
}

/** `sessionsUsd`: the per-attempt budget of each session the command would start. */
export function overBudgetReply(command: Command, costUsd: number, sessionsUsd: readonly number[], budgetUsd: number, authMode: AuthMode): string {
  const total = usd(sessionsUsd.reduce((sum, session) => sum + session, 0));
  const added = sessionsUsd.length === 1 ? `this session's budget of ${total}` : `the budget of ${total} for its ${String(sessionsUsd.length)} sessions`;
  return `${quote(command)}\n\nThe work item's estimated cost so far is ${usd(costUsd)}. With ${added} it could exceed the target's budget of ${usd(budgetUsd)} per work item in \`${authMode}\` mode, so your \`/${command.written}\` was not applied. The approval is still open.`;
}

export function revisedReply(workItem: WorkItemRow, stage: StageName): string {
  if (stage === "acceptance") {
    return `The proposal author first changes what your comment contradicts in the specs of \`${workItem.changeId}\`. Then the reviewer maps your comment onto the plan's tasks. They are reopened and built again, the change is reviewed, deployed to \`test\` and checked by QA, and the factory asks for your acceptance again. The work item is now \`reviewing\` and keeps \`test\`.`;
  }
  return `The ${AUTHOR[stage]} revises ${subject(stage, workItem)} with your comment, from the branch's head. The work item is now \`${stage}\`, and the factory will ask for your approval again.`;
}

export function reviseFailedReply(workItem: WorkItemRow, stage: StageName): string {
  return `Your revision of ${subject(stage, workItem)} did not go through: the factory could not resume the work item, so it still awaits your approval. Reply \`/revise\` again to retry.`;
}

/** A `/question` while another question's answer is being written. */
export function questionBusyReply(command: Command): string {
  return `${quote(command)}\n\nAn answer to an earlier \`/question\` is being written, so your \`/question\` was not applied and is not kept. Send it again once that answer is posted.`;
}

export interface AnswerReply {
  command: Command;
  workItem: WorkItemRow;
  stage: StageName;
  answer: string;
  /** The commit the session read. */
  commit: string;
  /** Whether the approval the question was asked under is still open. */
  stillOpen: boolean;
  /** The work item's state now. */
  state: string;
}

/** The answer to a `/question`, naming the commit it read and whether the approval is still open. */
export function answerReply(reply: AnswerReply): string {
  const { command, workItem, stage, answer, commit, stillOpen, state } = reply;
  const after = stillOpen
    ? "The approval is still open: reply `/approve`, `/revise` or `/question`."
    : `Since you asked, the work item has moved on: it is \`${state}\` now, so this answer is about the version at that commit.`;
  const source = `Answered by a read-only session of the ${AUTHOR[stage]} from commit \`${commit}\` of \`${workItem.branch}\`. It changed nothing.`;
  return [quote(command), answer.trim(), `${source} ${after}`].join("\n\n");
}

export function answerFailedReply(command: Command, stage: StageName): string {
  return `${quote(command)}\n\nThe question was not answered: the ${AUTHOR[stage]}'s question session ended without an answer. Nothing changed, and the approval is still open; ask it again with \`/question\`.`;
}

/** A pull request merged by hand (add-acceptance-release, decision 5): the change is released. */
export function mergedByHandComment(workItem: WorkItemRow, pullRequest: number, from: string): string {
  const how =
    from === "awaiting-acceptance"
      ? "The merge accepts it, as `/approve` would"
      : `It was \`${from}\`; whatever ran was stopped, and a new run releases it, once it holds \`test\``;
  return `Pull request #${String(pullRequest)} of \`${workItem.changeId}\` was merged by hand, so the factory releases the change. ${how}: it archives the change in a follow-up pull request, merges that, and deploys production. The work item is now \`releasing\`.`;
}

/** A pull request closed unmerged (add-acceptance-release, decision 16): the work item is rejected, for good. */
export function rejectedComment(workItem: WorkItemRow, pullRequest: number, from: string, freedTest: boolean): string {
  return [
    `Pull request #${String(pullRequest)} of \`${workItem.changeId}\` was closed without a merge, so the factory rejected the change. It stopped in \`${from}\`, and the work item is now \`rejected\`.${freedTest ? " `test` is free for the next work item." : ""}`,
    `The branch \`${workItem.branch}\` is left as it is, and this issue stays open for you to close. A rejected work item does not resume: open a new issue to start new work.`,
  ].join("\n\n");
}

/** `/approve` at acceptance (add-acceptance-release): the change goes on to Release. */
export function releasingReply(workItem: WorkItemRow): string {
  return `\`${workItem.changeId}\` is accepted and being released: the factory archives the change on its branch, merges the pull request once the target's checks pass, and deploys the default branch to production. The work item is now \`releasing\` and keeps \`test\` until it is released.`;
}

export function designApprovedReply(workItem: WorkItemRow): string {
  return `The design of \`${workItem.changeId}\` is approved. The work item goes on to Plan.`;
}

/** What the `command` task posts when it fails; `written` is the verb, if the comment could be read. */
export function commandFailedReply(written?: string): string {
  const what = written === undefined ? "command" : `\`/${written}\``;
  return `Your ${what} did not go through: the factory failed while handling it. Send it again.`;
}

/** The `/status` figures, all from the ledger. */
export interface StatusFigures {
  changeId: string;
  state: string;
  /** For `build`, the task being built; otherwise the state. */
  step: string;
  /** Done and live tasks; undefined before a plan. */
  tasks: { done: number; total: number } | undefined;
  /** The review rounds so far, and the limit (add-reviewer). */
  reviewRounds: { done: number; limit: number };
  /**
   * The QA reports labelled `bug` so far, which is one more than the QA fix rounds after a report
   * past the limit; the limit on fix rounds; the verdict of the last QA run that ended
   * (add-qa-explorer); and how far the current run is, in `qa` only (add-qa-skip-check).
   */
  qa: { rounds: number; limit: number; verdict: string | undefined; progress: QaProgressEvent | undefined };
  /** The limit the last failed attempt stopped on, as `limitMessage` names it; undefined if it stopped on none (D9). */
  limit?: string | undefined;
  attempts: number;
  costUsd: number;
  /** The target's `test` environment: the work item holds it, with the web URL, or waits behind its holder (add-test-deploy). */
  test?: { holds: true; web: string; issueNumber: number } | { holds: false; holder: number | undefined; position: number };
  /** The acceptance revisions so far and their limit, once the work item has reached acceptance (add-acceptance-release). */
  revisions?: { done: number; limit: number };
  /** Once released: the production web URL and the deployed commit. */
  production?: { web: string; commit: string };
}

export function statusReply(figures: StatusFigures | undefined): string {
  if (figures === undefined) return "This issue has no factory work item. Labelling it `factory` starts one.";
  const { changeId, state, step, tasks, reviewRounds, qa, limit, attempts, costUsd, test, revisions, production } = figures;
  return [
    `Status of \`${changeId}\`:`,
    "",
    `- State: \`${state}\``,
    `- Current step: ${step}`,
    `- Tasks: ${tasks === undefined ? "no plan yet" : `${String(tasks.done)} of ${String(tasks.total)} tasks done`}`,
    `- Review: ${String(reviewRounds.done)} of ${String(reviewRounds.limit)} review rounds`,
    `- QA: ${qa.verdict === undefined ? "no QA report yet" : `last verdict \`${qa.verdict}\``}; ${String(Math.min(qa.rounds, qa.limit))} of ${String(qa.limit)} QA fix rounds used`,
    ...(qa.progress === undefined ? [] : [`- QA run: ${qaRunLine(qa.progress)}`]),
    ...(revisions === undefined ? [] : [`- Acceptance: ${String(revisions.done)} of ${String(revisions.limit)} revisions`]),
    ...(limit === undefined ? [] : [`- Last failure: ${limit}`]),
    ...(test === undefined ? [] : [`- Test: ${testLine(test)}`]),
    ...(production === undefined ? [] : [`- Production: ${production.web}, at commit ${production.commit}`]),
    `- Attempts: ${String(attempts)} ${attempts === 1 ? "attempt" : "attempts"}`,
    `- Estimated cost so far: $${costUsd.toFixed(2)}`,
    "",
    waitsFor(state),
  ].join("\n");
}

/** `41 of 66 checks settled, session 3`; a run with no browser scenario has no session. */
function qaRunLine({ settled, total, session }: QaProgressEvent): string {
  return total === 0 ? "nothing to check in a browser" : `${String(settled)} of ${String(total)} checks settled, session ${String(session)}`;
}

function testLine(test: NonNullable<StatusFigures["test"]>): string {
  if (test.holds) {
    return `this work item holds \`test\`, at ${test.web}. It is freed once the work item is released or rejected, when issue #${String(test.issueNumber)} closes with its pull request unmerged, or with \`/abort\`.`;
  }
  const behind = test.position > 1 ? `, number ${String(test.position)} in the queue` : "";
  return test.holder === undefined ? `waits for \`test\`${behind}; it is being handed over.` : `waits for \`test\`${behind}: #${String(test.holder)} holds \`test\`.`;
}

function waitsFor(state: string): string {
  switch (state) {
    case "awaiting-proposal-approval":
      return "The factory waits for your approval of the proposal: reply `/approve`, `/revise` or `/question`.";
    case "awaiting-design-approval":
      return "The factory waits for your approval of the design: reply `/approve`, `/revise` or `/question`.";
    case "pr-open":
      return "The factory waits for your review of the pull request.";
    case "awaiting-test":
      return "Nothing waits for you: the work item waits for `test`, and is deployed once it gets it.";
    case "awaiting-acceptance":
      return "The factory waits for your acceptance: try the change on `test`, then reply `/approve` to release it, `/revise` or `/question`, or close the pull request to reject it.";
    case "released":
      return "Nothing waits for you: the change is released. A new issue starts new work.";
    case "rejected":
      return "Nothing waits for you: the work item is rejected. A new issue starts new work.";
    case "escalated":
      return "The factory waits for you: the work item is escalated. Reply `/resume` to continue it.";
    case "aborted":
      return "The factory waits for you: the work item is aborted. Reply `/resume` to continue it.";
    default:
      return "Nothing waits for you: the factory is working on it.";
  }
}

function quote(command: Command): string {
  return `Re: ${inlineCode(cut(command.firstLine))}`;
}

function cut(text: string): string {
  return text.length > QUOTE_LIMIT ? text.slice(0, QUOTE_LIMIT) : text;
}

/** Markdown inline code that holds any backticks: a fence one longer than the longest run in it. */
function inlineCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  if (longest === 0) return `\`${text}\``;
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}
