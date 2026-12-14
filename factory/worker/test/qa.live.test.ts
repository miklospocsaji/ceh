/**
 * add-qa-explorer task 4.4: one real QA explorer session (the role's model, a small budget) in
 * the QA image, against the fixture site on an internal Docker network, with egress to the model's
 * API as in the cloud. `factory-qa` signs in by
 * the declared steps, then the QA explorer checks that the signed-in page names the user, on
 * both viewports. Then nothing it recorded or uploaded may hold the password, the sign-in's code
 * or the token, and the session may have entered no credential.
 *
 * The image is `FACTORY_QA_IMAGE`, the worker Dockerfile's `qa` stage:
 *   docker build --platform linux/amd64 -f factory/worker/Dockerfile --target qa -t ceh-qa:local .
 * The model credential is the subscription token from `.env.local`, passed to the container by
 * name. Needs Docker; runs only through `pnpm test:live`.
 */
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaOutcome, QaReport } from "@ceh/factory-artifacts";
import { qaMessagesKey, qaOutcomeKey, qaOutputPrefix, qaReportKey } from "@ceh/factory-orchestrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FixtureNetwork, writeFixtureInput } from "./qa-fixture/harness.ts";
import { FIXTURE_SCENARIO } from "./qa-fixture/probe.ts";

const IMAGE = process.env["FACTORY_QA_IMAGE"];
const CHANGE_ID = "add-signed-in-name";
const LOGIN = { username: "qa-user@example.test", password: `pw-${randomBytes(12).toString("hex")}` };

let root: string;
let fixture: FixtureNetwork;

beforeAll(() => {
  if (IMAGE === undefined) throw new Error("FACTORY_QA_IMAGE must name the QA image (the worker Dockerfile's qa stage)");
  if (process.env["CLAUDE_CODE_OAUTH_TOKEN"] === undefined) throw new Error("CLAUDE_CODE_OAUTH_TOKEN must be set (.env.local)");
  root = realpathSync(mkdtempSync(join(tmpdir(), "factory-qa-live-")));
  fixture = new FixtureNetwork(IMAGE, randomBytes(4).toString("hex"));
  fixture.start(LOGIN);
});

afterAll(() => {
  fixture.removeAsRoot(root);
  fixture.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("QA explorer, live, on the fixture site", () => {
  it("Scenario: Password is not in the transcript", { timeout: 900_000 }, () => {
    const { store, out } = writeFixtureInput(root, CHANGE_ID);
    const run = fixture.probe("live", { store, out, changeId: CHANGE_ID, login: LOGIN, passEnv: ["CLAUDE_CODE_OAUTH_TOKEN"], egress: true });
    expect(run.status, run.output).toBe(0);
    const { log, code, token } = fixture.log();
    const read = (key: string) => readFileSync(join(store, key), "utf8");

    const outcome = QaOutcome.parse(JSON.parse(read(qaOutcomeKey(CHANGE_ID, 1))));
    expect(outcome, JSON.stringify(outcome)).toEqual({ passed: true });
    const report = QaReport.parse(JSON.parse(read(qaReportKey(CHANGE_ID, 1))));
    console.info(`QA report: ${report.verdict}; ${report.scenarios.map((s) => `${s.viewport} ${s.status} (skipReason ${String(s.skipReason)})`).join(", ")}`);
    // The one scenario, on both viewports, signed in.
    expect(report.scenarios.map((scenario) => `${scenario.scenario} ${scenario.viewport}`).sort()).toEqual([`${FIXTURE_SCENARIO} desktop`, `${FIXTURE_SCENARIO} mobile`]);

    // The task's own browser signed in once; the session entered nothing, so it never reached the sign-in page.
    expect(log.filter((entry) => entry.method === "POST" && entry.path === "/login")).toHaveLength(1);
    expect(log.filter((entry) => entry.host.startsWith("login.test") && entry.method !== "GET")).toHaveLength(1);
    expect(log.some((entry) => entry.path === "/me")).toBe(true);

    // No tool input of the session holds the password, and no recorded message holds it, the code or the token.
    const messages = read(qaMessagesKey(CHANGE_ID, 1));
    const result = messages.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { type: string; num_turns?: number; total_cost_usd?: number }).findLast((message) => message.type === "result");
    console.info(`QA session: ${String(result?.num_turns)} turns, estimated $${String(result?.total_cost_usd)}`);
    expect(messages).toContain("mcp__desktop__browser_");
    expect(messages).toContain("mcp__mobile__browser_");
    for (const secret of [LOGIN.password, code, token]) expect(messages).not.toContain(secret);
    const inputs = messages
      .split("\n")
      .filter((line) => line !== "")
      .flatMap((line) => {
        const message = JSON.parse(line) as { type: string; message?: { content?: unknown } };
        const content = message.type === "assistant" && Array.isArray(message.message?.content) ? (message.message.content as { type: string; input?: unknown }[]) : [];
        return content.filter((part) => part.type === "tool_use").map((part) => JSON.stringify(part.input));
      });
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) expect(input).not.toContain(LOGIN.password);

    // Nor does any file the QA task uploaded.
    const output = join(store, qaOutputPrefix(CHANGE_ID, 1));
    for (const file of readdirSync(output, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())) {
      const bytes = readFileSync(join(file.parentPath, file.name));
      for (const secret of [LOGIN.password, code, token]) expect(bytes.includes(secret), file.name).toBe(false);
    }
  });
});
