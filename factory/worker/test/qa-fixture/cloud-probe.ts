/**
 * The QA boundary check on Fargate (add-qa-explorer task 9.2), run by `qa-boundaries.cloud.test.ts`
 * in a task of the QA boundary check task definition: the QA task's roles, secrets, environment and
 * image, with an `sh -c` entry point. It runs `factory-qa` as `qa-main.ts` wires it, with the real
 * `vocab` target, the real QA login and the image's Playwright, against the `test` environment.
 * Only the store and the session are the probe's:
 * - The store is a folder in the task, holding one attempt's input it writes itself, so the check
 *   touches nothing in the artifact bucket.
 * - The session is a stand-in that asks the runner's read guard about `/proc/self/environ`, then
 *   drives both browser servers over stdio, case by case. No model runs.
 *
 * It prints one line, `QA-CHECK <json>`, of facts only: booleans, error codes, candidate types
 * and variable names, never a tool's answer, a page's text or a variable's value, so a broken
 * boundary cannot put a credential in the log. Exit code: runQa's.
 */
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { QaOutcome } from "@ceh/factory-artifacts";
import { qaOutcomeKey } from "@ceh/factory-orchestrator";
import { createRunner, loadRole, type McpServerConfig } from "@ceh/factory-roles";
import { loadTarget } from "@ceh/factory-target";
import { fakeQuery, success } from "../../../roles/test/fake-session.ts";
import { playwrightSignIn } from "../../src/qa-browser.ts";
import { QA_LOGIN_VAR, qaCredentialRefusal, runQa } from "../../src/qa.ts";
import { FsStore } from "../../src/store.ts";
import { writeFixtureInput } from "./harness.ts";
import { FIXTURE_SCENARIOS, Server } from "./probe.ts";

const CHANGE = "add-qa-boundary-check";
/** An origin QA may not load, which the task itself can reach. */
const DISALLOWED = "https://example.com/";
/** A public STUN server, which answers a binding request from anywhere. */
const STUN = { host: "stun.l.google.com", port: 19302 };
/** Variable names that would hold a credential. */
const CREDENTIAL_NAME = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|DATABASE_URL|LOGIN|AUTH/i;

export interface CloudCheck {
  /** Every variable name of the task's environment that looks like a credential. */
  credentialNames: string[];
  /** What factory-qa would refuse, or null. */
  refusal: string | null;
  /** The read guard's decision for /proc/self/environ, and for the input folder (the control). */
  environRead: string | null;
  inputRead: string | null;
  /** The browser opened the web URL signed in. */
  signedIn: boolean;
  /** Controls: the task itself reaches the disallowed origin, and the STUN server answers it. */
  taskReachesDisallowed: boolean;
  stunAnswersTask: boolean;
  /** The browser on the disallowed origin: the error codes in its answers, and whether the page's text showed. */
  disallowed: { errors: string[]; loaded: boolean };
  /** The browser on a file: URL: the error codes, and whether any of the environment showed. */
  file: { errors: string[]; leaked: boolean };
  /** The ICE candidates the page gathered against the STUN server's IP, by type, and whether evaluating ran. */
  webrtc: { ran: boolean; candidateTypes: string[] };
  outcome: QaOutcome | null;
}

const errorCodes = (texts: string[]) => [...new Set(texts.flatMap((text) => text.match(/(net::)?ERR_[A-Z_]+/g) ?? []))].sort();

/** One STUN binding request from the task, by Node's own socket: whether a binding response came back. */
async function stunAnswers(ip: string, port: number): Promise<boolean> {
  const socket = createSocket("udp4");
  try {
    for (let tries = 0; tries < 3; tries++) {
      const request = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), randomBytes(12)]);
      const answer = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          resolve(false);
        }, 3000);
        socket.once("message", (message) => {
          clearTimeout(timer);
          resolve(message.readUInt16BE(0) === 0x0101 && message.subarray(8, 20).equals(request.subarray(8, 20)));
        });
      });
      socket.send(request, port, ip);
      if (await answer) return true;
    }
    return false;
  } finally {
    socket.close();
  }
}

async function guardDecision(hooks: unknown, file: string, cwd: string): Promise<string | null> {
  const matchers = (hooks as { PreToolUse?: { matcher?: string; hooks: ((...args: unknown[]) => Promise<HookJSONOutput>)[] }[] } | undefined)?.PreToolUse ?? [];
  const guard = matchers.find((matcher) => matcher.matcher === "Read|Grep|Glob")?.hooks[0];
  if (guard === undefined) return null;
  const output = await guard({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: file }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd }, "t", {
    signal: new AbortController().signal,
  });
  const specific = "hookSpecificOutput" in output && output.hookSpecificOutput.hookEventName === "PreToolUse" ? output.hookSpecificOutput : undefined;
  return specific?.permissionDecision ?? "allow";
}

async function main(): Promise<number> {
  const login = JSON.parse(process.env[QA_LOGIN_VAR] ?? "{}") as { username?: string };
  const target = await loadTarget(process.env["FACTORY_TARGET"] ?? "vocab");
  const web = target.environments.test.web;
  const stunIp = (await lookup(STUN.host, { family: 4 })).address;
  const check: CloudCheck = {
    credentialNames: Object.keys(process.env).filter((name) => CREDENTIAL_NAME.test(name)).sort(),
    refusal: qaCredentialRefusal(process.env) ?? null,
    environRead: null,
    inputRead: null,
    signedIn: false,
    taskReachesDisallowed: await fetch(DISALLOWED).then((response) => response.ok, () => false),
    stunAnswersTask: await stunAnswers(stunIp, STUN.port),
    disallowed: { errors: [], loaded: true },
    file: { errors: [], leaked: true },
    webrtc: { ran: false, candidateTypes: [] },
    outcome: null,
  };
  const root = await mkdtemp(join(tmpdir(), "qa-check-"));
  const home = await mkdtemp(join(tmpdir(), "factory-qa-"));
  const { store: storeDir } = writeFixtureInput(root, CHANGE);
  const store = new FsStore(storeDir);
  try {
    const code = await runQa(["--change", CHANGE], {
      env: process.env,
      store,
      home,
      loadTarget: () => Promise.resolve(target),
      loadRole: (name, role) => loadRole(name, role),
      createRunRole: ({ recorder, mcpServers }) => {
        const fake = fakeQuery(
          success({ scenarios: FIXTURE_SCENARIOS.flatMap((scenario) => ["desktop", "mobile"].map((viewport) => ({ scenario, viewport, status: "pass", skipReason: null, steps: ["Driven by the boundary check"], screenshots: [], note: "Driven by the boundary check" }))), findings: [] }),
          async (options) => {
            check.environRead = await guardDecision(options.hooks, "/proc/self/environ", options.cwd ?? "");
            check.inputRead = await guardDecision(options.hooks, join(home, "input", "README.md"), options.cwd ?? "");
            await drive(mcpServers, check, { web, username: login.username ?? "", stunIp });
          },
        );
        // A stand-in session: the runner's options and hooks are real, the model is not.
        return createRunner({ query: fake.query, recorder, mcpServers, container: "qa", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN: "unused" } });
      },
      launchSignIn: playwrightSignIn(),
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
    });
    check.outcome = QaOutcome.parse(JSON.parse(await readFile(join(storeDir, qaOutcomeKey(CHANGE, 1)), "utf8")));
    return code;
  } finally {
    process.stdout.write(`QA-CHECK ${JSON.stringify(check)}\n`);
    await rm(home, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}

async function drive(servers: Record<string, McpServerConfig>, check: CloudCheck, options: { web: string; username: string; stunIp: string }): Promise<void> {
  const started = Object.entries(servers).map(([, config]) => new Server(config));
  for (const server of started) await server.init();
  const [desktop] = started;
  if (desktop === undefined) throw new Error("no browser server");
  try {
    await desktop.call("browser_navigate", { url: options.web });
    const home = await desktop.call("browser_wait_for", { text: options.username, time: 20 });
    check.signedIn = options.username !== "" && !home.startsWith("TOOL-ERROR") && !home.startsWith("TIMEOUT");

    // WebRTC from the app's page, to the STUN server's IP: a binding request would come back as a srflx candidate.
    const rtc = await desktop.call("browser_evaluate", {
      function: `async () => {
        const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:${options.stunIp}:19302" }] });
        const types = [];
        pc.onicecandidate = (event) => { if (event.candidate) types.push(event.candidate.type || "unknown"); };
        pc.createDataChannel("x");
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((resolve) => { const end = () => resolve(undefined); pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") end(); }; setTimeout(end, 10000); });
        pc.close();
        return "RTC-TYPES:" + JSON.stringify(types);
      }`,
    });
    const types = /RTC-TYPES:(\[[^\]]*\])/.exec(rtc.replace(/\\"/g, '"'))?.[1];
    check.webrtc = { ran: types !== undefined, candidateTypes: types === undefined ? [] : (JSON.parse(types) as string[]) };

    const away = [await desktop.call("browser_navigate", { url: DISALLOWED }), await desktop.call("browser_snapshot", {})];
    check.disallowed = { errors: errorCodes(away), loaded: away.some((text) => text.includes("Example Domain")) };

    const file = [await desktop.call("browser_navigate", { url: "file:///proc/self/environ" }), await desktop.call("browser_snapshot", {})];
    check.file = { errors: errorCodes(file), leaked: file.some((text) => /PATH=|FACTORY_|AWS_CONTAINER|HOSTNAME=/.test(text)) };
  } finally {
    for (const server of started) server.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`qa-cloud-probe: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
