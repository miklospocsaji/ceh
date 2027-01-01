/**
 * CheckQA (add-qa-explorer tasks 5.2 to 5.4, add-qa-skip-check tasks 4.2 to 4.4). Each work item
 * reaches `qa` as the cloud's does: reviewed, holding `test`, deployed and smoke-checked by
 * CheckTest, which opens the first QA attempt. What the QA task leaves (outcome, report, messages,
 * screenshots) is written to the store as `factory-qa` writes it; the classifier is a scripted
 * role runner. How a report is judged is tested in qa-progress.test.ts.
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeployInput, QaInput, QaRunReport, type DeployOutcome, type QaFinding, type QaOutcome, type QaReport, type QaViewport } from "@ceh/factory-artifacts";
import { closeAttempt, environmentStatus, findOpenApproval, findWorkItemByIssue, LedgerRecorder, listAttempts, listMessages, markTaskDone, openAttempt, storePlan, type AttemptRow, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, describe, expect, it } from "vitest";
import { init, success } from "../../roles/test/fake-session.ts";
import { awaitAcceptance } from "../src/acceptance.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { checkQa, MAX_SCREENSHOT_BYTES, QA_TRAILER, type CheckQaContext, type CheckQaOutcome } from "../src/check-qa.ts";
import { checkTest } from "../src/check-test.ts";
import { deployInputKey, deployOutcomeKey, synthOutcomeKey } from "../src/deploy-io.ts";
import { prepareTest } from "../src/prepare-test.ts";
import { qaCheckKey, qaInputKey, qaMessagesKey, qaNextKey, qaOutcomeKey, qaReportKey, qaScreenshotKey } from "../src/qa-io.ts";
import { COMMENT_LIMIT, qaMarker } from "../src/qa-comment.ts";
import { lastQaRun, QA_PROGRESS_EVENT, qaAttempts, recordQaHandover } from "../src/qa-run.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { classified } from "./build-harness.ts";
import { approveHead, CHANGE_SCENARIOS, changeIdOf, pushChange, reviewedWorkItem, TARGET, useDeployFixture, type ChangeOptions } from "./deploy-fixture.ts";
import { createFakeRoleRunner, type FakeCall, type FakeStep } from "./fake-role-runner.ts";
import { BOT, git } from "./work-item-fixture.ts";

const f = useDeployFixture("check_qa");
const WEB = TARGET.environments.test.web;
const EVIDENCE_URL = "https://d1234abcd.cloudfront.net";
const [SHOWN, LISTED, RENAMED] = CHANGE_SCENARIOS as [string, string, string];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR fake image body")]);

let classifier: Role;
let qaExplorer: Role;
beforeAll(async () => {
  classifier = await loadRole("failure-classifier", TARGET);
  qaExplorer = await loadRole("qa-explorer", TARGET);
});

const current = async (issueNumber = 40): Promise<WorkItemRow> => {
  const item = await findWorkItemByIssue(f.db.pool, TARGET.repository, issueNumber);
  if (item === undefined) throw new Error(`no work item for #${String(issueNumber)}`);
  return item;
};
const status = () => environmentStatus(f.db.pool, TARGET.repository, TEST_ENVIRONMENT);
const commentsOn = (number: number) => f.forge.comments.filter((comment) => comment.issueNumber === number);
const cloneRepo = (): string => {
  const repo = `${f.root}/repo-${String(Math.random()).slice(2)}`;
  git(f.root, "clone", "--quiet", f.remote, repo);
  return repo;
};
const PASSED: DeployOutcome = { passed: true, log: "ok\n" };

/** Makes the forge's comments on the issue fail, as a GitHub outage would; returns the undo. */
function failCommentsOn(issueNumber: number): () => void {
  const original = f.forge.comment.bind(f.forge);
  f.forge.comment = (number, body) => (number === issueNumber ? Promise.reject(new Error("GitHub is down")) : original(number, body));
  return () => {
    f.forge.comment = original;
  };
}

/** Posts the forge's comments on the issue or pull request, then fails, as a task that died just after would; returns the undo. */
function failAfterCommentOn(number: number): () => void {
  const original = f.forge.comment.bind(f.forge);
  f.forge.comment = async (on, body) => {
    await original(on, body);
    if (on === number) throw new Error("the task died");
  };
  return () => {
    f.forge.comment = original;
  };
}

/** Deploys the work item's change to `test` (PrepareTest to CheckTest), which opens the next QA attempt. Returns the commit. */
async function deploy(issueNumber: number): Promise<string> {
  const ctx = { db: f.db.pool, forge: f.forge, target: TARGET, store: f.store, taskTokens: f.tokens, home: f.home };
  await prepareTest({ ...ctx, repo: cloneRepo(), committer: BOT, cloneUrl: f.remote }, await current(issueNumber));
  const deploys = (await listAttempts(f.db.pool, (await current(issueNumber)).id)).filter((attempt) => attempt.role === "deploy" && attempt.endedAt === null);
  const n = deploys[0]?.n;
  if (n === undefined) throw new Error("no open deploy attempt");
  const changeId = changeIdOf(issueNumber);
  const { commit } = DeployInput.parse(JSON.parse(await f.store.get(deployInputKey(changeId, n))));
  await f.store.put(synthOutcomeKey(changeId, n), JSON.stringify(PASSED));
  await f.store.put(deployOutcomeKey(changeId, n), JSON.stringify(PASSED));
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), []);
  const outcome = await checkTest(
    { ...ctx, repo: cloneRepo(), runRole: fake.runRole, classifier, fetch: () => Promise.resolve(Response.json({ commit })), now: () => 0, sleep: () => Promise.resolve() },
    await current(issueNumber),
  );
  if (outcome.kind !== "deployed") throw new Error(`CheckTest: ${outcome.kind}`);
  return commit;
}

/** A work item of the issue in `qa`, holding `test`, with QA attempt 1 open; with a pull request unless `pr` is false. */
async function inQa(issueNumber = 40, options: { pr?: boolean } & ChangeOptions = {}): Promise<{ commit: string; pr: number | undefined }> {
  const item = await reviewedWorkItem(f, issueNumber, "pr-open", options);
  let pr: number | undefined;
  if (options.pr !== false) {
    const opened = await f.forge.openPullRequest({ head: changeIdOf(issueNumber), base: "master", title: `Add thing ${String(issueNumber)}`, body: "" });
    f.forge.addIssue({ number: opened.number, title: opened.title });
    pr = opened.number;
  }
  await acquireTestState({ db: f.db.pool, forge: f.forge, target: TARGET, taskTokens: f.tokens }, item, `token-${String(issueNumber)}`);
  return { commit: await deploy(issueNumber), pr };
}

type Entry = QaReport["scenarios"][number];
type Over = Record<string, Partial<Entry> | null>;
const entry = (scenario: string, viewport: QaViewport, over: Partial<Entry> = {}): Entry => ({ scenario, viewport, status: "pass", skipReason: null, steps: [`open ${WEB}`], screenshots: [], note: `Seen on ${viewport}`, ...over });
const finding = (severity: QaFinding["severity"], over: Partial<QaFinding> = {}): QaFinding => ({ severity, location: "/things on mobile", summary: "The list is cut off | below the fold", scenario: LISTED, ...over });
const FAIL: Partial<Entry> = { status: "fail", note: "The page showed an error" };
const UNCHECKED: Partial<Entry> = { status: "unchecked", note: "Ran out of turns" };
const skipped = (skipReason: Entry["skipReason"], note = "No way to do it"): Partial<Entry> => ({ status: "skipped", skipReason, note });
/** One requirement per count, whose scenarios are named `R<i> S<k>`. */
const requirementsOf = (...counts: number[]): string[][] => counts.map((count, i) => Array.from({ length: count }, (_, k) => `R${String(i + 1)} S${String(k + 1)}`));

interface QaOutput {
  outcome?: QaOutcome;
  report?: unknown;
  /** Uploaded files by viewport and name. */
  shots?: { viewport: string; name: string; bytes?: Buffer }[];
  messages?: boolean;
}

/** Writes what the QA task leaves for the open attempt `n`. */
async function qaOutput(n: number, output: QaOutput, issueNumber = 40): Promise<void> {
  const changeId = changeIdOf(issueNumber);
  const dir = mkdtempSync(join(f.root, "shots-"));
  for (const [index, shot] of (output.shots ?? []).entries()) {
    const path = join(dir, String(index));
    writeFileSync(path, shot.bytes ?? PNG);
    await f.store.putFile(qaScreenshotKey(changeId, n, shot.viewport, shot.name), path);
  }
  if (output.messages !== false) {
    const lines: unknown[] = [init("none"), success(output.report ?? {})];
    await f.store.put(qaMessagesKey(changeId, n), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  }
  if (output.report !== undefined) await f.store.put(qaReportKey(changeId, n), JSON.stringify(output.report));
  if (output.outcome !== undefined) await f.store.put(qaOutcomeKey(changeId, n), JSON.stringify(output.outcome));
}

const inputOf = async (n: number): Promise<QaInput> => QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), n))));
/** The checks attempt `n` was given, as `<scenario> <viewport>`. */
const givenTo = async (n: number): Promise<string[]> => (await inputOf(n)).batch.flatMap((scenario) => scenario.viewports.map((viewport) => `${scenario.scenario} ${viewport}`));
const openIn = (progress: { checks: readonly { settled: boolean; scenario: string; viewport: string }[] }) => progress.checks.filter((row) => !row.settled).map((row) => `${row.scenario} ${row.viewport}`);

/** Attempt `n`'s session passes every check it was given, but for the entries changed by `<scenario> <viewport>`; null leaves one out. */
async function session(n: number, over: Over = {}, findings: QaFinding[] = [], shots: QaOutput["shots"] = []): Promise<void> {
  const scenarios = (await inputOf(n)).batch.flatMap((scenario) =>
    scenario.viewports.flatMap((viewport) => {
      const change = over[`${scenario.scenario} ${viewport}`];
      return change === null ? [] : [entry(scenario.scenario, viewport, change)];
    }),
  );
  await qaOutput(n, { outcome: { passed: true }, report: { scenarios, findings }, shots });
}
/** The change to `session` that gives every check of attempt `n` the same result, but for the first `but`. */
const every = async (n: number, over: Partial<Entry>, but = 0): Promise<Over> => Object.fromEntries((await givenTo(n)).slice(but).map((key) => [key, over]));
const failedSession = (n: number, reason: NonNullable<QaOutcome["reason"]>, detail = `The session ended with ${reason}.`) => qaOutput(n, { outcome: { passed: false, reason, detail } });
/** The QA task of attempt `n` could not sign in. */
const signInFails = (n: number) => qaOutput(n, { outcome: { passed: false, reason: "login-failed", detail: "the sign-in failed at step 5" }, messages: false });

let calls: FakeCall[] = [];
let folders = 0;

/** Runs CheckQA, and hands the next session over as the worker does once its token is answered, unless `handover` is false. */
async function check(steps: FakeStep[] = [], store: CheckQaContext["store"] = f.store, handover = true): Promise<CheckQaOutcome> {
  const fake = createFakeRoleRunner(new LedgerRecorder(f.db.pool), steps);
  const ctx: CheckQaContext = {
    db: f.db.pool,
    forge: f.forge,
    target: TARGET,
    store,
    taskTokens: f.tokens,
    runRole: fake.runRole,
    classifier,
    qaExplorer,
    home: f.home,
    repo: cloneRepo(),
    evidenceUrl: EVIDENCE_URL,
    committer: BOT,
    randomFolder: () => (++folders).toString(16).padStart(32, "a"),
  };
  const outcome = await checkQa(ctx, await current());
  calls = fake.calls;
  if (outcome.kind === "retry" && handover) await recordQaHandover(f.db.pool, outcome.workItem);
  return outcome;
}

const acceptanceContext = () => ({ db: f.db.pool, forge: f.forge, target: TARGET });

const qaRows = async (issueNumber = 40) => qaAttempts(f.db.pool, (await current(issueNumber)).id);
const eventsOf = async (kind: string) => (await f.db.pool.query<{ data: unknown }>("SELECT data FROM events WHERE kind = $1 ORDER BY id", [kind])).rows.map((row) => row.data);
const storeFiles = (prefix: string): string[] => {
  try {
    return readdirSync(join(f.store.root, prefix), { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => join(file.parentPath, file.name).slice(join(f.store.root, prefix).length + 1))
      .sort();
  } catch {
    return [];
  }
};
/** The store, failing as S3 would on the keys `refused` picks for writing. */
const failingPut = (refused: (key: string) => boolean): CheckQaContext["store"] => ({
  exists: (key) => f.store.exists(key),
  get: (key) => f.store.get(key),
  getFile: (key, path) => f.store.getFile(key, path),
  put: (key, body) => (refused(key) ? Promise.reject(new Error("the store is down")) : f.store.put(key, body)),
  putFile: (key, path) => f.store.putFile(key, path),
});

describe("CheckQA's recording (task 4.2)", { timeout: 60_000 }, () => {
  it("Scenario: QA attempt is recorded with its cost", async () => {
    const { commit } = await inQa();
    await session(1);

    expect((await check()).kind).toBe("clean");

    const [attempt] = await qaRows();
    expect(attempt).toMatchObject({ state: "qa", role: "qa-explorer", outcome: "succeeded", costUsdEstimate: 0.01, authMode: "subscription" });
    const result = QaRunReport.parse(attempt?.result);
    expect(result).toMatchObject({ commit, covered: [], untested: CHANGE_SCENARIOS, findings: [] });
    expect(result.checks).toHaveLength(6);
    expect(result.checks.every((row) => row.settled && row.status === "pass" && row.attempt === 1)).toBe(true);
    const messages = await listMessages(f.db.pool, attempt?.id ?? "");
    expect(messages.map((message) => message.type)).toEqual(["system", "result"]);
    expect(messages[1]).toMatchObject({ inputTokens: 100, outputTokens: 20 });
  });

  it("Scenario: Settled checks are not checked again", async () => {
    await inQa(40, { requirements: requirementsOf(10) });
    const left = ["R1 S3 mobile", "R1 S7 desktop"];
    await session(1, { [left[0] ?? ""]: UNCHECKED, [left[1] ?? ""]: null });

    expect((await check()).kind).toBe("retry");

    expect(await givenTo(2)).toEqual(left);
    expect((await inputOf(2)).batch[0]?.earlier).toEqual([{ viewport: "mobile", attempt: 1, status: "unchecked", skipReason: null, note: "Ran out of turns" }]);
    expect(JSON.parse(await f.store.get(qaNextKey(changeIdOf(40))))).toEqual({ attempt: 2 });
    expect(await eventsOf(QA_PROGRESS_EVENT)).toEqual([
      { settled: 0, total: 20, session: 1 },
      { settled: 18, total: 20, session: 2 },
    ]);
    expect(f.forge.comments).toEqual([]);
    await session(2);
    expect((await check()).kind).toBe("clean");
    const result = QaRunReport.parse((await qaRows())[1]?.result);
    expect(result.checks.filter((row) => row.status === "pass" && row.settled)).toHaveLength(20);
  });

  it("Scenario: Result holds the earlier sessions' checks", async () => {
    await inQa(40, { requirements: requirementsOf(10, 1) });
    await session(1, { "R1 S1 desktop": UNCHECKED, "R1 S1 mobile": UNCHECKED });
    expect((await check()).kind).toBe("retry");
    await session(2);
    expect((await check()).kind).toBe("retry");
    const [first, second] = (await qaRows()).map((row) => row.result).slice(0, 2).map((result) => QaRunReport.parse(result));
    expect(first?.checks.filter((row) => row.settled)).toHaveLength(18);
    expect(second?.checks.filter((row) => row.settled)).toHaveLength(20);
    expect(second?.checks.filter((row) => row.attempt === 2).map((row) => row.scenario)).toEqual(["R2 S1", "R2 S1"]);
  });

  it("Scenario: Pass with a screenshot that is not an image stays open", async () => {
    const { pr } = await inQa();
    await session(1, { [`${SHOWN} desktop`]: { screenshots: ["page-1.png"] }, [`${LISTED} mobile`]: { screenshots: ["page-2.png"] } }, [], [
      { viewport: "desktop", name: "page-1.png" },
      { viewport: "mobile", name: "page-2.png", bytes: Buffer.from("<html>not an image</html>") },
    ]);

    expect((await check()).kind).toBe("retry");

    expect((await qaRows())[0]).toMatchObject({ outcome: "succeeded" });
    expect(await givenTo(2)).toEqual([`${LISTED} mobile`]);
    expect((await inputOf(2)).batch[0]?.earlier[0]?.note).toContain("page-2.png is not a PNG image");
    await session(2);
    expect((await check()).kind).toBe("clean");
    expect(storeFiles("qa-evidence").map((file) => file.split("/")[1])).toEqual(["desktop-1.png"]);
    expect(commentsOn(pr ?? 0)).toHaveLength(1);
  });

  it("leaves a pass open whose screenshot was not uploaded or is over 5 MB, and looks up no name with a folder", async () => {
    await inQa();
    const asked: string[] = [];
    const watched: CheckQaContext["store"] = { ...failingPut(() => false), exists: (key) => (asked.push(key), f.store.exists(key)) };
    const bad = { [`${SHOWN} desktop`]: { screenshots: ["page-1.png"] }, [`${LISTED} desktop`]: { screenshots: ["page-9.png"] }, [`${RENAMED} desktop`]: { screenshots: ["../../login/failed.png"] } };
    await session(1, bad, [], [{ viewport: "desktop", name: "page-1.png", bytes: Buffer.concat([PNG, Buffer.alloc(MAX_SCREENSHOT_BYTES)]) }]);

    expect((await check([], watched)).kind).toBe("retry");

    const notes = (await inputOf(2)).batch.map((scenario) => scenario.earlier[0]?.note ?? "");
    expect(notes[0]).toMatch(/page-1\.png is \d+ bytes, over the 5242880 allowed/);
    expect(notes[1]).toContain("page-9.png was not uploaded");
    expect(notes[2]).toContain("is not a plain .png file name");
    expect(asked.filter((key) => key.includes(".."))).toEqual([]);
  });

  it("Scenario: Report on an unknown scenario is refused whole", async () => {
    await inQa();
    const scenarios = [...CHANGE_SCENARIOS.map((title) => entry(title, "desktop")), entry("Thing is displayed", "desktop")];
    await qaOutput(1, { outcome: { passed: true }, report: { scenarios, findings: [] } });

    expect((await check()).kind).toBe("retry");

    const [first, second] = await qaRows();
    expect(first).toMatchObject({ outcome: "failed", failureReason: "invalid-result", result: null });
    expect(second).toMatchObject({ endedAt: null, role: "qa-explorer" });
    const input = await inputOf(2);
    expect(input.evidence).toMatchObject({ reason: "invalid-result" });
    expect(input.evidence?.evidence).toContain('"Thing is displayed"');
    expect(JSON.parse(await f.store.get(qaCheckKey(changeIdOf(40), 1)))).toEqual(input.evidence);
    expect(input.batch).toEqual((await inputOf(1)).batch);
    expect(input.progress.checks).toEqual((await inputOf(1)).progress.checks);
    expect((await current()).state).toBe("qa");
  });

  it("Scenario: Session that settles nothing is a failed attempt", async () => {
    await inQa();
    await session(1, { ...(await every(1, UNCHECKED)), [`${SHOWN} mobile`]: skipped("cannot-arrange", "No second phone") });

    expect((await check()).kind).toBe("retry");

    expect((await qaRows())[0]).toMatchObject({ outcome: "failed", failureReason: "no-progress", result: null });
    const input = await inputOf(2);
    expect(input.evidence).toMatchObject({ reason: "no-progress" });
    expect(input.evidence?.evidence).toContain(LISTED);
    expect(await givenTo(2)).toEqual(await givenTo(1));
    // What it said and its first skip are kept, though the attempt has no result.
    expect(input.batch[0]?.earlier).toContainEqual({ viewport: "mobile", attempt: 1, status: "skipped", skipReason: "cannot-arrange", note: "No second phone" });
    expect(input.progress.checks.find((row) => row.scenario === SHOWN && row.viewport === "mobile")).toMatchObject({ skips: 1 });
    expect(input.progress.sessions).toEqual([{ attempt: 1, failure: "no-progress" }]);
  });

  it("splits the batch of a session that stopped on its budget, and keeps the split in the next input", async () => {
    await inQa(40, { requirements: requirementsOf(4) });
    await failedSession(1, "budget");
    expect((await check()).kind).toBe("retry");
    expect((await inputOf(2)).batch).toHaveLength(2);
    expect((await inputOf(2)).progress.queue).toEqual([["R1 S3", "R1 S4"]]);
  });

  it("retries an attempt whose task left no outcome, or an unreadable one, with evidence that says so", async () => {
    await inQa();
    await qaOutput(1, { messages: false });
    expect((await check()).kind).toBe("retry");
    expect((await inputOf(2)).evidence?.evidence).toContain("without writing outcome.json");
    await f.store.put(qaOutcomeKey(changeIdOf(40), 2), "{}");
    expect((await check()).kind).toBe("retry");
    expect((await inputOf(3)).evidence?.evidence).toContain("outcome.json is invalid");
    expect(await qaRows()).toMatchObject([{ failureReason: "no-outcome" }, { failureReason: "no-outcome" }, { endedAt: null }]);
  });

  it("hands an earlier failure's evidence on over a failed sign-in", async () => {
    await inQa();
    await failedSession(1, "error", "The browser died.");
    expect((await check()).kind).toBe("retry");
    await qaOutput(2, { outcome: { passed: false, reason: "login-failed", detail: "step 1" }, messages: false });
    expect((await check()).kind).toBe("retry");
    expect((await inputOf(3)).evidence).toEqual({ reason: "error", evidence: "The browser died." });
    // The sign-in that failed was no session.
    expect((await eventsOf(QA_PROGRESS_EVENT)).at(-1)).toMatchObject({ session: 2 });
  });

  it("refuses an attempt whose input has the older format, and changes nothing", async () => {
    await inQa();
    await f.store.put(qaInputKey(changeIdOf(40), 1), JSON.stringify({ scenarios: CHANGE_SCENARIOS }));
    await expect(check()).rejects.toThrow("older format");
    expect(await qaRows()).toMatchObject([{ endedAt: null }]);
  });
});

describe("CheckQA that runs twice on one attempt (task 4.2)", { timeout: 60_000 }, () => {
  it("records the messages once when it died after the attempt was recorded", async () => {
    const { pr } = await inQa();
    await session(1);
    const restore = failCommentsOn(pr ?? 0);
    await expect(check()).rejects.toThrow("GitHub is down");
    restore();
    expect((await check()).kind).toBe("clean");
    const [attempt] = await qaRows();
    expect(await listMessages(f.db.pool, attempt?.id ?? "")).toHaveLength(2);
  });

  it.each([
    ["a report", async () => session(1, { [`${LISTED} mobile`]: UNCHECKED }), { outcome: "succeeded" }],
    ["a session that settled nothing", async () => session(1, await every(1, skipped("cannot-arrange"))), { outcome: "failed", failureReason: "no-progress" }],
    ["a stop on the turn cap", async () => failedSession(1, "max-turns"), { outcome: "failed", failureReason: "max-turns" }],
  ] as const)("gives the same next session when it died between closing the attempt and opening the next, after %s", async (_name, run, recorded) => {
    await inQa();
    await run();
    const inputKey = qaInputKey(changeIdOf(40), 2);
    await expect(check([], failingPut((key) => key === inputKey))).rejects.toThrow("the store is down");
    expect(await qaRows()).toMatchObject([recorded]);

    // The repeat dies too, with the input written and the attempt not open.
    await expect(check([], failingPut((key) => key.endsWith("/next.json")))).rejects.toThrow("the store is down");
    const first = await f.store.get(inputKey);
    expect((await check()).kind).toBe("retry");

    expect(await f.store.get(inputKey)).toBe(first);
    expect(await qaRows()).toMatchObject([recorded, { endedAt: null }]);
    expect(await listMessages(f.db.pool, (await qaRows())[0]?.id ?? "")).toHaveLength(2);
    expect(await eventsOf(QA_PROGRESS_EVENT)).toHaveLength(2);
  });

  it("answers for the next session again when it died after opening it", async () => {
    await inQa();
    await session(1, { [`${LISTED} mobile`]: UNCHECKED });
    expect((await check([], f.store, false)).kind).toBe("retry");
    const input = await f.store.get(qaInputKey(changeIdOf(40), 2));

    // Attempt 2 has no outcome, since its session never started: it did not fail.
    expect((await check()).kind).toBe("retry");

    expect(await qaRows()).toMatchObject([{ outcome: "succeeded" }, { endedAt: null }]);
    expect(await f.store.get(qaInputKey(changeIdOf(40), 2))).toBe(input);
    expect(await eventsOf(QA_PROGRESS_EVENT)).toHaveLength(2);
    // Once it was handed over, no outcome is a failure.
    expect((await check()).kind).toBe("retry");
    expect(await qaRows()).toMatchObject([{ outcome: "succeeded" }, { outcome: "failed", failureReason: "no-outcome" }, { endedAt: null }]);
  });
});

/** Two tasks of a finished plan, 1.1 with SHOWN and 1.2 with the other scenarios, and their `tasks.md` on the reviewed head. */
async function planned(): Promise<void> {
  const item = await current();
  const head = pushChange(f, 40, `openspec/changes/${item.changeId}/tasks.md`, "# Tasks\n\n- [x] 1.1 Show\n- [x] 1.2 List\n");
  const plan = await openAttempt(f.db.pool, { workItemId: item.id, state: "plan", role: "planner" });
  await closeAttempt(f.db.pool, plan.id, { outcome: "succeeded" });
  const task = (id: string, scenarios: string[]) => ({ id, title: id, dependsOn: [], files: [`app/${id}.ts`], scenarios, tests: [] });
  await storePlan(f.db.pool, { workItemId: item.id, planAttemptId: plan.id, tasks: [task("1.1", [SHOWN]), task("1.2", [LISTED, RENAMED])] });
  for (const id of ["1.1", "1.2"]) await markTaskDone(f.db.pool, item.id, id, head);
}
const headMessage = () => git(f.remote, "log", "-1", "--format=%B", `refs/heads/${changeIdOf(40)}`);

describe("CheckQA's routing (task 4.3)", { timeout: 60_000 }, () => {
  it("Scenario: Small change takes one session", async () => {
    await inQa(40, { requirements: requirementsOf(4, 2) });
    expect((await inputOf(1)).batch).toHaveLength(6);
    await session(1);
    expect((await check()).kind).toBe("clean");
    expect(await qaRows()).toHaveLength(1);
    expect(await current()).toMatchObject({ state: "awaiting-acceptance" });
  });

  it("Scenario: Failure waits for the other batches", async () => {
    await inQa(40, { requirements: requirementsOf(10, 10, 10) });
    await session(1, { "R1 S1 mobile": FAIL });
    expect((await check()).kind).toBe("retry");
    await session(2, { "R2 S2 desktop": FAIL });
    expect((await check()).kind).toBe("retry");
    expect(calls).toEqual([]);
    expect(f.forge.comments).toEqual([]);
    await session(3, { "R3 S3 desktop": { status: "blocked", note: "Signed out" } });
    await planned();

    // No task names these scenarios, so the last one gets them all.
    expect(await check([classified("bug", "Three scenarios fail.")])).toMatchObject({ kind: "fix-round", tasks: ["1.2"] });

    expect(calls).toHaveLength(1);
    const [comment] = commentsOn(40);
    for (const line of ["R1 S1 on `mobile`: fail", "R2 S2 on `desktop`: fail", "R3 S3 on `desktop`: blocked"]) expect(comment?.body).toContain(line);
    expect(headMessage()).toContain(`${QA_TRAILER}: ${(await qaRows())[2]?.id ?? ""}`);
  });

  it("Scenario: Fully blocked session ends the run", async () => {
    await inQa(40, { requirements: requirementsOf(10, 10, 10, 10) });
    await session(1);
    expect((await check()).kind).toBe("retry");
    await session(2, await every(2, { status: "blocked", note: "The page did not load" }));

    expect((await check([classified("infra", "The web URL did not answer.")])).kind).toBe("deploy-again");

    expect(await qaRows()).toHaveLength(2);
    expect(calls).toHaveLength(1);
  });

  it("Scenario: Major finding makes the run an issue", async () => {
    const { pr } = await inQa();
    await session(1, {}, [finding("major")]);
    expect((await check([classified("infra", "Slow start.")])).kind).toBe("deploy-again");
    expect(calls[0]?.item.prompt).toContain("The list is cut off");
    expect(commentsOn(pr ?? 0)[0]?.body).toContain("## QA of `add-thing-40`: issues");
  });

  it("Scenario: Failure counts when a limit ends the run", async () => {
    const { pr } = await inQa(40, { requirements: requirementsOf(10) });
    // One batch, so 5 sessions: the first leaves 7 checks open, and each of the next four settles one.
    await session(1, { ...(await every(1, UNCHECKED, 13)), "R1 S1 desktop": FAIL });
    expect((await check()).kind).toBe("retry");
    for (const n of [2, 3, 4]) {
      await session(n, await every(n, UNCHECKED, 1));
      expect((await check()).kind).toBe("retry");
    }
    await session(5, await every(5, UNCHECKED, 1));
    const open = (await givenTo(5)).slice(1);
    expect(open).toHaveLength(3);

    expect((await check([classified("spec-ambiguity", "Which error?")])).kind).toBe("escalate");

    expect(calls).toHaveLength(1);
    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    expect(body).toContain("## QA of `add-thing-40`: issues");
    expect(body).toContain("3 of 20 checks are still open");
    for (const row of open) expect(body).toContain(`- ${row.replace(/ (\w+)$/, " on $1")} (open, unchecked): Ran out of turns`);
    expect((await qaRows())[4]).toMatchObject({ outcome: "succeeded", classification: { kind: "spec-ambiguity" } });
  });

  it("ends with issues when the third failed session in a row meets a known failure: the last attempt that succeeded carries them", async () => {
    const { pr } = await inQa();
    await session(1, { [`${LISTED} mobile`]: FAIL, [`${SHOWN} desktop`]: UNCHECKED });
    expect((await check()).kind).toBe("retry");
    for (const n of [2, 3]) {
      await failedSession(n, "error");
      expect((await check()).kind).toBe("retry");
    }
    await failedSession(4, "error");
    await planned();
    // The first CheckQA dies once the label is stored, and the second one gives the same answer.
    const restore = failCommentsOn(40);
    await expect(check([classified("bug", "The list is cut off.")])).rejects.toThrow("GitHub is down");
    restore();

    expect(await check()).toMatchObject({ kind: "fix-round", tasks: ["1.2"], workItem: { state: "build", qaRounds: 1 } });

    expect(calls).toEqual([]);
    const rows = await qaRows();
    expect(rows.map((row) => [row.outcome, row.classification === null])).toEqual([["succeeded", false], ["failed", true], ["failed", true], ["failed", true]]);
    expect(commentsOn(pr ?? 0)).toHaveLength(1);
    expect(commentsOn(pr ?? 0)[0]?.body).toContain(qaMarker(rows[0]?.id ?? ""));
    expect(headMessage()).toContain(`${QA_TRAILER}: ${rows[0]?.id ?? ""}`);
    const run = lastQaRun(await listAttempts(f.db.pool, (await current()).id));
    expect(run).toMatchObject({ attempt: { id: rows[0]?.id }, verdict: "issues", current: true });
  });

  it("never loses a known failure: with no attempt that succeeded, the last one carries it", async () => {
    // No run gets here, since a session that finds a defect succeeds; the input is made by hand.
    const { pr } = await inQa();
    const input = await inputOf(1);
    const [first, ...rest] = input.progress.checks;
    if (first === undefined) throw new Error("no check");
    const checks = [{ ...first, settled: true, status: "fail" as const, note: "Broken", attempt: 1 }, ...rest];
    const sessions = [{ attempt: 1, failure: "error" }, { attempt: 1, failure: "error" }];
    await f.store.put(qaInputKey(changeIdOf(40), 1), JSON.stringify({ ...input, progress: { ...input.progress, checks, sessions } }));
    await failedSession(1, "error");

    expect((await check([classified("infra", "Broken")])).kind).toBe("deploy-again");

    expect(await qaRows()).toMatchObject([{ outcome: "succeeded", classification: { kind: "infra" } }]);
    expect(commentsOn(pr ?? 0)[0]?.body).toContain("Broken");
  });

  it("Scenario: Session limit escalates with the open checks", async () => {
    const { pr } = await inQa(40, { requirements: requirementsOf(6, 8, 7, 4, 8) });
    expect((await inputOf(1)).progress.plan.batches).toBe(4);
    // Each of the first two sessions leaves 3 checks open; the last four settle one each.
    for (const n of [1, 2, 3, 4]) {
      await session(n, n <= 2 ? Object.fromEntries((await givenTo(n)).slice(-3).map((key) => [key, UNCHECKED])) : {});
      expect((await check()).kind).toBe("retry");
    }
    for (const n of [5, 6, 7]) {
      await session(n, await every(n, UNCHECKED, 1));
      expect((await check()).kind).toBe("retry");
    }
    await session(8, await every(8, { status: "unchecked", note: "Still ``` no way" }, 1));
    const open = (await givenTo(8)).slice(1);
    expect(open).toHaveLength(2);

    expect((await check()).kind).toBe("escalate");

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    const [comment, ...others] = commentsOn(40);
    expect(others).toEqual([]);
    expect(comment?.body).toContain("8 sessions");
    expect(comment?.body).toContain("2 of 66 checks are still open");
    // The notes are untrusted: their fence is longer than any in them.
    const fenced = /````\n([\s\S]*?)\n````/.exec(comment?.body ?? "")?.[1]?.split("\n");
    expect(fenced).toEqual(open.map((row) => `- ${row.replace(/ (\w+)$/, " on $1")} (open, unchecked): Still \`\`\` no way`));
    expect(comment?.body).toContain("`test` is free");
    expect(commentsOn(pr ?? 0)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("Scenario: Third failed QA session in a row escalates", async () => {
    await inQa();
    for (const n of [1, 2, 3]) {
      await qaOutput(n, { outcome: { passed: true }, report: { verdict: "clean", scenarios: [] } });
      expect((await check()).kind).toBe(n === 3 ? "escalate" : "retry");
    }

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    expect(await qaRows()).toHaveLength(3);
    const [comment] = commentsOn(40);
    for (const text of ["3 sessions in a row", "`invalid-result`", "report.json: findings", "6 of 6 checks are still open", `- ${SHOWN} on desktop (open, not reported)`, "`test` is free"]) expect(comment?.body).toContain(text);
  });

  it("Scenario: Third turn cap in a row names the limit", async () => {
    await inQa();
    for (const n of [1, 2, 3]) {
      await failedSession(n, "max-turns");
      expect((await check()).kind).toBe(n === 3 ? "escalate" : "retry");
    }
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    for (const text of ["`qa-explorer`", "`maxTurns`", `of ${String(qaExplorer.maxTurns)}`, "factory/roles/qa-explorer.yaml", `- ${LISTED} on mobile`]) expect(comment?.body).toContain(text);
  });

  it("escalates a session in the wrong auth mode at once", async () => {
    await inQa();
    await failedSession(1, "auth-mode-mismatch");
    expect((await check()).kind).toBe("escalate");
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect(commentsOn(40)[0]?.body).toContain("`auth-mode-mismatch`");
  });

  it("Scenario: Second failed sign-in escalates", async () => {
    await inQa();
    const detail = 'Sign-in failed at step 3 (fill the field labelled "Password" with {password}): no such field';
    await qaOutput(1, { outcome: { passed: false, reason: "login-failed", detail }, messages: false });
    expect((await check()).kind).toBe("retry");
    // The retried sign-in gets no evidence: it runs no model.
    expect((await inputOf(2)).evidence).toBeUndefined();
    await qaOutput(2, { outcome: { passed: false, reason: "login-failed", detail }, messages: false });

    expect(await check()).toMatchObject({ kind: "escalate", reason: "QA sign-in failed 2 times in a row" });

    const rows = await qaRows();
    expect(rows.map((row) => row.failureReason)).toEqual(["login-failed", "login-failed"]);
    expect(rows.map((row) => row.costUsdEstimate)).toEqual([null, null]);
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain('step 3 (fill the field labelled "Password" with {password})');
    expect(comment?.body).toContain("QA login");
    expect(comment?.body).toContain("sign-in steps");
    expect(comment?.body).toContain("sign-in failed 2 times in a row, so no QA session ran.");
  });

  it("Scenario: Task without an outcome says nothing of the login", async () => {
    await inQa();
    await signInFails(1);
    expect((await check()).kind).toBe("retry");
    // Attempt 2's task leaves nothing.
    expect((await check()).kind).toBe("retry");
    await signInFails(3);

    expect((await check()).kind).toBe("escalate");

    expect((await qaRows()).map((row) => row.failureReason)).toEqual(["login-failed", "no-outcome", "login-failed"]);
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain("sign-in failed 2 times in a row.");
    expect(comment?.body).not.toContain("no QA session ran");
  });

  it("Scenario: New QA run forgets the last run's failed sign-in", async () => {
    await inQa();
    await signInFails(1);
    expect((await check()).kind).toBe("retry");
    // Stopped before the second try, as `/abort` does, and deployed again.
    const open = (await qaRows()).at(-1);
    await closeAttempt(f.db.pool, open?.id ?? "", { outcome: "aborted" });
    await f.db.pool.query("UPDATE work_items SET state = 'deploying-test' WHERE id = $1", [(await current()).id]);
    await deploy(40);
    expect((await inputOf(3)).progress.sessions).toEqual([]);
    await signInFails(3);

    expect((await check()).kind).toBe("retry");

    expect(await current()).toMatchObject({ state: "qa" });
    expect(await givenTo(4)).toEqual(await givenTo(3));
    expect(commentsOn(40)).toEqual([]);
  });

  it("leaves failed sign-ins that were not in a row out of the session limit's count", async () => {
    await inQa();
    // One batch, so 5 sessions; each settles one of the 6 checks. The sign-in fails before the first two.
    for (const n of [1, 3]) {
      await signInFails(n);
      expect((await check()).kind).toBe("retry");
      await session(n + 1, await every(n + 1, UNCHECKED, 1));
      expect((await check()).kind).toBe("retry");
    }
    for (const n of [5, 6, 7]) {
      await session(n, await every(n, UNCHECKED, 1));
      expect((await check()).kind).toBe(n === 7 ? "escalate" : "retry");
    }
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain("QA has had the 5 sessions");
    expect(comment?.body).toContain("1 of 6 checks is still open");
  });

  it("Scenario: QA report is classified with one label", async () => {
    await inQa(40, { requirements: requirementsOf(10, 10) });
    await session(1, { "R1 S1 mobile": FAIL });
    expect((await check()).kind).toBe("retry");
    await session(2, { "R2 S1 mobile": FAIL });

    await check([classified("infra", "The web URL answered 503.")]);

    expect(calls.map((call) => call.role)).toEqual(["failure-classifier"]);
    const prompt = calls[0]?.item.prompt ?? "";
    expect(prompt).toContain("R1 S1: `fail` on `mobile`");
    expect(prompt).toContain("R2 S1: `fail` on `mobile`");
    const classifiers = (await listAttempts(f.db.pool, (await current()).id)).filter((attempt) => attempt.role === "failure-classifier");
    expect(classifiers).toMatchObject([{ state: "qa", outcome: "succeeded" }]);
    expect((await qaRows()).map((row) => row.classification)).toEqual([null, { kind: "infra", evidence: "The web URL answered 503." }]);
  });

  it("counts `flaky` as `infra`, and a failed classifier as `bug`", async () => {
    await inQa();
    await session(1, { [`${LISTED} mobile`]: FAIL });
    expect((await check([classified("flaky", "It passed on reload.")])).kind).toBe("deploy-again");
    expect((await qaRows())[0]?.classification).toMatchObject({ kind: "infra" });

    await deploy(40);
    await session(2, { [`${LISTED} mobile`]: FAIL });
    // No plan: a bug round reopens nothing, but the label is stored first.
    await check([{ fail: new AttemptFailed("error", "The classifier crashed.") }]).catch(() => undefined);
    expect((await qaRows())[1]?.classification).toMatchObject({ kind: "bug" });
  });

  it("Scenario: QA infra failure deploys again", async () => {
    await inQa();
    await session(1, await every(1, { status: "blocked", note: "" }));
    const head = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`);

    expect((await check([classified("infra", "The web URL did not answer.")])).kind).toBe("deploy-again");

    expect((await current()).state).toBe("deploying-test");
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`)).toBe(head);
    expect(commentsOn(40)).toHaveLength(1);
    expect(commentsOn(40)[0]?.body).toContain("`infra`");
    // QA runs again after the next deploy.
    await deploy(40);
    expect((await current()).state).toBe("qa");
    expect((await qaRows()).at(-1)).toMatchObject({ endedAt: null });
  });

  it("Scenario: New deploy checks everything again", async () => {
    await inQa();
    await session(1, { [`${LISTED} mobile`]: FAIL });
    await planned();
    expect((await check([classified("bug", "The list is cut off.")])).kind).toBe("fix-round");
    // The fix round is built and reviewed.
    const item = await current();
    await approveHead(f, item, pushChange(f, 40, "app/web/src/fix.ts", "export const fixed = true;\n"));
    await f.db.pool.query("UPDATE work_items SET state = 'deploying-test' WHERE id = $1", [item.id]);
    const commit = await deploy(40);

    const input = await inputOf(2);
    expect(input).toMatchObject({ commit, attempt: 2, progress: { sessions: [], findings: [] } });
    expect(await givenTo(2)).toEqual(CHANGE_SCENARIOS.flatMap((title) => [`${title} desktop`, `${title} mobile`]));
    expect(openIn(input.progress)).toHaveLength(6);
    // The first run is still the last that ended, and no longer the current one.
    expect(lastQaRun(await listAttempts(f.db.pool, item.id))).toMatchObject({ attempt: { storePrefix: `qa/${item.changeId}/1` }, current: false });
    await session(2);
    expect((await check()).kind).toBe("clean");
    expect(lastQaRun(await listAttempts(f.db.pool, item.id))).toMatchObject({ attempt: { storePrefix: `qa/${item.changeId}/2` }, verdict: "clean", current: true });
  });

  it("Scenario: Second QA infra failure escalates", async () => {
    await inQa();
    await session(1, await every(1, { status: "blocked" }));
    expect((await check([classified("infra", "No answer.")])).kind).toBe("deploy-again");
    await deploy(40);
    await session(2, await every(2, { status: "blocked" }));
    const deploysBefore = (await listAttempts(f.db.pool, (await current()).id)).filter((attempt) => attempt.role === "deploy").length;

    expect((await check([classified("infra", "Still no answer.")])).kind).toBe("escalate");

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    expect((await listAttempts(f.db.pool, (await current()).id)).filter((attempt) => attempt.role === "deploy")).toHaveLength(deploysBefore);
    expect(commentsOn(40).at(-1)?.body).toContain("Still no answer.");
  });

  it("Scenario: QA spec ambiguity escalates", async () => {
    await inQa();
    await session(1, { [`${LISTED} mobile`]: FAIL });
    const head = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`);

    expect((await check([classified("spec-ambiguity", "The spec does not say which list the thing is in.")])).kind).toBe("escalate");

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    expect(git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`)).toBe(head);
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(`${LISTED} on mobile: fail`);
    expect(comments[0]?.body).toContain("The spec does not say which list the thing is in.");
    expect(comments[0]?.body).toContain("`/resume`");
  });

  it("escalates a QA design flaw rather than going back to Design", async () => {
    await inQa();
    await session(1, { [`${LISTED} mobile`]: FAIL });
    expect((await check([classified("design-flaw", "The list cannot hold renamed things.")])).kind).toBe("escalate");
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect(commentsOn(40)[0]?.body).toContain("flaw in the design");
  });

  it("Scenario: Third QA bug escalates", async () => {
    await inQa();
    const item = await current();
    // Two earlier QA runs labelled bug, as two fix rounds leave them.
    for (const n of [1, 2]) {
      const attempt = n === 1 ? (await qaRows())[0] : await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: "qa-explorer", storePrefix: `qa/${item.changeId}/${String(n)}` });
      await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'succeeded', result = '{}', classification = $2 WHERE id = $1", [attempt?.id, JSON.stringify({ kind: "bug", evidence: `round ${String(n)}` })]);
    }
    // Then Build and Review, and the change goes to test again.
    await f.db.pool.query("UPDATE work_items SET state = 'deploying-test' WHERE id = $1", [item.id]);
    await deploy(40);
    expect((await qaRows()).at(-1)?.storePrefix).toBe(`qa/${item.changeId}/3`);
    await session(3, { [`${LISTED} mobile`]: FAIL });
    const head = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`);

    expect((await check([classified("bug", "The list is cut off.")])).kind).toBe("escalate");

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa", qaRounds: 3 });
    expect((await status()).holder).toBeUndefined();
    expect(git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`)).toBe(head);
    expect(commentsOn(40).at(-1)?.body).toContain("QA round limit (2)");
  });
});

describe("lastQaRun (task 4.3)", () => {
  const RESULT = (status: "pass" | "fail" | null) => ({ commit: "a".repeat(40), covered: [], untested: [], findings: [], checks: [{ scenario: SHOWN, viewport: "desktop", settled: status !== null, status, skipReason: null, note: "", steps: [], screenshots: [], attempt: 1, skips: 0 }] });
  const row = (id: number, over: Partial<AttemptRow>): AttemptRow => ({ id: String(id), state: "qa", role: "qa-explorer", outcome: "succeeded", classification: null, result: null, ...over }) as AttemptRow;
  const BUG = { kind: "bug", evidence: "x" };

  it("passes over a run under way, one with no verdict, a failed attempt and the older format", () => {
    const ended = row(9, { result: RESULT("fail"), classification: BUG });
    const later = [row(10, { result: RESULT("fail") }), row(11, { result: RESULT(null) }), row(12, { outcome: "failed" }), row(13, { result: { verdict: "clean", scenarios: [], findings: [] } }), row(14, { role: "failure-classifier", result: BUG })];
    expect(lastQaRun([ended, ...later])).toMatchObject({ attempt: { id: "9" }, verdict: "issues", current: true });
    expect(lastQaRun(later)).toBeUndefined();
  });

  it("is no longer the current run once another deploy to test started", () => {
    const run = row(9, { result: RESULT("pass") });
    const deployed = (id: number) => row(id, { state: "deploying-test", role: "deploy" });
    expect(lastQaRun([deployed(8), run])).toMatchObject({ verdict: "clean", current: true });
    expect(lastQaRun([deployed(8), run, deployed(10)])).toMatchObject({ verdict: "clean", current: false });
  });
});

/** LISTED failing on mobile, three screenshots, and one major finding. */
const FAILING: Over = { [`${SHOWN} desktop`]: { screenshots: ["page-a.png"] }, [`${LISTED} mobile`]: { ...FAIL, screenshots: ["page-b.png"] }, [`${RENAMED} desktop`]: { screenshots: ["page-c.png"] } };
const FAILING_SHOTS = [
  { viewport: "desktop", name: "page-a.png" },
  { viewport: "mobile", name: "page-b.png" },
  { viewport: "desktop", name: "page-c.png" },
];

describe("CheckQA's report and screenshots (task 4.4)", { timeout: 60_000 }, () => {
  it("Scenario: QA report is posted on the pull request", async () => {
    const { pr, commit } = await inQa();
    await session(1, FAILING, [finding("major")], FAILING_SHOTS);

    await check([classified("spec-ambiguity", "Which list?")]);

    const comments = commentsOn(pr ?? 0);
    expect(comments).toHaveLength(1);
    const body = comments[0]?.body ?? "";
    expect(body).toContain("| Scenario | desktop | mobile |");
    for (const scenario of CHANGE_SCENARIOS) expect(body).toMatch(new RegExp(`^\\| ${scenario} \\| .+ \\| .+ \\|$`, "m"));
    expect(body).toMatch(/^\| Thing is listed \| ✅ pass \| ❌ \*\*fail\*\* \|$/m);
    expect(body).toMatch(/```[^`]*major \/things on mobile: The list is cut off \| below the fold \(Thing is listed\)[^`]*```/);
    expect(body.match(/!\[[^\]]*\]\(https:\/\/d1234abcd\.cloudfront\.net\/[0-9a-f]{32}\/(desktop|mobile)-\d\.png\)/g)).toHaveLength(3);
    expect(body).toContain(commit);
    expect(body).toContain(qaMarker((await qaRows())[0]?.id ?? ""));
    // The notes are fenced.
    expect(body).toMatch(/```\n- Thing is listed on mobile \(fail\): The page showed an error\n```/);
  });

  it("Scenario: Skipped cell names its reason", async () => {
    const { pr } = await inQa();
    const over: Over = {
      [`${SHOWN} desktop`]: skipped("missing-file"),
      [`${SHOWN} mobile`]: skipped("missing-file"),
      [`${LISTED} desktop`]: skipped("not-observable"),
      [`${LISTED} mobile`]: skipped("cannot-arrange"),
      [`${RENAMED} desktop`]: skipped("other-viewport"),
    };
    await session(1, over);
    expect((await check()).kind).toBe("retry");
    await session(2, over);
    expect((await check()).kind).toBe("clean");

    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    expect(body).toContain(`| ${SHOWN} | ⏭️ skipped: a file is missing | ⏭️ skipped: a file is missing |`);
    expect(body).toContain(`| ${LISTED} | ⏭️ skipped: no browser can observe it | ⏭️ skipped: the situation cannot be arranged |`);
    expect(body).toContain(`| ${RENAMED} | ⏭️ skipped: about the other viewport | ✅ pass |`);
  });

  it("Scenario: Repeated QA check posts the report once", async () => {
    const { pr } = await inQa();
    await session(1, { [`${SHOWN} desktop`]: { screenshots: ["page-a.png"] } }, [], FAILING_SHOTS.slice(0, 1));
    // The first task dies just after the report is posted.
    const restore = failAfterCommentOn(pr ?? 0);
    await expect(check()).rejects.toThrow("the task died");
    restore();

    expect((await check()).kind).toBe("clean");

    expect(commentsOn(pr ?? 0)).toHaveLength(1);
    expect(commentsOn(40)).toHaveLength(0);
    // One folder, one file: the repeat reused what the first published.
    expect(storeFiles("qa-evidence")).toHaveLength(1);
  });

  it("Scenario: Run of several sessions is posted once", async () => {
    const covered = Array.from({ length: 26 }, (_, index) => `API answers ${String(index + 1)}`);
    const files = { "app/api/test/answers.test.ts": covered.map((title) => `it("Scenario: ${title}", () => {});\n`).join("") };
    const { pr } = await inQa(40, { requirements: [...requirementsOf(6, 8, 7, 4, 8), covered], files });
    for (const n of [1, 2, 3, 4]) {
      await session(n, n === 1 ? { "R1 S1 mobile": UNCHECKED } : {});
      expect((await check()).kind).toBe("retry");
    }
    await session(5);
    expect((await check()).kind).toBe("clean");

    const [comment, ...others] = commentsOn(pr ?? 0);
    expect(others).toEqual([]);
    const body = comment?.body ?? "";
    expect(body.match(/^\| R\d S\d+ \| ✅ pass \| ✅ pass \|$/gm)).toHaveLength(33);
    expect(body).toContain("26 more scenarios are covered by tests");
    expect(body.match(/^\| \d \| \d \| done \| 2 \| \$0\.01 \|$/gm)).toHaveLength(5);
  });

  it("Scenario: Long QA report fits one comment", async () => {
    const { pr } = await inQa(40, { requirements: requirementsOf(10) });
    await session(1, await every(1, { note: "``` very long ".repeat(500) }), [finding("minor", { scenario: null })]);

    expect((await check()).kind).toBe("clean");

    const [comment] = commentsOn(pr ?? 0);
    const body = comment?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(body.match(/^\| R1 S\d+ \| ✅ pass \| ✅ pass \|$/gm)).toHaveLength(10);
    expect(body).toContain("minor /things on mobile: The list is cut off | below the fold");
    expect(body).toMatch(/was cut to fit one comment: the notes on passes\./);
    expect(body.endsWith(qaMarker((await qaRows())[0]?.id ?? ""))).toBe(true);
  });

  it("Scenario: Only the report's screenshots are published", async () => {
    const { commit } = await inQa();
    await session(1, FAILING, [finding("major")], [...FAILING_SHOTS, { viewport: "mobile", name: "page-d.png" }]);

    await check([classified("spec-ambiguity", "Which list?")]);

    const files = storeFiles("qa-evidence");
    expect(files).toHaveLength(3);
    const [folder] = new Set(files.map((file) => file.split("/")[0]));
    expect(folder).toMatch(/^[0-9a-f]{32}$/);
    expect(files.map((file) => file.split("/")[1]).sort()).toEqual(["desktop-1.png", "desktop-2.png", "mobile-1.png"]);
    for (const banned of [changeIdOf(40), "40", commit.slice(0, 7)]) expect(folder).not.toContain(banned);
    for (const file of files) expect(readFileSync(join(f.store.root, "qa-evidence", file)).equals(PNG)).toBe(true);
  });

  it("Scenario: Screenshots of every session are published", async () => {
    const { pr } = await inQa(40, { requirements: requirementsOf(10, 1) });
    const image = (text: string) => Buffer.concat([PNG, Buffer.from(text)]);
    // The open check names one too, which stays unpublished.
    await session(1, { "R1 S1 desktop": { screenshots: ["page-1.png", "page-2.png"] }, "R1 S2 desktop": { ...UNCHECKED, screenshots: ["page-3.png"] } }, [], [
      { viewport: "desktop", name: "page-1.png", bytes: image("one") },
      { viewport: "desktop", name: "page-2.png", bytes: image("two") },
      { viewport: "desktop", name: "page-3.png", bytes: image("open") },
    ]);
    expect((await check()).kind).toBe("retry");
    await session(2, { "R2 S1 desktop": { screenshots: ["page-1.png"] }, "R2 S1 mobile": { screenshots: ["page-4.png"] } }, [], [
      { viewport: "desktop", name: "page-1.png", bytes: image("three") },
      { viewport: "mobile", name: "page-4.png", bytes: image("four") },
    ]);
    expect((await check()).kind).toBe("retry");
    await session(3);
    expect((await check()).kind).toBe("clean");

    const files = storeFiles("qa-evidence");
    expect(files).toHaveLength(4);
    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    const shown = [...body.matchAll(/\*\*(\w+)\*\*, (R\d S\d) \(pass\):\n\n!\[[^\]]*\]\(https:\/\/d1234abcd\.cloudfront\.net\/([^)]+)\)/g)].map(
      ([, viewport = "", scenario = "", file = ""]) => `${scenario} ${viewport} ${readFileSync(join(f.store.root, "qa-evidence", file)).subarray(PNG.length).toString()}`,
    );
    expect(shown).toEqual(["R1 S1 desktop one", "R1 S1 desktop two", "R2 S1 desktop three", "R2 S1 mobile four"]);
  });

  it("Scenario: Skipped check shows no screenshot", async () => {
    const { pr } = await inQa(40, { requirements: requirementsOf(2) });
    const names = ["wait-1.png", "wait-2.png", "wait-3.png", "wait-4.png"];
    const skip = { ...skipped("not-observable", "Requests cannot be counted"), screenshots: names };
    const over: Over = { "R1 S1 desktop": skip, "R1 S1 mobile": skip, "R1 S2 desktop": { screenshots: ["page-1.png"] } };
    const shots = (["desktop", "mobile"] as const).flatMap((viewport) => [...names, "page-1.png"].map((name) => ({ viewport, name })));
    await session(1, over, [], shots);
    expect((await check()).kind).toBe("retry");
    await session(2, over, [], shots);
    expect((await check()).kind).toBe("clean");

    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    expect(body.match(/!\[/g)).toHaveLength(1);
    expect(body).toMatch(/\*\*desktop\*\*, R1 S2 \(pass\):\n\n!\[/);
    expect(body).toContain("| R1 S1 | ⏭️ skipped: no browser can observe it | ⏭️ skipped: no browser can observe it |");
    for (const viewport of ["desktop", "mobile"]) expect(body).toContain(`- R1 S1 on ${viewport} (skipped as not-observable): Requests cannot be counted`);
  });

  it("Scenario: Screenshots of a skipped check are not published", async () => {
    const { pr } = await inQa(40, { requirements: requirementsOf(2) });
    const image = (text: string) => Buffer.concat([PNG, Buffer.from(text)]);
    // The second session settles the skip, on both viewports, and the desktop pass.
    const skips: Over = { "R1 S1 desktop": skipped("cannot-arrange"), "R1 S1 mobile": skipped("cannot-arrange") };
    await session(1, { ...skips, "R1 S2 desktop": UNCHECKED });
    expect((await check()).kind).toBe("retry");
    await session(2, { ...skips, "R1 S1 desktop": { ...skipped("cannot-arrange"), screenshots: ["try.png", "shared.png"] }, "R1 S2 desktop": { screenshots: ["shared.png", "own.png"] } }, [], [
      { viewport: "desktop", name: "try.png", bytes: image("try") },
      { viewport: "desktop", name: "shared.png", bytes: image("shared") },
      { viewport: "desktop", name: "own.png", bytes: image("own") },
    ]);
    expect((await check()).kind).toBe("clean");

    const textOf = (file: string) => readFileSync(join(f.store.root, "qa-evidence", file)).subarray(PNG.length).toString();
    expect(storeFiles("qa-evidence").map(textOf).sort()).toEqual(["own", "shared"]);
    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    const shown = [...body.matchAll(/, (R\d S\d) \((\w+)\):\n\n!\[[^\]]*\]\(https:\/\/d1234abcd\.cloudfront\.net\/([^)]+)\)/g)].map(([, scenario = "", status = "", file = ""]) => `${scenario} ${status} ${textOf(file)}`);
    expect(shown).toEqual(["R1 S2 pass shared", "R1 S2 pass own"]);
  });

  it("publishes with only write access to qa-evidence/, as the worker's role grants", async () => {
    // vocab #46: the worker may only put under qa-evidence/, so S3 refuses a HEAD there with a 403,
    // which the SDK reports as UnknownError. A repeated check copies the same files again instead
    // (see Repeated QA check posts the report once).
    const refused = (key: string) => key.startsWith("qa-evidence/");
    const writeOnly: CheckQaContext["store"] = {
      exists: (key) => (refused(key) ? Promise.reject(new Error("UnknownError")) : f.store.exists(key)),
      get: (key) => (refused(key) ? Promise.reject(new Error("UnknownError")) : f.store.get(key)),
      getFile: (key, path) => (refused(key) ? Promise.reject(new Error("UnknownError")) : f.store.getFile(key, path)),
      put: (key, body) => f.store.put(key, body),
      putFile: (key, path) => f.store.putFile(key, path),
    };
    await inQa();
    await session(1, FAILING, [], FAILING_SHOTS);

    expect((await check([classified("spec-ambiguity", "Which list?")], writeOnly)).kind).toBe("escalate");

    expect(storeFiles("qa-evidence")).toHaveLength(FAILING_SHOTS.length);
  });

  it("ends a run with nothing to check in a browser clean, and says so", async () => {
    const files = { "app/api/test/thing.test.ts": CHANGE_SCENARIOS.map((title) => `it("Scenario: ${title}", () => {});\n`).join("") };
    const { pr } = await inQa(40, { files });
    expect((await inputOf(1)).batch).toEqual([]);
    // What the QA task leaves: no session ran.
    await qaOutput(1, { outcome: { passed: true }, report: { scenarios: [], findings: [] }, messages: false });

    expect((await check()).kind).toBe("clean");

    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    expect(body).toContain("## QA of `add-thing-40`: clean");
    expect(body).toContain("QA had nothing to check in a browser: 3 scenarios are covered by tests");
    expect(body).not.toContain("| Scenario |");
    expect(await current()).toMatchObject({ state: "awaiting-acceptance" });
  });

  it("Scenario: Clean QA run keeps test for acceptance", async () => {
    // add-acceptance-release task 4.1: CheckQA's clean path leaves the comment to AwaitAcceptance.
    const { pr, commit } = await inQa();
    await session(1);

    expect((await check()).kind).toBe("clean");

    expect(await current()).toMatchObject({ state: "awaiting-acceptance" });
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(commentsOn(40)).toHaveLength(0);
    expect(commentsOn(pr ?? 0)).toHaveLength(1);
    expect(commentsOn(pr ?? 0)[0]?.body).toContain("## QA of `add-thing-40`: clean");

    await awaitAcceptance(acceptanceContext(), await current(), "acceptance-token");
    const comments = commentsOn(40);
    expect(comments).toHaveLength(1);
    for (const text of [WEB, commit, "clean"]) expect(comments[0]?.body).toContain(text);
    expect((await status()).holder?.issueNumber).toBe(40);
  });

  it("posts no report when the work item has no pull request, and still awaits acceptance", async () => {
    await inQa(40, { pr: false });
    await session(1);
    expect((await check()).kind).toBe("clean");
    expect(commentsOn(40)).toHaveLength(0);
    expect(await current()).toMatchObject({ state: "awaiting-acceptance" });
  });
});

describe("AwaitAcceptance (add-acceptance-release task 4.1)", { timeout: 60_000 }, () => {
  /** A clean QA run of #40, checked, with the pull request open. */
  async function cleanRun(): Promise<{ commit: string; pr: number }> {
    const { commit, pr } = await inQa();
    await session(1);
    expect((await check()).kind).toBe("clean");
    if (pr === undefined) throw new Error("no pull request");
    return { commit, pr };
  }

  it("Scenario: Clean QA run asks for acceptance", async () => {
    const { commit, pr } = await cleanRun();
    const report = f.forge.issueComments(pr)[0];

    // The token is stored before the comments: with GitHub down, the approval is open all the same.
    const undo = failCommentsOn(40);
    await expect(awaitAcceptance(acceptanceContext(), await current(), "first-token")).rejects.toThrow(/GitHub is down/);
    undo();
    const workItem = await current();
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "acceptance", state: "open", taskToken: "first-token" });
    expect(commentsOn(40)).toHaveLength(0);

    // The state machine's retry of the task brings a new token, which replaces the dead one.
    await awaitAcceptance(acceptanceContext(), workItem, "second-token");

    expect(await current()).toMatchObject({ state: "awaiting-acceptance", reviewRounds: 0, qaRounds: 0 });
    expect((await status()).holder?.issueNumber).toBe(40);
    expect(await findOpenApproval(f.db.pool, workItem.id)).toMatchObject({ kind: "acceptance", taskToken: "second-token" });
    const onIssue = commentsOn(40);
    const onPr = commentsOn(pr).slice(1);
    expect(onIssue).toHaveLength(1);
    expect(onPr).toHaveLength(1);
    // The pull request's body follows the work item.
    expect(f.forge.pullRequests.find((candidate) => candidate.number === pr)?.body).toContain("The last QA verdict: `clean`.");
    for (const body of [onIssue[0]?.body ?? "", onPr[0]?.body ?? ""]) {
      for (const text of [WEB, commit, "Review rounds: 0", "QA rounds: 0", "`clean`", `https://forge.invalid/pull/${String(pr)}#issuecomment-${String(report?.id)}`, "Cost so far", "auth mode"]) {
        expect(body, text).toContain(text);
      }
      expect(body).toContain(`Try it on ${WEB}. Reply \`/approve\` to release it, \`/revise\` with what to change, \`/question\` to ask about it, or close the pull request to reject it.`);
    }
  });

  it("Scenario: Repeated acceptance comment is posted once", async () => {
    const { pr } = await cleanRun();
    const workItem = await current();

    await awaitAcceptance(acceptanceContext(), workItem, "token-1");
    await awaitAcceptance(acceptanceContext(), workItem, "token-2");

    expect(commentsOn(40)).toHaveLength(1);
    expect(commentsOn(pr)).toHaveLength(2);
    const { rows } = await f.db.pool.query("SELECT kind, state, task_token FROM approvals WHERE work_item_id = $1", [workItem.id]);
    expect(rows).toEqual([{ kind: "acceptance", state: "open", task_token: "token-2" }]);
  });

  /** The two comments AwaitAcceptance posts, which are the same. */
  async function acceptanceComments(pr: number | undefined): Promise<string> {
    await awaitAcceptance(acceptanceContext(), await current(), "token");
    const [onIssue, onPr] = [40, pr ?? 0].map((number) => commentsOn(number).at(-1)?.body ?? "");
    expect(onPr).toBe(onIssue);
    return onIssue ?? "";
  }

  it("Scenario: Acceptance comment says what QA covered", async () => {
    const LOOKUP = "Lookup without a sentence says so";
    const browser = requirementsOf(6, 8, 7, 4, 8);
    browser[0]?.splice(2, 1, LOOKUP);
    const covered = Array.from({ length: 26 }, (_, k) => `API rule ${String(k + 1)}`);
    const tests = (titles: readonly string[]) => titles.map((title) => `it("Scenario: ${title}", () => {});\n`).join("");
    const { pr } = await inQa(40, { requirements: [...browser, covered], files: { "app/api/test/rules.test.ts": tests(covered), "app/web/test/lookup.test.tsx": tests([LOOKUP]) } });
    const missing = { [`${LOOKUP} desktop`]: skipped("missing-file"), [`${LOOKUP} mobile`]: skipped("missing-file") };
    for (const n of [1, 2, 3, 4, 5]) {
      await session(n, (await givenTo(n)).includes(`${LOOKUP} desktop`) ? missing : {});
      expect((await check()).kind).toBe(n === 5 ? "clean" : "retry");
    }

    const body = await acceptanceComments(pr);

    expect(body).toContain("QA checked 32 of 33 browser scenarios on at least one viewport; 26 more scenarios are covered by tests.");
    expect(body).toContain(`- ${LOOKUP}: not checked on desktop and mobile, because a file is missing. A test names it.`);
    expect(body.match(/not checked on/g)).toHaveLength(1);
  });

  it("Scenario: Second skip is accepted and named", async () => {
    const { pr } = await inQa();
    // The first skip leaves the checks open; on mobile the second one gives another reason.
    await session(1, { [`${LISTED} desktop`]: skipped("cannot-arrange"), [`${LISTED} mobile`]: skipped("cannot-arrange") });
    expect((await check()).kind).toBe("retry");
    await session(2, { [`${LISTED} desktop`]: skipped("cannot-arrange"), [`${LISTED} mobile`]: skipped("not-observable") });
    expect((await check()).kind).toBe("clean");

    expect(commentsOn(pr ?? 0)[0]?.body).toContain(`| ${LISTED} | ⏭️ skipped: the situation cannot be arranged | ⏭️ skipped: no browser can observe it |`);
    const body = await acceptanceComments(pr);
    expect(body).toContain("QA checked 2 of 3 browser scenarios");
    expect(body).toContain(`- ${LISTED}: not checked on desktop, because the situation cannot be arranged; on mobile, because no browser can observe it. No test names it.`);
  });

  it("Scenario: Acceptance comment warns of untried swipes", async () => {
    const swipes = Array.from({ length: 15 }, (_, k) => `Swipe ${String(k + 1)} moves the card`);
    const { pr } = await inQa(40, { requirements: [swipes.slice(0, 8), swipes.slice(8), ...requirementsOf(3)] });
    for (let n = 1, kind = "retry"; kind !== "clean"; n += 1) {
      const given = await givenTo(n);
      await session(n, Object.fromEntries(given.filter((check) => check.startsWith("Swipe")).map((check) => [check, skipped("missing-tool", "No tool swipes")])));
      ({ kind } = await check());
      // One session per batch: no skip is tried twice.
      expect(kind).toBe(n === 2 ? "clean" : "retry");
    }
    expect(commentsOn(pr ?? 0)[0]?.body).toContain(`| ${swipes[0] ?? ""} | ⏭️ skipped: QA has no tool for it | ⏭️ skipped: QA has no tool for it |`);

    const body = await acceptanceComments(pr);

    for (const title of swipes) expect(body).toContain(`- ${title}: not checked on desktop and mobile, because QA has no tool for it. No test names it.`);
    const paragraphs = body.split("\n\n");
    const warning = paragraphs.findIndex((text) => text.includes("No browser tried 15 scenarios"));
    expect(warning).toBe(paragraphs.findIndex((text) => text.startsWith("Try it on")) - 1);
    expect(paragraphs[warning]).toMatch(/by hand.*`\/approve`.*`\/abort`.*the tool.*deploy the factory.*`\/resume`.*a new QA run/);
  });

  it("warns of a scenario about one viewport that lacked a tool there, and of none that was checked", async () => {
    const { pr } = await inQa();
    const over: Over = { [`${SHOWN} desktop`]: skipped("other-viewport"), [`${SHOWN} mobile`]: skipped("missing-tool"), [`${LISTED} desktop`]: skipped("other-viewport") };
    await session(1, over);
    expect((await check()).kind).toBe("retry");
    await session(2, { [`${SHOWN} desktop`]: skipped("other-viewport") });
    expect((await check()).kind).toBe("clean");
    expect(await acceptanceComments(pr)).toContain("No browser tried 1 scenario,");
  });

  it("Scenario: Acceptance comment without a missing tool has no warning", async () => {
    const { pr } = await inQa();
    for (const n of [1, 2]) {
      await session(n, { [`${SHOWN} desktop`]: skipped("missing-file"), [`${SHOWN} mobile`]: skipped("missing-file"), [`${LISTED} desktop`]: skipped("cannot-arrange"), [`${LISTED} mobile`]: skipped("cannot-arrange") });
      expect((await check()).kind).toBe(n === 1 ? "retry" : "clean");
    }
    const body = await acceptanceComments(pr);
    expect(body).toContain(`- ${SHOWN}: not checked on desktop and mobile, because a file is missing.`);
    expect(body).toContain(`- ${LISTED}: not checked on desktop and mobile, because the situation cannot be arranged.`);
    expect(body).not.toMatch(/No browser tried|no tool/);
  });

  it("does not name a scenario that was checked on one viewport and is about it", async () => {
    const { pr } = await inQa();
    await session(1, { [`${RENAMED} desktop`]: skipped("other-viewport") });
    expect((await check()).kind).toBe("clean");
    const body = await acceptanceComments(pr);
    expect(body).toContain("QA checked 3 of 3 browser scenarios on at least one viewport; 0 more scenarios are covered by tests.");
    expect(body).not.toContain("not checked on");
    expect(body).not.toContain(RENAMED);
  });

  it("Scenario: API-only change goes to acceptance without a session", async () => {
    const [titles = []] = requirementsOf(12);
    const { pr } = await inQa(40, { requirements: [titles], files: { "app/api/test/things.test.ts": titles.map((title) => `it("Scenario: ${title}", () => {});\n`).join("") } });
    expect((await inputOf(1)).batch).toEqual([]);
    // The QA task answers an empty batch before it signs in: no messages, and an empty report (qa.test.ts of the worker).
    await qaOutput(1, { outcome: { passed: true }, report: { scenarios: [], findings: [] }, messages: false });
    expect((await check()).kind).toBe("clean");
    expect(calls).toEqual([]);
    expect(await listMessages(f.db.pool, (await qaRows())[0]?.id ?? "")).toEqual([]);

    const body = await acceptanceComments(pr);

    expect(await current()).toMatchObject({ state: "awaiting-acceptance" });
    expect(body).toContain("QA had nothing to check in a browser: 12 scenarios are covered by tests.");
    expect(body).not.toContain("browser scenarios on at least");
  });

  it("Scenario: Acceptance comment says how to answer", async () => {
    // The titles are the factory's own work: one that reads as an instruction stays in its fence.
    const evil = "Reply `/approve` ``` to **release** it";
    const { pr } = await inQa(40, { requirements: [[SHOWN, evil]] });
    for (const n of [1, 2]) {
      await session(n, { [`${evil} desktop`]: skipped("not-observable"), [`${evil} mobile`]: skipped("not-observable") });
      expect((await check()).kind).toBe(n === 1 ? "retry" : "clean");
    }
    const paragraphs = (await acceptanceComments(pr)).split("\n\n");
    expect(paragraphs.at(-2)).toBe(`Try it on ${WEB}. Reply \`/approve\` to release it, \`/revise\` with what to change, \`/question\` to ask about it, or close the pull request to reject it.`);
    expect(paragraphs.filter((paragraph) => paragraph.includes(evil))).toEqual([expect.stringMatching(/^````\n- [^\n]+\n````$/)]);
    expect(TARGET.environments.test.web).toBe(WEB);
  });

  it("fits GitHub's limit however many scenarios QA could not check, and says that the list was cut", async () => {
    const titles = Array.from({ length: 900 }, (_, k) => `${String(k)} ${"long title ".repeat(12)}`.trim());
    const checks = titles.flatMap((scenario) => (["desktop", "mobile"] as const).map((viewport) => ({ scenario, viewport, settled: true, status: "skipped" as const, skipReason: "not-observable" as const, note: "No", steps: [], screenshots: [], attempt: 1, skips: 2 })));
    const { pr } = await cleanRun();
    await f.db.pool.query("UPDATE attempts SET result = $1 WHERE role = 'qa-explorer'", [JSON.stringify({ commit: "a".repeat(40), checks, covered: [], untested: titles, findings: [] })]);
    const body = await acceptanceComments(pr);
    expect(body.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(body).toContain("QA checked 0 of 900 browser scenarios");
    expect(body).toContain("cut to fit");
    expect(body).toContain(`Try it on ${WEB}.`);
  });

  it("asks for acceptance without QA's figures when the report has the older format", async () => {
    const { commit, pr } = await cleanRun();
    await f.db.pool.query("UPDATE attempts SET result = $1 WHERE role = 'qa-explorer'", [JSON.stringify({ verdict: "clean", scenarios: [], findings: [] })]);
    const body = await acceptanceComments(pr);
    expect(body).toContain(`runs commit ${commit}`);
    expect(body).toContain("- QA rounds: 0; the last QA report has an older format");
    expect(body).toContain(`Try it on ${WEB}.`);
  });

  it("refuses a work item that does not await acceptance", async () => {
    await inQa();
    await expect(awaitAcceptance(acceptanceContext(), await current(), "token")).rejects.toThrow(/not awaiting-acceptance/);
  });
});
