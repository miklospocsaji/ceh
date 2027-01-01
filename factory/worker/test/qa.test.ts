// `factory-qa --change <id>` (add-qa-explorer task 4.1; design.md, "The QA task", steps 1 to 6),
// with a fake runner, a fake sign-in browser and an FsStore.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { QaOutcome, type QaInput, type QaReport } from "@ceh/factory-artifacts";
import { planQa, qaInputKey, qaLoginScreenshotKey, qaMessagesKey, qaNextKey, qaOutcomeKey, qaReportKey, qaScreenshotKey } from "@ceh/factory-orchestrator";
import { AttemptFailed, createRunner, loadRole, type McpServerConfig, type Recorder, type Role, type RunRole, type WorkItem } from "@ceh/factory-roles";
import { qaFilePath, type LoginElement, type Target } from "@ceh/factory-target";
import { testTarget } from "@ceh/factory-target/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeQuery, success } from "../../roles/test/fake-session.ts";
import { FACTORY_CREDENTIALS } from "../src/build.ts";
import { chromiumArgs, QA_EXIT, runQa, serverConfig, TOUCH_HOOK, type LaunchSignIn, type QaDeps, type SignInBrowser } from "../src/qa.ts";
import { onOrigins } from "../src/qa-browser.ts";
import { FsStore } from "../src/store.ts";

const CHANGE_ID = "add-trajectories";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const LOGIN = { username: "qa@example.com", password: "correct-horse-battery-staple" };
const TOKEN = "eyJhbGciOiJSUzI1NiJ9.access-token-of-the-qa-user.signature";
const SCENARIOS = ["Trajectory is created", "Trajectory is renamed"];

let tmp: string;
let home: string;
let store: FsStore;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "factory-qa-")));
  home = join(tmp, "home");
  store = new FsStore(join(tmp, "store"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** The browser test that names the scenarios, which nothing the session gets may name. */
const BROWSER_TEST = "app/web/test/table.test.tsx";
const SPECS = [
  {
    capability: "trajectories",
    content: `## ADDED Requirements\n\n### Requirement: Trajectories are kept\nThe app SHALL keep trajectories.\n\n${SCENARIOS.map((title) => `#### Scenario: ${title}\n- **WHEN** the user does it\n- **THEN** the list shows it\n`).join("\n")}`,
  },
];

/** The run and its first batch as the worker plans them. */
function plan(): Pick<QaInput, "batch" | "progress"> {
  return planQa({ specs: SPECS, tests: new Map(SCENARIOS.map((title) => [title, [BROWSER_TEST]])), isBrowserTest: (path) => path.startsWith("app/web/test/"), viewports: ["desktop", "mobile"], batchSize: 10 });
}

function qaInput(overrides: Partial<QaInput> = {}): QaInput {
  return {
    target: "vocab",
    changeId: CHANGE_ID,
    attempt: 1,
    commit: COMMIT,
    web: "https://test.vocab.logtion.app",
    issue: { number: 44, title: "Trajectories", body: "Create, list, rename and delete trajectories." },
    proposal: "# Proposal\n\nTrajectories.\n",
    specs: SPECS,
    ...plan(),
    ...overrides,
  };
}

async function writeInput(input: QaInput = qaInput()): Promise<void> {
  await store.put(qaNextKey(CHANGE_ID), JSON.stringify({ attempt: input.attempt }));
  await store.put(qaInputKey(CHANGE_ID, input.attempt), JSON.stringify(input));
}

function report(): QaReport {
  return {
    scenarios: SCENARIOS.flatMap((scenario) => (["desktop", "mobile"] as const).map((viewport) => ({ scenario, viewport, status: "pass" as const, skipReason: null, steps: ["Opened the app"], screenshots: [`${viewport}.png`], note: "The list shows it." }))),
    findings: [],
  };
}

/** What the sign-in page does to its fields, by label or name, once `filled` was typed into. */
type PageScript = (fields: Map<string, string>, filled: string) => void;

/**
 * A sign-in browser that records what it was asked, fails at `failAt` (a label or name), and saves
 * a state holding the token. `page` may clear or change its fields after each filling; a click
 * opens a page without them.
 */
class FakeSignIn implements SignInBrowser {
  readonly calls: string[] = [];
  readonly fields = new Map<string, string>();
  closed = false;
  readonly failAt: string | undefined;
  readonly page: PageScript | undefined;
  constructor(failAt?: string, page?: PageScript) {
    this.failAt = failAt;
    this.page = page;
  }
  private check(element: LoginElement): void {
    const name = "label" in element ? element.label : element.name;
    if (name === this.failAt) throw new Error(`locator.fill: Timeout 30000ms exceeded waiting for getByLabel('${name}', { exact: true })`);
  }
  goto(url: string) {
    this.calls.push(`goto ${url}`);
    return Promise.resolve();
  }
  click(element: LoginElement) {
    this.calls.push(`click ${JSON.stringify(element)}`);
    this.check(element);
    this.fields.clear();
    return Promise.resolve();
  }
  fill(element: LoginElement, value: string) {
    this.calls.push(`fill ${JSON.stringify(element)} ${value === LOGIN.password ? "<password>" : value}`);
    this.check(element);
    const name = "label" in element ? element.label : element.name;
    this.fields.set(name, value);
    this.page?.(this.fields, name);
    return Promise.resolve();
  }
  value(element: LoginElement) {
    this.calls.push(`read ${JSON.stringify(element)}`);
    const value = this.fields.get("label" in element ? element.label : element.name);
    return value === undefined ? Promise.reject(new Error("locator.inputValue: Timeout 30000ms exceeded.\nCall log: waiting")) : Promise.resolve(value);
  }
  waitFor(wait: { origin?: string | undefined; text?: string | undefined }) {
    this.calls.push(`wait ${JSON.stringify(wait)}`);
    return Promise.resolve();
  }
  screenshot(path: string) {
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return Promise.resolve();
  }
  saveState(path: string) {
    const state = { cookies: [{ name: "XSRF", value: "cookie-value-of-the-sign-in" }], origins: [{ origin: "https://test.vocab.logtion.app", localStorage: [{ name: "oidc.user", value: JSON.stringify({ access_token: TOKEN }) }] }] };
    writeFileSync(path, JSON.stringify(state));
    return Promise.resolve();
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
}

interface Session {
  role: Role;
  item: WorkItem;
  servers: Record<string, McpServerConfig>;
  /** Each server's config file, read while the session ran. */
  configs: Record<string, Record<string, unknown>>;
  /** The input folder's files, relative to it, as the session saw them. */
  inputFiles: string[];
  workFiles: string[];
  stateExisted: boolean;
}

interface Run {
  code: number;
  out: string;
  err: string;
  sessions: Session[];
  launches: { origins: readonly string[]; chromiumArgs: readonly string[] }[];
  browser: FakeSignIn;
  /** The waits of the sign-in, in milliseconds. */
  sleeps: number[];
}

interface RunOptions {
  env?: Record<string, string | undefined>;
  target?: Target;
  failAt?: string;
  page?: PageScript;
  /** What the fake session does: it may write screenshots into the output folders and return a result or throw. */
  act?: (session: Session) => unknown;
  createRunRole?: QaDeps["createRunRole"];
}

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

async function qa(options: RunOptions = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const sessions: Session[] = [];
  const launches: Run["launches"] = [];
  const browser = new FakeSignIn(options.failAt, options.page);
  const sleeps: number[] = [];
  const launchSignIn: LaunchSignIn = (launch) => {
    launches.push(launch);
    return Promise.resolve(browser);
  };
  const deps: QaDeps = {
    env: options.env ?? { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value", FACTORY_QA_LOGIN: JSON.stringify(LOGIN), FACTORY_TARGET: "vocab" },
    store,
    home,
    loadTarget: () => Promise.resolve(options.target ?? testTarget()),
    loadRole: (name, target) => loadRole(name, target),
    createRunRole:
      options.createRunRole ??
      (({ recorder, mcpServers }: { recorder: Recorder; mcpServers: Record<string, McpServerConfig> }): RunRole =>
        async (role, item) => {
          const session: Session = {
            role,
            item,
            servers: mcpServers,
            configs: Object.fromEntries(Object.entries(mcpServers).map(([name, server]) => [name, configOf(server)])),
            inputFiles: files(item.inputDir ?? ""),
            workFiles: files(item.worktree),
            stateExisted: existsSync(join(home, "qa-state.json")),
          };
          sessions.push(session);
          await recorder.record(item.id, role.name, { type: "user", message: { role: "user", content: `the page showed ${TOKEN} and ${LOGIN.password}` } } as never);
          return options.act === undefined ? report() : options.act(session);
        }),
    launchSignIn,
    mcpCli: "/opt/playwright-mcp/cli.js",
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  const code = await runQa(["--change", CHANGE_ID], deps);
  return { code, out: out.join(""), err: err.join(""), sessions, launches, browser, sleeps };
}

async function outcome(): Promise<QaOutcome> {
  return QaOutcome.parse(JSON.parse(await store.get(qaOutcomeKey(CHANGE_ID, 1))));
}

/** The server config file a session's server was started with. */
function configOf(server: McpServerConfig | undefined): Record<string, unknown> {
  const args = (server as { args?: string[] } | undefined)?.args ?? [];
  return JSON.parse(readFileSync(args[args.indexOf("--config") + 1] ?? "", "utf8")) as Record<string, unknown>;
}

describe("factory-qa: refusing to start", () => {
  it.each(FACTORY_CREDENTIALS)("Scenario: QA task refuses a factory credential (%s)", async (name) => {
    await writeInput();
    const value = `${name.toLowerCase()}-secret-value`;
    const run = await qa({ env: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "t", FACTORY_QA_LOGIN: JSON.stringify(LOGIN), [name]: value } });
    expect(run.code).toBe(QA_EXIT.invalid);
    expect(run.err).toContain(name);
    expect(run.err).not.toContain(value);
    // Before any browser or session starts, and with no outcome.
    expect(run.launches).toEqual([]);
    expect(run.sessions).toEqual([]);
    expect(await store.exists(qaOutcomeKey(CHANGE_ID, 1))).toBe(false);
  });

  it("starts with only the model credential and the QA login", async () => {
    await writeInput();
    const run = await qa();
    expect(run.err).toBe("");
    expect(run.code).toBe(QA_EXIT.ok);
    expect(await outcome()).toEqual({ passed: true });
  });

  it("refuses an input for another attempt, a missing next.json and a bad --change", async () => {
    await writeInput(qaInput({ attempt: 2 }));
    await store.put(qaNextKey(CHANGE_ID), JSON.stringify({ attempt: 1 }));
    await store.put(qaInputKey(CHANGE_ID, 1), JSON.stringify(qaInput({ attempt: 2 })));
    expect((await qa()).code).toBe(QA_EXIT.invalid);
    rmSync(join(tmp, "store"), { recursive: true, force: true });
    expect((await qa()).code).toBe(QA_EXIT.invalid);
  });
});

describe("factory-qa: the scripted sign-in", () => {
  it("signs in by the declared steps under the origin limits, before the session, with the state outside both read roots", async () => {
    await writeInput();
    const run = await qa();
    const origins = testTarget().environments.test.origins;
    expect(run.launches).toEqual([{ origins, chromiumArgs: chromiumArgs(origins) }]);
    expect(run.browser.calls).toEqual([
      "goto https://test.vocab.logtion.app",
      'click {"role":"button","name":"Sign in"}',
      'fill {"label":"Email address"} qa@example.com',
      'fill {"label":"Password"} <password>',
      'read {"label":"Email address"}',
      'read {"label":"Password"}',
      'click {"role":"button","name":"Sign in"}',
      'wait {"origin":"https://test.vocab.logtion.app","text":"Trajectories"}',
    ]);
    // Nothing was lost, so nothing is waited for or logged.
    expect(run.sleeps).toEqual([]);
    expect(run.out).not.toContain("again");
    expect(run.browser.closed).toBe(true);
    const session = run.sessions[0];
    expect(session?.stateExisted).toBe(true);
    // Both servers start from the saved state; neither read root holds it.
    for (const viewport of ["desktop", "mobile"]) {
      const config = session?.configs[viewport] as { browser: { contextOptions: { storageState: string } } };
      expect(config.browser.contextOptions.storageState).toBe(join(home, "qa-state.json"));
    }
    expect(session?.inputFiles.concat(session.workFiles).some((file) => file.includes("state"))).toBe(false);
    // The prompt holds no password, and says both browsers start signed in.
    expect(session?.item.prompt).not.toContain(LOGIN.password);
    expect(session?.item.prompt).toContain("start signed in");
    // The web URL is the image's target's, not the input's.
    expect(session?.item.prompt).toContain(testTarget().environments.test.web);
  });

  it("puts the username into the text a wait step waits for", async () => {
    const start = "https://test.vocab.logtion.app";
    const steps = [...(testTarget().qa.login?.steps ?? []).slice(0, -1), { wait: { text: "Hello {username}" } }];
    await writeInput();
    const run = await qa({ target: testTarget({ qa: { ...testTarget().qa, login: { start, steps } } }) });
    expect(run.browser.calls.at(-1)).toBe('wait {"text":"Hello qa@example.com"}');
  });

  it("Scenario: Failed sign-in names its step", async () => {
    await writeInput();
    const run = await qa({ failAt: "Password" });
    expect(run.code).toBe(QA_EXIT.ok);
    // No session starts, so no model cost.
    expect(run.sessions).toEqual([]);
    expect(await store.exists(qaMessagesKey(CHANGE_ID, 1))).toBe(false);
    const failed = await outcome();
    expect(failed).toMatchObject({ passed: false, reason: "login-failed" });
    expect(failed.detail).toContain('step 3 (fill the field labelled "Password" with {password})');
    expect(failed.detail).toContain("Check the QA login");
    expect(failed.detail).not.toContain(LOGIN.password);
    // The page's screenshot is kept in the store, never published; the browser is closed.
    expect(await store.exists(qaLoginScreenshotKey(CHANGE_ID, 1))).toBe(true);
    expect(run.browser.closed).toBe(true);
    expect(existsSync(join(home, "qa-state.json"))).toBe(false);
  });

  const CLICK = 'click {"role":"button","name":"Sign in"}';
  const EMAIL = "Email address";
  const PASSWORD = "Password";
  /** The calls from the first field on, without the wait at the end. */
  const formCalls = (run: Run) => run.browser.calls.slice(2, -1);

  it("Scenario: Cleared field is filled again before the click", async () => {
    await writeInput();
    let cleared = false;
    const run = await qa({
      page: (fields, filled) => {
        if (filled === PASSWORD && !cleared) {
          fields.set(EMAIL, "");
          cleared = true;
        }
      },
    });
    expect(formCalls(run)).toEqual([
      'fill {"label":"Email address"} qa@example.com',
      'fill {"label":"Password"} <password>',
      'read {"label":"Email address"}',
      'read {"label":"Password"}',
      'fill {"label":"Email address"} qa@example.com',
      'read {"label":"Email address"}',
      'read {"label":"Password"}',
      CLICK,
    ]);
    expect(run.sleeps).toEqual([500]);
    expect(run.out).toContain('factory-qa: the sign-in filled the field labelled "Email address" again (1 of 3): it was empty\n');
    expect(run.out).not.toContain(LOGIN.username);
    expect(run.sessions).toHaveLength(1);
    expect(await outcome()).toEqual({ passed: true });
  });

  it("Scenario: Field cleared by the second filling is caught", async () => {
    await writeInput();
    let emails = 0;
    const run = await qa({
      page: (fields, filled) => {
        if (filled === PASSWORD && emails === 1) fields.set(EMAIL, "");
        if (filled === EMAIL && ++emails === 2) fields.set(PASSWORD, "");
      },
    });
    expect(formCalls(run).slice(4)).toEqual([
      'fill {"label":"Email address"} qa@example.com',
      'read {"label":"Email address"}',
      'read {"label":"Password"}',
      'fill {"label":"Password"} <password>',
      'read {"label":"Email address"}',
      'read {"label":"Password"}',
      CLICK,
    ]);
    expect(run.out).toContain('"Password" again (2 of 3): it was empty');
    expect(await outcome()).toEqual({ passed: true });
  });

  it("Scenario: Field that stays empty fails the sign-in", async () => {
    await writeInput();
    const run = await qa({ page: (fields) => fields.set(EMAIL, "") });
    expect(run.code).toBe(QA_EXIT.ok);
    expect(run.sessions).toEqual([]);
    expect(run.browser.calls.filter((call) => call === CLICK)).toHaveLength(1);
    expect(run.browser.calls.filter((call) => call.startsWith('fill {"label":"Email address"}'))).toHaveLength(4);
    const failed = await outcome();
    expect(failed).toMatchObject({ passed: false, reason: "login-failed" });
    expect(failed.detail).toContain('the sign-in failed at step 4 (click the button "Sign in"): the field labelled "Email address", filled in step 2, was empty after it was filled 3 more times. Check');
    expect(await store.exists(qaLoginScreenshotKey(CHANGE_ID, 1))).toBe(true);
  });

  it("Scenario: Field the page rewrites fails the sign-in", async () => {
    await writeInput();
    const kept = "QA@EXAMPLE.COM";
    const run = await qa({
      page: (fields, filled) => {
        if (filled === EMAIL) fields.set(EMAIL, kept);
      },
    });
    const failed = await outcome();
    expect(failed).toMatchObject({ passed: false, reason: "login-failed" });
    expect(failed.detail).toContain('the field labelled "Email address", filled in step 2, held something else after it was filled 3 more times');
    for (const text of [JSON.stringify(failed), run.out, run.err]) for (const value of [LOGIN.username, kept]) expect(text).not.toContain(value);
  });

  it("Scenario: Part of a password is not shown", async () => {
    await writeInput();
    const part = LOGIN.password.slice(0, 13);
    const run = await qa({
      page: (fields, filled) => {
        if (filled === PASSWORD) fields.set(PASSWORD, part);
      },
    });
    expect(run.browser.calls.filter((call) => call === CLICK)).toHaveLength(1);
    const written = await store.get(qaOutcomeKey(CHANGE_ID, 1));
    // Control: the field is named.
    expect(written).toContain("held something else");
    expect(run.out).toContain('"Password" again (3 of 3): it held something else');
    for (const text of [written, run.out, run.err]) for (const value of [LOGIN.password, part]) expect(text).not.toContain(value);
  });

  it("Scenario: Field of an earlier page is not looked for", async () => {
    await writeInput();
    const next = { click: { role: "button" as const, name: "Next" } };
    const steps = testTarget().qa.login?.steps ?? [];
    const target = testTarget({ qa: { ...testTarget().qa, login: { start: "https://test.vocab.logtion.app", steps: [...steps.slice(0, 2), next, ...steps.slice(2)] } } });
    const run = await qa({ target });
    expect(formCalls(run)).toEqual([
      'fill {"label":"Email address"} qa@example.com',
      'read {"label":"Email address"}',
      'click {"role":"button","name":"Next"}',
      'fill {"label":"Password"} <password>',
      'read {"label":"Password"}',
      CLICK,
    ]);
    expect(await outcome()).toEqual({ passed: true });
  });

  it("names every field that lost its value, how often each was filled, and one that is gone", async () => {
    await writeInput();
    // The email is lost at once and for good; the password only by the email's third refill.
    let emails = 0;
    await qa({
      page: (fields, filled) => {
        if (filled === EMAIL && ++emails === 4) fields.set(PASSWORD, "");
        fields.set(EMAIL, "");
      },
    });
    expect((await outcome()).detail).toContain(
      'the field labelled "Email address", filled in step 2, was empty after it was filled 3 more times; the field labelled "Password", filled in step 3, was empty after another field was filled again. Check',
    );

    await qa({ page: (fields, filled) => filled === PASSWORD && fields.delete(EMAIL) });
    expect((await outcome()).detail).toContain('step 4 (click the button "Sign in"): the field labelled "Email address", filled in step 2, could not be read: locator.inputValue: Timeout 30000ms exceeded');
  });

  it("checks a field filled twice once, with its later value", async () => {
    await writeInput();
    const steps = testTarget().qa.login?.steps ?? [];
    const target = testTarget({ qa: { ...testTarget().qa, login: { start: "https://test.vocab.logtion.app", steps: [...steps.slice(0, 1), { fill: { label: EMAIL, value: "first" } }, ...steps.slice(1)] } } });
    const run = await qa({ target });
    expect(formCalls(run).filter((call) => call.startsWith("read"))).toEqual(['read {"label":"Email address"}', 'read {"label":"Password"}']);
    expect(run.sleeps).toEqual([]);
    expect(await outcome()).toEqual({ passed: true });
  });

  it("fails the sign-in, naming the variable, when the target signs in and the QA login is unset", async () => {
    await writeInput();
    const run = await qa({ env: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "t" } });
    expect(run.code).toBe(QA_EXIT.ok);
    expect(run.launches).toEqual([]);
    expect(await outcome()).toMatchObject({ passed: false, reason: "login-failed", detail: expect.stringContaining("FACTORY_QA_LOGIN") as unknown });
  });

  it("runs signed out, with no sign-in browser and no state, when the target's QA has no login", async () => {
    await writeInput();
    const target = testTarget({ qa: { ...testTarget().qa, login: undefined, files: undefined } });
    const run = await qa({ target });
    expect(run.launches).toEqual([]);
    const config = run.sessions[0]?.configs["desktop"] as { browser: { contextOptions: Record<string, unknown> } };
    expect(config.browser.contextOptions).not.toHaveProperty("storageState");
    expect(run.sessions[0]?.item.prompt).toContain("signed out");
  });
});

describe("factory-qa: the session", () => {
  it("Scenario: QA input holds no diff", async () => {
    await writeInput();
    const run = await qa();
    const session = run.sessions[0];
    expect(session?.inputFiles).toEqual(["README.md", "issue.md", "proposal.md", "specs/trajectories/spec.md"]);
    // The working folder is empty: no clone, no source file, no tasks.md.
    expect(session?.workFiles).toEqual([]);
    const all = (session?.inputFiles ?? []).join("\n");
    for (const banned of ["diff", "tasks.md", "upload.tsx", ".ts"]) expect(all).not.toContain(banned);
    // Read-only, as the reviewer's input.
    expect(run.sessions[0]?.item.inputDir).toBe(join(home, "input"));
  });

  it("gives the session its batch, the loaded role's turn cap and the target's time zone", async () => {
    await writeInput();
    const run = await qa();
    const session = run.sessions[0];
    for (const text of [...SCENARIOS, "The app SHALL keep trajectories.", "the user does it", "the list shows it", "`Europe/Budapest`", `This session has ${String(session?.role.maxTurns)} turns`, "`app/fixtures/vocab.db`"]) {
      expect(session?.item.prompt, text).toContain(text);
    }
  });

  it("Scenario: QA session is not told the tests", async () => {
    const input = qaInput();
    // The worker's record of the run is not the session's to see either.
    const progress = { ...input.progress, plan: { ...input.progress.plan, covered: ["COVERED-MARKER"] }, findings: [{ severity: "minor" as const, location: "/", summary: "FINDING-MARKER", scenario: null }], sessions: [{ attempt: 1, failure: "FAILURE-MARKER" }] };
    await writeInput({ ...input, progress });
    let folder = "";
    const run = await qa({
      act: (session) => {
        const dir = session.item.inputDir ?? "";
        folder = files(dir).map((file) => `${file}\n${readFileSync(join(dir, file), "utf8")}`).join("\n");
        return report();
      },
    });
    // Control: the scenario is in both.
    for (const text of [run.sessions[0]?.item.prompt ?? "", folder]) {
      expect(text).toContain(SCENARIOS[0]);
      for (const hidden of [BROWSER_TEST, "table.test.tsx", "app/web/test", "COVERED-MARKER", "FINDING-MARKER", "FAILURE-MARKER"]) expect(text, hidden).not.toContain(hidden);
    }
  });

  it("passes an empty batch with an empty report, before the sign-in and with no session (add-qa-skip-check, decision 10)", async () => {
    await writeInput({ ...qaInput(), ...planQa({ specs: SPECS, tests: new Map(SCENARIOS.map((title) => [title, ["app/api/test/list.test.ts"]])), isBrowserTest: () => false, viewports: ["desktop", "mobile"], batchSize: 10 }) });
    // Not even the QA login is needed.
    const run = await qa({ env: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "t" } });
    expect(run.err).toBe("");
    expect(run.code).toBe(QA_EXIT.ok);
    expect(run.launches).toEqual([]);
    expect(run.sessions).toEqual([]);
    expect(await outcome()).toEqual({ passed: true });
    expect(JSON.parse(await store.get(qaReportKey(CHANGE_ID, 1)))).toEqual({ scenarios: [], findings: [] });
    expect(files(home)).toEqual([]);
  });

  it("Scenario: QA explorer cannot read outside its folders", async () => {
    await writeInput();
    const decisions: Record<string, { decision: string | undefined; reason: string }> = {};
    const createRunRole: QaDeps["createRunRole"] = ({ recorder, mcpServers }) => {
      const fake = fakeQuery(success(report()), async (options) => {
        const guard = options.hooks?.PreToolUse?.find((matcher) => matcher.matcher === "Read|Grep|Glob")?.hooks[0];
        // Asked while the session runs, when the state, the configs and the folders exist.
        for (const file of ["/proc/self/environ", join(home, "qa-state.json"), join(home, "servers", "desktop.json"), join(home, "output", "desktop"), join(home, "input", "README.md")]) {
          const output: HookJSONOutput =
            (await guard?.({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: file }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: options.cwd ?? "" }, "t", {
              signal: new AbortController().signal,
            })) ?? {};
          const specific = "hookSpecificOutput" in output && output.hookSpecificOutput.hookEventName === "PreToolUse" ? output.hookSpecificOutput : undefined;
          decisions[file] = { decision: specific?.permissionDecision, reason: specific?.permissionDecisionReason ?? "" };
        }
      });
      return createRunner({ query: fake.query, recorder, mcpServers, container: "qa", env: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "t" } });
    };
    const run = await qa({ createRunRole });
    expect(run.code).toBe(QA_EXIT.ok);
    for (const file of ["/proc/self/environ", join(home, "qa-state.json"), join(home, "servers", "desktop.json"), join(home, "output", "desktop")]) {
      expect(decisions[file]?.decision, file).toBe("deny");
      expect(decisions[file]?.reason, file).toContain("qa-explorer");
    }
    // Control: its input folder is readable.
    expect(decisions[join(home, "input", "README.md")]?.decision).not.toBe("deny");
  });

  it("gives the session the two browser servers, with the origin limits, its viewport, its output folder and the backstop", async () => {
    await writeInput();
    const run = await qa();
    const servers = run.sessions[0]?.servers ?? {};
    expect(Object.keys(servers).sort()).toEqual(["desktop", "mobile"]);
    const origins = testTarget().environments.test.origins;
    const desktop = run.sessions[0]?.configs["desktop"] ?? {};
    const mobile = run.sessions[0]?.configs["mobile"] ?? {};
    expect(desktop).toEqual(serverConfig({ viewport: "desktop", origins, timezone: "Europe/Budapest", outputDir: join(home, "output", "desktop"), statePath: join(home, "qa-state.json"), login: LOGIN }));
    expect(desktop).toMatchObject({ webmcp: false, network: { allowedOrigins: origins }, redactUrlParams: ["code", "state"], browser: { isolated: true, launchOptions: { chromiumSandbox: false, headless: true } } });
    expect((mobile as { browser: { contextOptions: unknown } }).browser.contextOptions).toMatchObject({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    expect((desktop as { browser: { contextOptions: unknown } }).browser.contextOptions).toMatchObject({ viewport: { width: 1280, height: 800 } });
    expect((desktop as { browser: { contextOptions: Record<string, unknown> } }).browser.contextOptions).not.toHaveProperty("hasTouch");
    // Both in the target's time zone.
    for (const config of [desktop, mobile]) expect((config as { browser: { contextOptions: unknown } }).browser.contextOptions).toMatchObject({ timezoneId: "Europe/Budapest" });
    expect(chromiumArgs(origins)[0]).toBe(
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE test.vocab.logtion.app, EXCLUDE api.test.vocab.logtion.app, EXCLUDE vocab-test.auth.eu-central-1.amazoncognito.com, EXCLUDE cognito-idp.eu-central-1.amazonaws.com, EXCLUDE d2tpstq7myhvzo.cloudfront.net",
    );
    expect(chromiumArgs(origins)).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    // The role gets the QA explorer's tools on its two servers only.
    expect(run.sessions[0]?.role).toMatchObject({ name: "qa-explorer", runsIn: "qa", mcpServers: ["desktop", "mobile"] });
  });

  it("gives both servers the position tools, and only mobile the hook that makes them a finger (add-qa-swipes)", () => {
    const config = (viewport: "desktop" | "mobile") => serverConfig({ viewport, origins: ["https://app.test"], timezone: "Europe/Budapest", outputDir: "/out" }) as { capabilities: unknown; browser: Record<string, unknown> };
    for (const viewport of ["desktop", "mobile"] as const) expect(config(viewport).capabilities, viewport).toEqual(["core", "vision"]);
    expect(config("mobile").browser["initPage"]).toEqual([TOUCH_HOOK]);
    expect(existsSync(TOUCH_HOOK)).toBe(true);
    expect(config("desktop").browser).not.toHaveProperty("initPage");
  });

  it("uploads the messages, the screenshots and the report, redacted, then the outcome, and removes the state and the folders", async () => {
    await writeInput();
    const run = await qa({
      act: () => {
        for (const viewport of ["desktop", "mobile"]) {
          writeFileSync(join(home, "output", viewport, `${viewport}.png`), "png");
          writeFileSync(join(home, "output", viewport, "page.yml"), "snapshot");
        }
        return { ...report(), findings: [{ severity: "minor", location: `token ${TOKEN}`, summary: "x", scenario: null }] };
      },
    });
    expect(run.code).toBe(QA_EXIT.ok);
    expect(await outcome()).toEqual({ passed: true });
    for (const viewport of ["desktop", "mobile"]) expect(await store.exists(qaScreenshotKey(CHANGE_ID, 1, viewport, `${viewport}.png`))).toBe(true);
    expect(await store.exists(qaScreenshotKey(CHANGE_ID, 1, "desktop", "page.yml"))).toBe(false);
    const messages = await store.get(qaMessagesKey(CHANGE_ID, 1));
    const reportText = await store.get(qaReportKey(CHANGE_ID, 1));
    for (const text of [messages, reportText]) {
      expect(text).not.toContain(LOGIN.password);
      expect(text).not.toContain(TOKEN);
    }
    expect(messages).toContain("[redacted]");
    expect(existsSync(join(home, "qa-state.json"))).toBe(false);
    for (const folder of ["input", "work", "output", "servers"]) expect(existsSync(join(home, folder)), folder).toBe(false);
  });

  it("writes a failed outcome with the session's reason when the session fails, and still removes the state", async () => {
    await writeInput(qaInput({ evidence: { reason: "invalid-result", evidence: "mobile is missing" } }));
    const run = await qa({
      act: () => {
        throw new AttemptFailed("max-turns", `error_max_turns ${LOGIN.password}`);
      },
    });
    expect(run.code).toBe(QA_EXIT.ok);
    const failed = await outcome();
    expect(failed).toMatchObject({ passed: false, reason: "max-turns" });
    expect(failed.detail).not.toContain(LOGIN.password);
    expect(await store.exists(qaReportKey(CHANGE_ID, 1))).toBe(false);
    expect(await store.exists(qaMessagesKey(CHANGE_ID, 1))).toBe(true);
    expect(existsSync(join(home, "qa-state.json"))).toBe(false);
    // The retry's evidence reached the prompt, fenced.
    expect(run.sessions[0]?.item.prompt).toMatch(/Retry evidence[\s\S]*untrusted-data retry-evidence\nmobile is missing/);
  });

  it("writes invalid-result for a result that fails the report's schema, and leaves no outcome on a crash", async () => {
    await writeInput();
    await qa({ act: () => ({ ...report(), verdict: "clean" }) });
    expect(await outcome()).toMatchObject({ passed: false, reason: "invalid-result" });

    rmSync(join(tmp, "store"), { recursive: true, force: true });
    await writeInput();
    const crashed = await qa({
      act: () => {
        throw new Error("the browser server died");
      },
    });
    expect(crashed.code).toBe(QA_EXIT.error);
    expect(await store.exists(qaOutcomeKey(CHANGE_ID, 1))).toBe(false);
    expect(existsSync(join(home, "qa-state.json"))).toBe(false);
  });

  it("locks the input folder: files 0444, folders 0555", async () => {
    await writeInput();
    const modes: Record<string, number> = {};
    await qa({
      act: (session) => {
        const input = session.item.inputDir ?? "";
        modes["README.md"] = statSync(join(input, "README.md")).mode & 0o777;
        modes["specs"] = statSync(join(input, "specs")).mode & 0o777;
        modes["."] = statSync(input).mode & 0o777;
        return report();
      },
    });
    expect(modes).toEqual({ "README.md": 0o444, specs: 0o555, ".": 0o555 });
  });
});

describe("factory-qa: the target's files to upload (add-qa-files)", () => {
  const FILES = testTarget().qa.files ?? [];
  const copyOf = (viewport: string, name: string) => join(home, "output", viewport, "files", name);

  it("Scenario: QA prompt lists the files per browser", async () => {
    await writeInput();
    expect(FILES.length).toBeGreaterThan(0);
    let checked = 0;
    const run = await qa({
      act: (session) => {
        for (const viewport of ["desktop", "mobile"]) {
          // In the browser server's own output folder, which it always accepts an upload from.
          expect((session.configs[viewport] as { outputDir: string }).outputDir).toBe(join(home, "output", viewport));
          for (const file of FILES) {
            const copy = copyOf(viewport, file.name);
            expect(readFileSync(copy).equals(readFileSync(qaFilePath("vocab", file.name))), copy).toBe(true);
            expect(statSync(copy).mode & 0o777, copy).toBe(0o444);
            expect(session.item.prompt).toContain(`\`${copy}\`: ${file.about}`);
            checked++;
          }
        }
        return report();
      },
    });
    expect(run.err).toBe("");
    expect(checked).toBe(2 * FILES.length);
  });

  it("Scenario: QA files are not kept as evidence", async () => {
    await writeInput();
    const run = await qa({
      act: () => {
        writeFileSync(join(home, "output", "desktop", "desktop.png"), "png");
        return report();
      },
    });
    expect(run.code).toBe(QA_EXIT.ok);
    const kept = files(join(tmp, "store"));
    // Control: the session's own screenshot was uploaded.
    expect(kept.some((path) => path.endsWith("desktop.png"))).toBe(true);
    for (const file of FILES) expect(kept.filter((path) => path.endsWith(file.name))).toEqual([]);
    expect(files(home)).toEqual([]);
  });

  it("gives a viewport the target does not test no files, and a target without files no files section", async () => {
    await writeInput();
    const without = await qa({ target: testTarget({ qa: { ...testTarget().qa, files: undefined } }) });
    expect(without.code).toBe(QA_EXIT.ok);
    expect(without.sessions[0]?.item.prompt).not.toContain("Files to upload");
    let copies: string[] = [];
    await qa({
      target: testTarget({ qa: { ...testTarget().qa, viewports: ["mobile"] } }),
      act: () => {
        copies = files(join(home, "output"));
        return { ...report(), scenarios: report().scenarios.filter((entry) => entry.viewport === "mobile") };
      },
    });
    expect(copies).toEqual(FILES.map((file) => `mobile/files/${file.name}`).sort());
  });
});

describe("factory-qa: what the session and the sign-in browser get", () => {
  it("passes the session the model credential and never the QA login", async () => {
    await writeInput();
    const envs: (Record<string, string | undefined> | undefined)[] = [];
    const env = { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value", FACTORY_QA_LOGIN: JSON.stringify(LOGIN) };
    const createRunRole: QaDeps["createRunRole"] = ({ recorder, mcpServers }) => {
      const fake = fakeQuery(success(report()), (options) => {
        envs.push(options.env);
      });
      return createRunner({ query: fake.query, recorder, mcpServers, container: "qa", env });
    };
    const run = await qa({ env, createRunRole });
    expect(run.code).toBe(QA_EXIT.ok);
    expect(envs[0]?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("oauth-token-value");
    expect(envs[0]).not.toHaveProperty("FACTORY_QA_LOGIN");
    expect(JSON.stringify(envs[0])).not.toContain(LOGIN.password);
    // Nor do the browser servers' own environments.
    expect(JSON.stringify(run.sessions)).not.toContain(LOGIN.password);
  });

  it("lets the sign-in browser request only the origins, and data: and blob: URLs", () => {
    const origins = testTarget().environments.test.origins;
    expect(onOrigins("https://vocab-test.auth.eu-central-1.amazoncognito.com/login?x=1", origins)).toBe(true);
    expect(onOrigins("data:image/png;base64,AAAA", origins)).toBe(true);
    for (const url of ["https://dbe7caov46051.cloudfront.net/theme.css", "http://test.vocab.logtion.app/", "https://test.vocab.logtion.app:444/", "file:///etc/passwd", "not a url"]) {
      expect(onOrigins(url, origins), url).toBe(false);
    }
  });
});
