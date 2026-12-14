/**
 * add-qa-explorer tasks 5.2 to 5.4: CheckQA (design.md, "CheckQA"). Each work item reaches `qa`
 * as the cloud's does: reviewed, holding `test`, deployed and smoke-checked by CheckTest, which
 * opens QA attempt 1. What the QA task leaves (outcome, report, messages, screenshots) is written
 * to the store as `factory-qa` writes it; the classifier is a scripted role runner.
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeployInput, QaInput, type DeployOutcome, type QaOutcome, type QaReport } from "@ceh/factory-artifacts";
import { environmentStatus, findOpenApproval, findWorkItemByIssue, LedgerRecorder, listAttempts, listMessages, openAttempt, type WorkItemRow } from "@ceh/factory-ledger";
import { AttemptFailed, loadRole, type Role } from "@ceh/factory-roles";
import { beforeAll, describe, expect, it } from "vitest";
import { init, success } from "../../roles/test/fake-session.ts";
import { awaitAcceptance, type AwaitAcceptanceContext } from "../src/acceptance.ts";
import { acquireTestState } from "../src/acquire-test.ts";
import { checkQa, MAX_SCREENSHOT_BYTES, qaMarker, type CheckQaContext, type CheckQaOutcome } from "../src/check-qa.ts";
import { checkTest } from "../src/check-test.ts";
import { deployInputKey, deployOutcomeKey, synthOutcomeKey } from "../src/deploy-io.ts";
import { prepareTest } from "../src/prepare-test.ts";
import { qaCheckKey, qaInputKey, qaMessagesKey, qaNextKey, qaOutcomeKey, qaReportKey, qaScreenshotKey } from "../src/qa-io.ts";
import { qaAttempts } from "../src/qa-run.ts";
import { TEST_ENVIRONMENT } from "../src/test-environment.ts";
import { classified } from "./build-harness.ts";
import { CHANGE_SCENARIOS, changeIdOf, reviewedWorkItem, TARGET, useDeployFixture } from "./deploy-fixture.ts";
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
async function inQa(issueNumber = 40, options: { pr?: boolean } = {}): Promise<{ commit: string; pr: number | undefined }> {
  const item = await reviewedWorkItem(f, issueNumber);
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
const entry = (scenario: string, viewport: "desktop" | "mobile", status: Entry["status"] = "pass", screenshots: string[] = []): Entry => ({
  scenario,
  viewport,
  status,
  skipReason: status === "skipped" ? "not-observable" : null,
  steps: [`open ${WEB}`],
  screenshots,
  note: status === "pass" ? "" : `${status} on ${viewport}: the page showed an error`,
});
/** Every scenario passing on both viewports. */
const allPass = (): Entry[] => CHANGE_SCENARIOS.flatMap((scenario) => [entry(scenario, "desktop"), entry(scenario, "mobile")]);
const CLEAN: QaReport = { verdict: "clean", scenarios: allPass(), findings: [] };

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

let calls: FakeCall[] = [];
let folders = 0;

async function check(steps: FakeStep[] = [], issueNumber = 40, store: CheckQaContext["store"] = f.store): Promise<CheckQaOutcome> {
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
  const outcome = await checkQa(ctx, await current(issueNumber));
  calls = fake.calls;
  return outcome;
}

const acceptanceContext = (): AwaitAcceptanceContext => ({ db: f.db.pool, forge: f.forge, target: TARGET, store: f.store });

const qaRows = async (issueNumber = 40) => qaAttempts(f.db.pool, (await current(issueNumber)).id);
const storeFiles = (prefix: string): string[] => {
  try {
    return readdirSync(join(f.store.root, prefix), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(join(f.store.root, prefix).length + 1))
      .sort();
  } catch {
    return [];
  }
};

describe("CheckQA's recording, checks and retries (task 5.2)", { timeout: 60_000 }, () => {
  it("Scenario: QA attempt is recorded with its cost", async () => {
    await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: CLEAN });

    expect((await check()).kind).toBe("clean");

    const [attempt] = await qaRows();
    expect(attempt).toMatchObject({ state: "qa", role: "qa-explorer", outcome: "succeeded", result: CLEAN, costUsdEstimate: 0.01, authMode: "subscription" });
    const messages = await listMessages(f.db.pool, attempt?.id ?? "");
    expect(messages.map((message) => message.type)).toEqual(["system", "result"]);
    expect(messages[1]).toMatchObject({ inputTokens: 100, outputTokens: 20 });
  });

  it("a repeated CheckQA after the attempt was recorded records its messages once", async () => {
    const { pr } = await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: CLEAN });
    const restore = failCommentsOn(pr ?? 0);
    await expect(check()).rejects.toThrow("GitHub is down");
    restore();
    expect((await check()).kind).toBe("clean");
    const [attempt] = await qaRows();
    expect(await listMessages(f.db.pool, attempt?.id ?? "")).toHaveLength(2);
  });

  it("Scenario: Report missing a viewport is refused", async () => {
    await inQa();
    const desktopOnly: QaReport = { verdict: "clean", scenarios: CHANGE_SCENARIOS.map((scenario) => entry(scenario, "desktop")), findings: [] };
    await qaOutput(1, { outcome: { passed: true }, report: desktopOnly });

    expect((await check()).kind).toBe("retry");

    const [first, second] = await qaRows();
    expect(first).toMatchObject({ outcome: "failed", failureReason: "invalid-result" });
    const evidence = JSON.parse(await f.store.get(qaCheckKey(changeIdOf(40), 1))) as { reason: string; evidence: string };
    expect(evidence.reason).toBe("invalid-result");
    expect(evidence.evidence).toContain("Missing on `mobile`");
    for (const scenario of CHANGE_SCENARIOS) expect(evidence.evidence).toContain(scenario);
    // The next attempt is open, with the evidence in its input.
    expect(second).toMatchObject({ endedAt: null, role: "qa-explorer" });
    expect(JSON.parse(await f.store.get(qaNextKey(changeIdOf(40))))).toEqual({ attempt: 2 });
    const input = QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 2))));
    expect(input.evidence).toEqual(evidence);
    expect((await current()).state).toBe("qa");
    expect(f.forge.comments).toEqual([]);
  });

  it("refuses a report whose scenario titles are not the change's, or whose finding names another scenario", async () => {
    await inQa();
    const renamed: QaReport = {
      verdict: "issues",
      scenarios: [...allPass().slice(1), entry("Thing is displayed", "desktop")],
      findings: [{ severity: "major", location: "/things", summary: "slow", scenario: "Things load fast" }],
    };
    await qaOutput(1, { outcome: { passed: true }, report: renamed });
    expect((await check()).kind).toBe("retry");
    const { evidence } = JSON.parse(await f.store.get(qaCheckKey(changeIdOf(40), 1))) as { evidence: string };
    expect(evidence).toContain('Missing on `desktop`: "Thing is shown"');
    expect(evidence).toContain('"Thing is displayed" on `desktop` is not a scenario of the change');
    expect(evidence).toContain('"Things load fast"');
  });

  /** The evidence of attempt 1, which must have failed with `invalid-result`, as attempt 2 gets it. */
  async function refusedEvidence(): Promise<string> {
    const [first, second] = await qaRows();
    expect(first).toMatchObject({ outcome: "failed", failureReason: "invalid-result" });
    expect(second).toMatchObject({ endedAt: null, role: "qa-explorer" });
    const { evidence } = QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 2))));
    expect(evidence?.reason).toBe("invalid-result");
    return evidence?.evidence ?? "";
  }
  /** Every scenario passing, but for the entries given. */
  const withEntries = (...changed: Entry[]): Entry[] => allPass().map((row) => changed.find((other) => other.scenario === row.scenario && other.viewport === row.viewport) ?? row);

  it("Scenario: Clean report with unchecked scenarios is refused", async () => {
    const { pr } = await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: { verdict: "clean", scenarios: withEntries(entry(LISTED, "mobile", "unchecked")), findings: [] } });

    expect((await check()).kind).toBe("retry");

    const evidence = await refusedEvidence();
    expect(evidence).toContain(`Unchecked on \`mobile\`: "${LISTED}"`);
    expect(evidence).not.toContain("Unchecked on `desktop`");
    expect(evidence).not.toContain(SHOWN);
    // No acceptance is asked, and nothing is posted.
    expect((await current()).state).toBe("qa");
    expect(commentsOn(40)).toEqual([]);
    expect(commentsOn(pr ?? 0)).toEqual([]);
  });

  it("Scenario: Issues with unchecked scenarios still count", async () => {
    const { pr } = await inQa();
    const report: QaReport = { verdict: "issues", scenarios: withEntries(entry(SHOWN, "desktop", "fail"), entry(LISTED, "mobile", "unchecked")), findings: [] };
    await qaOutput(1, { outcome: { passed: true }, report });

    expect((await check([classified("infra", "The web URL answered 503.")])).kind).toBe("deploy-again");

    expect((await qaRows())[0]).toMatchObject({ outcome: "succeeded", classification: { kind: "infra" } });
    expect(commentsOn(pr ?? 0)[0]?.body).toMatch(/^\| Thing is listed \| ✅ pass \| ❔ unchecked \|$/m);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.item.prompt).toContain(SHOWN);
    expect(calls[0]?.item.prompt).not.toContain(LISTED);
  });

  it.each(["pass", "fail"] as const)("Scenario: Scenario checked on one viewport only is refused (%s)", async (status) => {
    await inQa();
    const scenarios = withEntries(entry(LISTED, "desktop", status), entry(LISTED, "mobile", "skipped"));
    await qaOutput(1, { outcome: { passed: true }, report: { verdict: status === "fail" ? "issues" : "clean", scenarios, findings: [] } });

    expect((await check()).kind).toBe("retry");

    const evidence = await refusedEvidence();
    expect(evidence).toContain(`"${LISTED}" is skipped on \`mobile\` as \`not-observable\``);
    expect(evidence).not.toContain(SHOWN);
  });

  it("Scenario: Phone-only scenario is skipped on desktop", async () => {
    await inQa();
    const scenarios = withEntries({ ...entry(RENAMED, "desktop", "skipped"), skipReason: "other-viewport" });
    await qaOutput(1, { outcome: { passed: true }, report: { verdict: "clean", scenarios, findings: [] } });
    expect((await check()).kind).toBe("clean");
  });

  it("accepts a scenario skipped on both viewports", async () => {
    await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: { verdict: "clean", scenarios: withEntries(entry(LISTED, "desktop", "skipped"), entry(LISTED, "mobile", "skipped")), findings: [] } });
    expect((await check()).kind).toBe("clean");
  });

  it("Scenario: Screenshot that is not an image is refused", async () => {
    const { pr } = await inQa();
    const scenarios = allPass();
    scenarios[0] = entry(SHOWN, "desktop", "pass", ["page-1.png"]);
    scenarios[1] = entry(SHOWN, "mobile", "pass", ["page-2.png"]);
    await qaOutput(1, {
      outcome: { passed: true },
      report: { verdict: "clean", scenarios, findings: [] },
      shots: [
        { viewport: "desktop", name: "page-1.png" },
        { viewport: "mobile", name: "page-2.png", bytes: Buffer.from("<html>not an image</html>") },
      ],
    });

    expect((await check()).kind).toBe("retry");

    expect((await qaRows())[0]).toMatchObject({ outcome: "failed", failureReason: "invalid-result" });
    const { evidence } = JSON.parse(await f.store.get(qaCheckKey(changeIdOf(40), 1))) as { evidence: string };
    expect(evidence).toContain("page-2.png on `mobile` is not a PNG image");
    expect(storeFiles("qa-evidence")).toEqual([]);
    expect(commentsOn(pr ?? 0)).toEqual([]);
  });

  it("refuses a screenshot that was not uploaded, and one over 5 MB", async () => {
    await inQa();
    const scenarios = allPass();
    scenarios[0] = entry(SHOWN, "desktop", "pass", ["page-1.png", "page-9.png"]);
    await qaOutput(1, {
      outcome: { passed: true },
      report: { verdict: "clean", scenarios, findings: [] },
      shots: [{ viewport: "desktop", name: "page-1.png", bytes: Buffer.concat([PNG, Buffer.alloc(MAX_SCREENSHOT_BYTES)]) }],
    });
    expect((await check()).kind).toBe("retry");
    const { evidence } = JSON.parse(await f.store.get(qaCheckKey(changeIdOf(40), 1))) as { evidence: string };
    expect(evidence).toContain("page-9.png");
    expect(evidence).toContain("was not uploaded");
    expect(evidence).toMatch(/page-1\.png on `desktop` is \d+ bytes, over the 5242880 allowed/);
  });

  it("Scenario: Third failed QA attempt escalates", async () => {
    await inQa();
    const broken = { verdict: "clean", scenarios: [], findings: [] };
    for (const n of [1, 2]) {
      await qaOutput(n, { outcome: { passed: true }, report: broken });
      expect((await check()).kind).toBe("retry");
    }
    await qaOutput(3, { outcome: { passed: true }, report: broken });

    const outcome = await check();

    expect(outcome.kind).toBe("escalate");
    const item = await current();
    expect(item).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    expect(await qaRows()).toHaveLength(3);
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain("QA failed 3 attempts in a row");
    expect(comment?.body).toContain("`invalid-result`");
    expect(comment?.body).toContain("report.json: scenarios");
    expect(comment?.body).toContain("`test` is free");
  });

  it("retries an attempt whose task left no outcome, with evidence that says so", async () => {
    await inQa();
    await qaOutput(1, { messages: false });
    expect((await check()).kind).toBe("retry");
    expect((await qaRows())[0]).toMatchObject({ outcome: "failed", failureReason: "no-outcome" });
    const input = QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 2))));
    expect(input.evidence?.reason).toBe("no-outcome");
    expect(input.evidence?.evidence).toContain("without writing outcome.json");
  });

  it("Scenario: QA stopped on its turn cap escalates at once", async () => {
    await inQa();
    await qaOutput(1, { outcome: { passed: false, reason: "max-turns", detail: "The session stopped at its turn cap." } });

    expect((await check()).kind).toBe("escalate");

    expect(await qaRows()).toHaveLength(1);
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    for (const text of ["`qa-explorer`", "`maxTurns`", `of ${String(qaExplorer.maxTurns)}`, "factory/roles/qa-explorer.yaml"]) expect(comment?.body).toContain(text);
  });

  it("Scenario: Second failed sign-in escalates", async () => {
    await inQa();
    const detail = 'Sign-in failed at step 3 (fill the field labelled "Password" with {password}): no such field';
    await qaOutput(1, { outcome: { passed: false, reason: "login-failed", detail }, messages: false });
    expect((await check()).kind).toBe("retry");
    // The retried sign-in gets no evidence: it runs no model.
    expect(QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 2)))).evidence).toBeUndefined();
    await qaOutput(2, { outcome: { passed: false, reason: "login-failed", detail }, messages: false });

    expect((await check()).kind).toBe("escalate");

    const rows = await qaRows();
    expect(rows.map((row) => row.failureReason)).toEqual(["login-failed", "login-failed"]);
    expect(rows.map((row) => row.costUsdEstimate)).toEqual([null, null]);
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    const [comment] = commentsOn(40);
    expect(comment?.body).toContain('step 3 (fill the field labelled "Password" with {password})');
    expect(comment?.body).toContain("QA login");
    expect(comment?.body).toContain("sign-in steps");
  });

  it("does not count a failed sign-in toward the QA attempts", async () => {
    await inQa();
    const broken = { verdict: "clean", scenarios: [], findings: [] };
    await qaOutput(1, { outcome: { passed: false, reason: "login-failed", detail: "step 1" }, messages: false });
    expect((await check()).kind).toBe("retry");
    for (const n of [2, 3]) {
      await qaOutput(n, { outcome: { passed: true }, report: broken });
      expect((await check()).kind).toBe("retry");
    }
    await qaOutput(4, { outcome: { passed: true }, report: CLEAN });
    expect((await check()).kind).toBe("clean");
  });
});

/** A report with LISTED failing on mobile, three screenshots, and one finding. */
function failingReport(): QaReport {
  return {
    verdict: "issues",
    scenarios: [
      entry(SHOWN, "desktop", "pass", ["page-a.png"]),
      entry(SHOWN, "mobile"),
      entry(LISTED, "desktop"),
      entry(LISTED, "mobile", "fail", ["page-b.png"]),
      entry(RENAMED, "desktop", "pass", ["page-c.png"]),
      entry(RENAMED, "mobile"),
    ],
    findings: [{ severity: "major", location: "/things on mobile", summary: "The list is cut off | below the fold", scenario: LISTED }],
  };
}
const FAILING_SHOTS = [
  { viewport: "desktop", name: "page-a.png" },
  { viewport: "mobile", name: "page-b.png" },
  { viewport: "desktop", name: "page-c.png" },
];

describe("CheckQA's publishing and clean path (task 5.3)", { timeout: 60_000 }, () => {
  it("Scenario: QA report is posted on the pull request", async () => {
    const { pr, commit } = await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });

    await check([classified("spec-ambiguity", "Which list?")]);

    const comments = commentsOn(pr ?? 0);
    expect(comments).toHaveLength(1);
    const body = comments[0]?.body ?? "";
    expect(body).toContain("| Scenario | desktop | mobile |");
    for (const scenario of CHANGE_SCENARIOS) expect(body).toMatch(new RegExp(`^\\| ${scenario} \\| .+ \\| .+ \\|$`, "m"));
    expect(body).toMatch(/^\| Thing is listed \| ✅ pass \| ❌ \*\*fail\*\* \|$/m);
    expect(body).toMatch(/```[^`]*major \/things on mobile: The list is cut off \| below the fold \(Thing is listed\)[^`]*```/);
    expect(body).toContain("major /things on mobile");
    expect(body.match(/!\[[^\]]*\]\(https:\/\/d1234abcd\.cloudfront\.net\/[0-9a-f]{32}\/(desktop|mobile)-\d\.png\)/g)).toHaveLength(3);
    expect(body).toContain(commit);
    expect(body).toContain(qaMarker((await qaRows())[0]?.id ?? ""));
    // The notes and findings are fenced.
    expect(body).toMatch(/```[\s\S]*fail on mobile: the page showed an error[\s\S]*```/);
  });

  it("Scenario: Skipped cell names its reason", async () => {
    const { pr } = await inQa();
    const skipped = (scenario: string, viewport: "desktop" | "mobile", skipReason: Entry["skipReason"]): Entry => ({ ...entry(scenario, viewport, "skipped"), skipReason });
    const scenarios = [
      ...[skipped(SHOWN, "desktop", "missing-file"), skipped(SHOWN, "mobile", "missing-file")],
      ...[skipped(LISTED, "desktop", "not-observable"), skipped(LISTED, "mobile", "cannot-arrange")],
      ...[skipped(RENAMED, "desktop", "other-viewport"), entry(RENAMED, "mobile")],
    ];
    await qaOutput(1, { outcome: { passed: true }, report: { verdict: "clean", scenarios, findings: [] } });

    expect((await check()).kind).toBe("clean");

    const body = commentsOn(pr ?? 0)[0]?.body ?? "";
    expect(body).toContain(`| ${SHOWN} | ⏭️ skipped: a file is missing | ⏭️ skipped: a file is missing |`);
    expect(body).toContain(`| ${LISTED} | ⏭️ skipped: no browser can observe it | ⏭️ skipped: the situation cannot be arranged |`);
    expect(body).toContain(`| ${RENAMED} | ⏭️ skipped: about the other viewport | ✅ pass |`);
  });

  it("Scenario: Repeated QA check posts the report once", async () => {
    const { pr } = await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: { ...CLEAN, scenarios: [entry(SHOWN, "desktop", "pass", ["page-a.png"]), ...allPass().slice(1)] }, shots: [FAILING_SHOTS[0] ?? { viewport: "desktop", name: "page-a.png" }] });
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

  it("Scenario: Only the report's screenshots are published", async () => {
    const { commit } = await inQa();
    const report = failingReport();
    await qaOutput(1, { outcome: { passed: true }, report, shots: [...FAILING_SHOTS, { viewport: "mobile", name: "page-d.png" }] });

    await check([classified("spec-ambiguity", "Which list?")]);

    const files = storeFiles("qa-evidence");
    expect(files).toHaveLength(3);
    const [folder] = new Set(files.map((file) => file.split("/")[0]));
    expect(folder).toMatch(/^[0-9a-f]{32}$/);
    expect(files.map((file) => file.split("/")[1]).sort()).toEqual(["desktop-1.png", "desktop-2.png", "mobile-1.png"]);
    for (const banned of [changeIdOf(40), "40", commit.slice(0, 7)]) expect(folder).not.toContain(banned);
    for (const file of files) expect(readFileSync(join(f.store.root, "qa-evidence", file)).equals(PNG)).toBe(true);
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
    await qaOutput(1, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });

    expect((await check([classified("spec-ambiguity", "Which list?")], 40, writeOnly)).kind).toBe("escalate");

    expect(storeFiles("qa-evidence")).toHaveLength(FAILING_SHOTS.length);
  });

  it("Scenario: Clean QA run keeps test for acceptance", async () => {
    // add-acceptance-release task 4.1: CheckQA's clean path leaves the comment to AwaitAcceptance.
    const { pr, commit } = await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: CLEAN });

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
    await qaOutput(1, { outcome: { passed: true }, report: CLEAN });
    expect((await check()).kind).toBe("clean");
    expect(commentsOn(40)).toHaveLength(0);
    expect(await current()).toMatchObject({ state: "awaiting-acceptance" });
  });
});

describe("AwaitAcceptance (add-acceptance-release task 4.1)", { timeout: 60_000 }, () => {
  /** A clean QA run of #40, checked, with the pull request open. */
  async function cleanRun(): Promise<{ commit: string; pr: number }> {
    const { commit, pr } = await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: CLEAN });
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

  it("Scenario: Acceptance comment says what QA covered", async () => {
    // 38 scenarios, as in M4's exit run: 14 checked on both viewports, 1 on mobile only, 23 on neither.
    const { pr } = await inQa();
    const input = QaInput.parse(JSON.parse(await f.store.get(qaInputKey(changeIdOf(40), 1))));
    const scenarios = Array.from({ length: 38 }, (_, index) => `Scenario number ${String(index + 1)}`);
    await f.store.put(qaInputKey(changeIdOf(40), 1), JSON.stringify({ ...input, scenarios }));
    const entries = scenarios.flatMap((scenario, index) => [
      index < 14 ? entry(scenario, "desktop") : { ...entry(scenario, "desktop", "skipped"), skipReason: index === 14 ? ("other-viewport" as const) : ("not-observable" as const) },
      entry(scenario, "mobile", index < 15 ? "pass" : "skipped"),
    ]);
    await qaOutput(1, { outcome: { passed: true }, report: { verdict: "clean", scenarios: entries, findings: [] } });
    expect((await check()).kind).toBe("clean");

    await awaitAcceptance(acceptanceContext(), await current(), "token");

    for (const number of [40, pr ?? 0]) expect(commentsOn(number).at(-1)?.body).toContain("QA checked 15 of 38 scenarios");
  });

  it("refuses a work item that does not await acceptance", async () => {
    await inQa();
    await expect(awaitAcceptance(acceptanceContext(), await current(), "token")).rejects.toThrow(/not awaiting-acceptance/);
  });
});

describe("CheckQA's classification and routes (task 5.4)", { timeout: 60_000 }, () => {
  it("Scenario: QA report is classified with one label", async () => {
    await inQa();
    const report = failingReport();
    report.scenarios[5] = entry(RENAMED, "mobile", "blocked");
    await qaOutput(1, { outcome: { passed: true }, report, shots: FAILING_SHOTS });

    await check([classified("infra", "The web URL answered 503.")]);

    expect(calls.map((call) => call.role)).toEqual(["failure-classifier"]);
    const prompt = calls[0]?.item.prompt ?? "";
    expect(prompt).toContain(LISTED);
    expect(prompt).toContain(RENAMED);
    const all = await listAttempts(f.db.pool, (await current()).id);
    const classifierAttempts = all.filter((attempt) => attempt.role === "failure-classifier");
    expect(classifierAttempts).toMatchObject([{ state: "qa", outcome: "succeeded" }]);
    expect((await qaRows())[0]?.classification).toEqual({ kind: "infra", evidence: "The web URL answered 503." });
  });

  it("counts `flaky` as `infra`, and a failed classifier as `bug`", async () => {
    await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });
    expect((await check([classified("flaky", "It passed on reload.")])).kind).toBe("deploy-again");
    expect((await qaRows())[0]?.classification).toMatchObject({ kind: "infra" });

    await deploy(40);
    await qaOutput(2, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });
    // No plan: a bug round reopens nothing, but the label is stored first.
    await check([{ fail: new AttemptFailed("error", "The classifier crashed.") }]).catch(() => undefined);
    expect((await qaRows())[1]?.classification).toMatchObject({ kind: "bug" });
  });

  it("Scenario: QA infra failure deploys again", async () => {
    await inQa();
    const blocked: QaReport = { verdict: "issues", scenarios: allPass().map((row) => ({ ...entry(row.scenario, row.viewport, "blocked") })), findings: [] };
    await qaOutput(1, { outcome: { passed: true }, report: blocked });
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

  it("Scenario: Second QA infra failure escalates", async () => {
    await inQa();
    const blocked: QaReport = { verdict: "issues", scenarios: allPass().map((row) => entry(row.scenario, row.viewport, "blocked")), findings: [] };
    await qaOutput(1, { outcome: { passed: true }, report: blocked });
    expect((await check([classified("infra", "No answer.")])).kind).toBe("deploy-again");
    await deploy(40);
    await qaOutput(2, { outcome: { passed: true }, report: blocked });
    const deploysBefore = (await listAttempts(f.db.pool, (await current()).id)).filter((attempt) => attempt.role === "deploy").length;

    expect((await check([classified("infra", "Still no answer.")])).kind).toBe("escalate");

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect((await status()).holder).toBeUndefined();
    expect((await listAttempts(f.db.pool, (await current()).id)).filter((attempt) => attempt.role === "deploy")).toHaveLength(deploysBefore);
    expect(commentsOn(40).at(-1)?.body).toContain("Still no answer.");
  });

  it("Scenario: QA spec ambiguity escalates", async () => {
    await inQa();
    await qaOutput(1, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });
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
    await qaOutput(1, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });
    expect((await check([classified("design-flaw", "The list cannot hold renamed things.")])).kind).toBe("escalate");
    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa" });
    expect(commentsOn(40)[0]?.body).toContain("flaw in the design");
  });

  it("Scenario: Third QA bug escalates", async () => {
    await inQa();
    const item = await current();
    // Two earlier QA reports labelled bug, as two fix rounds leave them.
    for (const n of [1, 2]) {
      const attempt = n === 1 ? (await qaRows())[0] : await openAttempt(f.db.pool, { workItemId: item.id, state: "qa", role: "qa-explorer", storePrefix: `qa/${item.changeId}/${String(n)}` });
      await f.db.pool.query("UPDATE attempts SET ended_at = now(), outcome = 'succeeded', result = $2, classification = $3 WHERE id = $1", [
        attempt?.id,
        JSON.stringify(failingReport()),
        JSON.stringify({ kind: "bug", evidence: `round ${String(n)}` }),
      ]);
    }
    // Then Build and Review, and the change goes to test again.
    await f.db.pool.query("UPDATE work_items SET state = 'deploying-test' WHERE id = $1", [item.id]);
    await deploy(40);
    expect((await qaRows()).at(-1)?.storePrefix).toBe(`qa/${item.changeId}/3`);
    await qaOutput(3, { outcome: { passed: true }, report: failingReport(), shots: FAILING_SHOTS });
    const head = git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`);

    expect((await check([classified("bug", "The list is cut off.")])).kind).toBe("escalate");

    expect(await current()).toMatchObject({ state: "escalated", stoppedIn: "qa", qaRounds: 3 });
    expect((await status()).holder).toBeUndefined();
    expect(git(f.remote, "rev-parse", `refs/heads/${changeIdOf(40)}`)).toBe(head);
    expect(commentsOn(40).at(-1)?.body).toContain("QA round limit (2)");
  });
});
