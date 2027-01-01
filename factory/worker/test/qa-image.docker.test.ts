/**
 * The QA image (add-qa-explorer tasks 4.2 and 4.3): the `qa` stage of the worker Dockerfile,
 * built from a temp copy of this checkout with a dummy `.env.local` added. Its browser servers
 * run as `factory-qa` configures them, against the fixture site (`qa-fixture/site.ts`) on an
 * internal Docker network: `app.test` and `login.test` are the origins, `other.test` and the
 * fixture's IP are outside them. Needs Docker; runs only through `pnpm test:docker`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { QaOutcome } from "@ceh/factory-artifacts";
import { qaOutcomeKey, qaOutputPrefix } from "@ceh/factory-orchestrator";
import { yamlModel } from "@ceh/factory-roles/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { advanceFixture, FixtureNetwork, writeFixtureInput } from "./qa-fixture/harness.ts";
import { LIVE_LIMITS, METADATA, REFUSAL_TEXT, REFUSED_PATH, type CaseResult, type DriveResult } from "./qa-fixture/probe.ts";
import { QA_BROWSER_VERSIONS } from "../src/qa.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SUFFIX = randomBytes(4).toString("hex");
const SECRET = `dummy-secret-${randomBytes(12).toString("hex")}`;
const IMAGE = `factory-qa:test-${SUFFIX}`;
const CHANGE_ID = "add-fixture-check";
const LOGIN = { username: "qa-user@example.test", password: `pw-${randomBytes(12).toString("hex")}` };

let context: string;
const fixture = new FixtureNetwork(IMAGE, SUFFIX);

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** A shell command in a fresh container with no network, as the factory user. */
function sh(script: string): string {
  return docker("run", "--rm", "--network", "none", "--entrypoint", "sh", IMAGE, "-c", script);
}

beforeAll(() => {
  context = realpathSync(mkdtempSync(join(tmpdir(), "factory-qa-image-")));
  cpSync(REPO_ROOT, context, { recursive: true, filter: (source) => basename(source) !== "node_modules" });
  writeFileSync(join(context, ".env.local"), `CLAUDE_CODE_OAUTH_TOKEN=${SECRET}\n`);
  docker("build", "--platform", "linux/amd64", "--file", join(context, "factory/worker/Dockerfile"), "--target", "qa", "--tag", IMAGE, context);
});

afterAll(() => {
  fixture.removeAsRoot(join(context, "qa"));
  fixture.stop();
  spawnSync("docker", ["image", "rm", "--force", IMAGE], { stdio: "ignore" });
  rmSync(context, { recursive: true, force: true });
});

describe("QA image", () => {
  it("Scenario: QA image has the pinned browser server", () => {
    const mcp = "/opt/playwright-mcp/node_modules";
    expect(sh(`node -p "require('${mcp}/@playwright/mcp/package.json').version"`)).toBe(QA_BROWSER_VERSIONS.mcp);
    expect(sh(`node -p "require('${mcp}/playwright/package.json').version"`)).toBe(QA_BROWSER_VERSIONS.playwright);
    expect(sh(`node -p "require('${mcp}/playwright-core/package.json').version"`)).toBe(QA_BROWSER_VERSIONS.playwright);
    // The headless shell alone, at the pinned revision, which launches as the factory user.
    expect(sh("ls /opt/ms-playwright").split("\n")).toEqual(expect.arrayContaining([`chromium_headless_shell-${QA_BROWSER_VERSIONS.chromiumRevision}`]));
    expect(sh("ls /opt/ms-playwright")).not.toMatch(/^chromium-\d+$/m);
    const launch = `import('${mcp}/playwright/index.mjs').then(async ({ chromium }) => { const b = await chromium.launch({ chromiumSandbox: false }); console.log(b.version()); await b.close(); })`;
    expect(sh(`node -e "${launch}"`)).toBe(QA_BROWSER_VERSIONS.chromium);
    // Owned by root: the factory user cannot change the server or the browser.
    expect(sh(`stat -c %U ${mcp}/@playwright/mcp/cli.js /opt/ms-playwright`)).toBe("root\nroot");
    expect(sh("id -un")).toBe("factory");

    // And it holds no secret: neither the file, nor its contents under another name.
    expect(sh("find / -xdev \\( -name .env.local -o -name .git \\) -print 2>/dev/null || true")).toBe("");
    expect(sh(`grep -rlsF -e '${SECRET}' / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev || true`)).toBe("");
    expect(docker("history", "--no-trunc", IMAGE)).not.toContain(SECRET);
    // No target code: only the targets' configs.
    expect(sh("ls /app")).not.toMatch(/^app$/m);
    expect(sh("ls /app/targets/vocab/qa-files")).toContain("kindle-rare-lookups.db");
    expect(sh("find /app/targets -name '*.ts'")).toBe("");
  });

  it("runs factory-qa, which refuses a factory credential with exit 2 before reading anything", () => {
    expect(JSON.parse(docker("image", "inspect", "--format", "{{json .Config.Entrypoint}}", IMAGE))).toEqual(["node", "/app/factory/worker/src/qa-main.ts"]);
    const run = spawnSync("docker", ["run", "--rm", "--network", "none", "--env", `FACTORY_GITHUB_TOKEN=${SECRET}`, IMAGE, "--change", CHANGE_ID], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("FACTORY_GITHUB_TOKEN");
    expect(`${run.stdout}${run.stderr}`).not.toContain(SECRET);
  });
});

describe("QA browsers as factory-qa configures them", () => {
  let result: DriveResult;
  let store: string;
  let output: string;

  beforeAll(() => {
    fixture.start(LOGIN);
    const paths = writeFixtureInput(join(context, "qa"), CHANGE_ID);
    store = paths.store;
    const run = fixture.probe("drive", { ...paths, changeId: CHANGE_ID, login: LOGIN });
    output = run.output;
    expect(run.status, output).toBe(0);
    // Before `drive.json`, which a failed sign-in does not leave: the outcome names the step.
    expect(readOutcome(), output).toEqual({ passed: true });
    result = JSON.parse(readFileSync(join(paths.out, "drive.json"), "utf8")) as DriveResult;
  });

  const readOutcome = () => QaOutcome.parse(JSON.parse(readFileSync(join(store, qaOutcomeKey(CHANGE_ID, 1)), "utf8")));
  const caseOf = (name: string): CaseResult => {
    const found = result.cases[name];
    if (found === undefined) throw new Error(`no case ${name}`);
    return found;
  };
  const reached = (name: string, path: string) => caseOf(name).log.some((entry) => entry.path.startsWith(path));

  it("fills the email address again, which the sign-in page loses while the password is typed (fix-qa-run-gaps)", () => {
    expect(output).toContain('the sign-in filled the field labelled "Email address" again (1 of 3): it was empty');
    expect(output).not.toContain(LOGIN.password);
    expect(output).not.toContain(LOGIN.username);
  });

  it("Scenario: Navigation outside the origins is blocked", () => {
    for (const name of ["navigation by the tool", "navigation by a link"]) {
      expect(caseOf(name).log.filter((entry) => entry.host.startsWith("other.test")), name).toEqual([]);
    }
    expect(reached("navigation by the tool", "/hit/nav-tool")).toBe(false);
    expect(reached("navigation by a link", "/hit/nav-link")).toBe(false);
    // Control: the page with the link loaded.
    expect(reached("navigation by a link", "/link")).toBe(true);
  });

  it("Scenario: Redirect outside the origins is blocked", () => {
    expect(reached("redirect to an IP", "/hit/redirect-ip")).toBe(false);
    expect(reached("redirect to another host", "/hit/redirect-host")).toBe(false);
    // Control: the redirect itself was answered by the allowed origin.
    expect(reached("redirect to an IP", "/redirect")).toBe(true);
    // The metadata endpoint: no page of it was shown.
    expect(caseOf("redirect to the metadata endpoint").answers.join("\n")).not.toMatch(new RegExp(`Page URL: ${METADATA.replaceAll(".", "\\.")}`));
  });

  it("Scenario: WebRTC outside the origins is blocked", () => {
    for (const name of ["WebRTC STUN to an IP", "WebRTC TURN/UDP to an IP", "WebRTC TURN/TCP to an IP"]) {
      expect(caseOf(name).log.filter((entry) => entry.host === "udp" || entry.host === "tcp"), name).toEqual([]);
      // Control: the page that opened the connection loaded.
      expect(reached(name, "/webrtc"), name).toBe(true);
    }
  });

  it("Scenario: File URL is blocked", () => {
    const answers = caseOf("file URL").answers.join("\n");
    for (const variable of ["PATH=", "HOME=", "FACTORY_QA_LOGIN", "FACTORY_STORE_DIR"]) expect(answers).not.toContain(variable);
    expect(answers).not.toContain(LOGIN.password);
  });

  it("Scenario: Mobile viewport has touch", () => {
    expect(caseOf("viewport on mobile").answers.join("\n")).toMatch(/viewport 390x844 touch [1-9]\d* mobile true/);
    expect(caseOf("viewport on desktop").answers.join("\n")).toContain("viewport 1280x800 touch 0 mobile false");
  });

  it("Scenario: Page reads the target's time zone", () => {
    for (const viewport of ["desktop", "mobile"]) {
      expect(caseOf(`local time on ${viewport}`).answers.join("\n"), viewport).toMatch(/local time 3 March 2021(,| at) 00:30:05/);
    }
  });

  it("gives the live test's session what it needs: both scenarios in full, the role's model, and one turn cap", () => {
    for (const viewport of ["desktop", "mobile"]) expect(caseOf(`refusal on ${viewport}`).answers.join("\n"), viewport).toContain(REFUSAL_TEXT);
    const { model, maxTurns, prompt } = result.session;
    expect(model).toBe(yamlModel("qa-explorer.yaml"));
    expect(maxTurns).toBe(LIVE_LIMITS.maxTurns);
    expect(prompt).toContain(`This session has ${String(maxTurns)} turns`);
    expect(prompt).toContain(REFUSED_PATH);

    // A report that passes both scenarios on both viewports settles the run.
    const { next, progress } = advanceFixture(store, CHANGE_ID);
    expect(next).toEqual({ kind: "verdict", verdict: "clean" });
    expect(progress.checks.map((check) => check.settled)).toEqual([true, true, true, true]);
  });

  it("Scenario: Browser uploads a QA file", () => {
    const sent = createHash("sha256").update(readFileSync(join(REPO_ROOT, "targets/vocab/qa-files/kindle.db"))).digest("hex");
    for (const viewport of ["desktop", "mobile"]) {
      expect(caseOf(`upload on ${viewport}`).answers.join("\n"), viewport).toContain(`Received sha256 ${sent}`);
    }
  });

  it("Scenario: Browser refuses a file outside its folders", () => {
    for (const viewport of ["desktop", "mobile"]) {
      const refused = caseOf(`upload of the saved state on ${viewport}`);
      expect(refused.answers.join("\n"), viewport).toContain("outside allowed roots");
      // Control: the page with the file field loaded.
      expect(refused.log.filter((entry) => entry.path === "/upload").map((entry) => entry.method), viewport).toEqual(["GET"]);
    }
  });

  /** The events the drag page lists in a snapshot, in order. */
  const eventsIn = (answer: string | undefined): string[] =>
    (/events: ([^"\n]*)/.exec(answer ?? "")?.[1] ?? "")
      .split(";")
      .map((event) => event.trim())
      .filter((event) => event !== "");
  /** The pointer events from the first press on: a page may get a move of the resting mouse when it loads. */
  const pointers = (events: readonly string[]) => events.slice(events.findIndex((event) => event.startsWith("pointerdown"))).filter((event) => event.startsWith("pointer"));

  it("Scenario: Desktop drag goes an exact distance", () => {
    const { answers } = caseOf("drag on desktop");
    const events = eventsIn(answers.at(-1));
    expect(events.filter((event) => /^pointer(down|up|cancel)/.test(event)), answers.join("\n")).toEqual(["pointerdown mouse 100,250", "pointerup mouse 179,250"]);
    expect(events.filter((event) => event.includes("touch"))).toEqual([]);
    expect(answers.at(-1)).toContain("released at 79px");
  });

  it("Scenario: Drag is held while the page is read", () => {
    for (const viewport of ["desktop", "mobile"]) {
      const { answers } = caseOf(`held drag on ${viewport}`);
      const [, , , , held, screenshot, , , released] = answers;
      // The card is at 60,200; its box says where it is held, as the prompt tells the explorer to read it.
      expect(held, viewport).toMatch(/card held at 120px.*\[box=180,200,200,100\]/);
      expect(held, viewport).toContain("not released");
      expect(screenshot, viewport).toMatch(/page-[^\s)]+\.png/);
      expect(released, viewport).toContain("released at 10px");
      expect(pointers(eventsIn(released)).at(-1), viewport).toBe(`pointerup ${viewport === "mobile" ? "touch" : "mouse"} 110,250`);
    }
  });

  it("Scenario: Mobile drag is a touch", () => {
    const { answers } = caseOf("drag on mobile");
    const events = eventsIn(answers.at(-1));
    expect(pointers(events), answers.join("\n")).toEqual(["pointerdown touch 100,250", "pointermove touch 180,250", "pointerup touch 180,250"]);
    expect(events.filter((event) => event.startsWith("touch"))).toEqual(["touchstart 100,250", "touchmove 180,250", "touchend 180,250"]);
    expect(answers.at(-1)).toContain("released at 80px");
  });

  it("Scenario: Finger scrolls the page's content", () => {
    const { answers } = caseOf("drag in the list on mobile");
    const last = answers.at(-1);
    const scrolled = Number(/list scrolled to (\d+)px/.exec(last ?? "")?.[1]);
    // At least about as far as the finger went: a drag in one call is as quick as a flick, so the list scrolls on.
    expect(scrolled, answers.join("\n")).toBeGreaterThan(100);
    expect(pointers(eventsIn(last)).at(-1)).toMatch(/^pointercancel touch/);
  });

  it("Scenario: Second press cancels the touch", () => {
    const { answers } = caseOf("second press on mobile");
    const events = eventsIn(answers[5]);
    expect(events.filter((event) => /^touch(start|end|cancel)/.test(event)), answers.join("\n")).toEqual(["touchstart 100,250", "touchcancel 200,250", "touchstart 200,250"]);
    expect(pointers(events).filter((event) => !event.startsWith("pointermove")).map((event) => event.split(" ")[0])).toEqual(["pointerdown", "pointercancel", "pointerdown"]);
  });

  it("Scenario: Touch left down does not spoil the next page", () => {
    const { answers } = caseOf("touch left down on mobile");
    expect(pointers(eventsIn(answers.at(-1))), answers.join("\n")).toEqual(["pointerdown touch 100,250", "pointermove touch 180,250", "pointerup touch 180,250"]);
  });

  it("Scenario: Protected page opens signed in", () => {
    for (const viewport of ["desktop", "mobile"]) {
      const signedIn = caseOf(`signed in on ${viewport}`);
      // The username is shown, redacted by the backstop in the tool's answer.
      expect(signedIn.answers.join("\n"), viewport).toMatch(/Signed in as (<secret>|qa-user@example\.test)/);
      expect(signedIn.log.some((entry) => entry.path === "/me"), viewport).toBe(true);
    }
    // The task's own browser signed in once, by the declared steps; the session entered nothing.
    expect(result.signIn.filter((entry) => entry.method === "POST" && entry.path === "/login")).toHaveLength(1);
    for (const [name, run] of Object.entries(result.cases)) {
      expect(run.log.some((entry) => entry.host.startsWith("login.test")), name).toBe(false);
      const answers = run.answers.join("\n");
      expect(answers, name).not.toContain(LOGIN.password);
      expect(answers, name).not.toContain(result.token);
      expect(answers, name).not.toContain(result.code);
    }

    // factory-qa wrote a passed outcome; nothing it uploaded holds the password, the code or the token.
    expect(readOutcome()).toEqual({ passed: true });
    const files = readdirSync(join(store, qaOutputPrefix(CHANGE_ID, 1)), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(join(file.parentPath, file.name), "utf8");
      for (const secret of [LOGIN.password, result.token, result.code]) expect(text, file.name).not.toContain(secret);
    }
  });
});
