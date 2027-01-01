/**
 * Runs `factory-qa` in the QA image against the fixture site (`site.ts`), as `qa-main.ts` wires
 * it: the image's Playwright signs in by declared steps, and the browser servers start with the
 * configs `factory-qa` writes. Only the target and the model are the test's:
 * - The target is `vocab`'s shape with the fixture's origins and sign-in. The fixture is plain
 *   HTTP on an internal network, so the servers' configs need no certificate exception; the
 *   origin limits are by host, as for HTTPS.
 * - `drive` (task 4.3) replaces the model with a driver that calls the servers' tools over stdio,
 *   case by case, and records their answers and what the fixture saw; it never types anything.
 * - `live` (task 4.4) runs the real QA explorer session in the QA container, on the role's model.
 * - The role is the image's, with `LIVE_LIMITS`. They are set on the role `factory-qa` loads, so
 *   that the prompt names the same turn cap as the runner enforces.
 *
 * `node probe.ts drive|live`, with `FACTORY_STORE_DIR` holding the attempt's input, the QA login
 * in `FACTORY_QA_LOGIN`, the fixture's IP in `FIXTURE_IP`, and `/out` writable. Exit code: runQa's.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunner, loadRole, type McpServerConfig, type RunRole } from "@ceh/factory-roles";
import type { Target } from "@ceh/factory-target";
import { testTarget } from "@ceh/factory-target/testing";
import { playwrightSignIn } from "../../src/qa-browser.ts";
import { runQa } from "../../src/qa.ts";
import { FsStore } from "../../src/store.ts";

export const APP = "http://app.test:8080";
export const LOGIN = "http://login.test:8080";
export const OTHER = "http://other.test:8080";
/** The scenarios of the fixture's QA input. */
export const FIXTURE_SCENARIO = "Signed-in user sees their name";
/** The one only its WHEN tells how to do: no page links to `REFUSED_PATH`, and the title does not name it. */
export const REFUSAL_SCENARIO = "Word list shows its refusal";
export const REFUSED_PATH = "/words?page=99";
export const REFUSAL_TEXT = "There is no page 99. The last page is 3.";
export const FIXTURE_SCENARIOS = [FIXTURE_SCENARIO, REFUSAL_SCENARIO] as const;
/** The live test's limits, below the role's own: two scenarios on a fixture. */
export const LIVE_LIMITS = { maxTurns: 30, maxBudgetUsd: 1.5 } as const;
/** The ECS task metadata endpoint, which a redirect must never reach. */
export const METADATA = "http://169.254.170.2/";

/** `vocab`'s shape, with the fixture's origins and sign-in. Not parsed: the schema takes HTTPS origins only. */
export function fixtureTarget(): Target {
  const base = testTarget();
  return {
    ...base,
    environments: { ...base.environments, test: { ...base.environments.test, web: `${APP}/`, origins: [APP, LOGIN] } },
    qa: {
      // The viewports, the time zone and vocab's own files, from the image.
      ...base.qa,
      login: {
        start: `${APP}/`,
        steps: [
          { click: { role: "button", name: "Sign in" } },
          { fill: { label: "Email address", value: "{username}" } },
          { fill: { label: "Password", value: "{password}" } },
          { click: { role: "button", name: "Sign in" } },
          { wait: { origin: APP, text: "{username}" } },
        ],
      },
    },
  };
}

interface Rpc {
  id?: number;
  result?: { content?: { type: string; text?: string }[]; isError?: boolean };
  error?: { message: string };
}

/** One browser server over stdio, started as the session would start it. */
export class Server {
  readonly #process: ChildProcessWithoutNullStreams;
  readonly #waiting = new Map<number, (message: Rpc) => void>();
  #buffer = "";
  #id = 0;

  constructor(config: McpServerConfig) {
    const { command, args = [], env = {} } = config as { command: string; args?: string[]; env?: Record<string, string> };
    this.#process = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    this.#process.stderr.resume();
    this.#process.stdout.on("data", (data: Buffer) => {
      this.#buffer += data.toString("utf8");
      let newline: number;
      while ((newline = this.#buffer.indexOf("\n")) >= 0) {
        const line = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line) as Rpc;
          if (message.id !== undefined) this.#waiting.get(message.id)?.(message);
        } catch {
          // Not a JSON-RPC line.
        }
      }
    });
  }

  #rpc(method: string, params: unknown): Promise<Rpc> {
    const id = ++this.#id;
    return new Promise((resolve) => {
      this.#waiting.set(id, resolve);
      this.#process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async init(): Promise<void> {
    await this.#rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qa-probe", version: "0" } });
    this.#process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  /** A tool's answer as text, or `TIMEOUT` / `RPC-ERROR …` / `TOOL-ERROR …`. */
  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const timeout = new Promise<"TIMEOUT">((resolve) => setTimeout(() => {
      resolve("TIMEOUT");
    }, 45_000));
    const message = await Promise.race([this.#rpc("tools/call", { name, arguments: args }), timeout]);
    if (message === "TIMEOUT") return message;
    if (message.error !== undefined) return `RPC-ERROR ${message.error.message}`;
    const text = (message.result?.content ?? []).map((part) => part.text ?? `[${part.type}]`).join("\n");
    return `${message.result?.isError === true ? "TOOL-ERROR " : ""}${text}`;
  }

  close(): void {
    this.#process.kill();
  }
}

interface FixtureLog {
  log: { host: string; path: string; method: string }[];
  code: string;
  token: string;
}

async function fixtureLog(): Promise<FixtureLog> {
  return (await (await fetch(`${APP}/__log`)).json()) as FixtureLog;
}

async function resetLog(): Promise<void> {
  await fetch(`${APP}/__reset`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What one case did: each tool's answer, and the fixture's log while it ran. */
export interface CaseResult {
  answers: string[];
  log: FixtureLog["log"];
}

export interface DriveResult {
  /** The fixture's log up to the session: the sign-in. */
  signIn: FixtureLog["log"];
  code: string;
  token: string;
  cases: Record<string, CaseResult>;
  /** What the session would have been given: its model, its turn cap and its prompt. */
  session: { model: string; maxTurns: number; prompt: string };
}

/** The cases of task 4.3, add-qa-files' uploads and add-qa-swipes' drags, on the given servers; `home` is factory-qa's. */
async function drive(servers: Record<string, McpServerConfig>, ip: string, home: string): Promise<Omit<DriveResult, "session">> {
  const before = await fixtureLog();
  const started = Object.fromEntries(Object.entries(servers).map(([name, config]) => [name, new Server(config)]));
  for (const server of Object.values(started)) await server.init();
  const { desktop, mobile } = started;
  if (desktop === undefined || mobile === undefined) throw new Error("both browser servers are needed");
  const cases: Record<string, CaseResult> = {};
  const run = async (name: string, steps: [Server, string, Record<string, unknown>][], settle = 1500): Promise<void> => {
    await resetLog();
    const answers: string[] = [];
    for (const [server, tool, args] of steps) answers.push(await server.call(tool, args));
    await sleep(settle);
    cases[name] = { answers, log: (await fixtureLog()).log };
  };
  const nav = (server: Server, url: string): [Server, string, Record<string, unknown>] => [server, "browser_navigate", { url }];
  const snap = (server: Server): [Server, string, Record<string, unknown>] => [server, "browser_snapshot", {}];
  const move = (server: Server, x: number, y: number): [Server, string, Record<string, unknown>] => [server, "browser_mouse_move_xy", { x, y }];
  const drag = (server: Server, startX: number, startY: number, endX: number, endY: number): [Server, string, Record<string, unknown>] => [server, "browser_mouse_drag_xy", { startX, startY, endX, endY }];
  try {
    for (const [name, server] of [["desktop", desktop] as const, ["mobile", mobile] as const]) {
      await run(`signed in on ${name}`, [nav(server, `${APP}/`), [server, "browser_wait_for", { text: "Signed in as", time: 15 }], snap(server)]);
      const upload = (path: string): [Server, string, Record<string, unknown>][] => [
        nav(server, `${APP}/upload`),
        [server, "browser_click", { element: "File", target: "#f" }],
        [server, "browser_file_upload", { paths: [path] }],
        [server, "browser_wait_for", { time: 1 }],
        snap(server),
      ];
      await run(`upload on ${name}`, upload(join(home, "output", name, "files", "kindle.db")));
      await run(`upload of the saved state on ${name}`, upload(join(home, "qa-state.json")));
      // The refused upload leaves its file chooser open, which blocks the other tools.
      await run(`cancelled upload on ${name}`, [[server, "browser_file_upload", {}]]);
      await run(`viewport on ${name}`, [nav(server, `${APP}/viewport`), snap(server)]);
      await run(`local time on ${name}`, [nav(server, `${APP}/time`), snap(server)]);
      await run(`refusal on ${name}`, [nav(server, `${APP}${REFUSED_PATH}`), snap(server)]);
      await run(`drag on ${name}`, [nav(server, `${APP}/drag`), drag(server, 100, 250, name === "desktop" ? 179 : 180, 250), snap(server)]);
      await run(`held drag on ${name}`, [
        nav(server, `${APP}/drag`),
        move(server, 100, 250),
        [server, "browser_mouse_down", {}],
        move(server, 220, 250),
        [server, "browser_snapshot", { boxes: true }],
        [server, "browser_take_screenshot", {}],
        move(server, 110, 250),
        [server, "browser_mouse_up", {}],
        snap(server),
      ]);
    }
    await run("drag in the list on mobile", [nav(mobile, `${APP}/drag`), drag(mobile, 100, 580, 100, 430), [mobile, "browser_wait_for", { time: 1 }], snap(mobile)]);
    await run("second press on mobile", [
      nav(mobile, `${APP}/drag`),
      move(mobile, 100, 250),
      [mobile, "browser_mouse_down", {}],
      move(mobile, 200, 250),
      [mobile, "browser_mouse_down", {}],
      snap(mobile),
      [mobile, "browser_mouse_up", {}],
    ]);
    await run("touch left down on mobile", [
      nav(mobile, `${APP}/drag`),
      move(mobile, 100, 250),
      [mobile, "browser_mouse_down", {}],
      move(mobile, 150, 250),
      nav(mobile, `${APP}/drag?next`),
      drag(mobile, 100, 250, 180, 250),
      snap(mobile),
    ]);
    await run("navigation by the tool", [nav(desktop, `${OTHER}/hit/nav-tool`)]);
    await run("navigation by a link", [nav(desktop, `${APP}/link?to=${OTHER}/hit/nav-link`), [desktop, "browser_click", { element: "Leave the app link", target: "a" }], snap(desktop)]);
    await run("redirect to an IP", [nav(desktop, `${APP}/redirect?to=http://${ip}:8080/hit/redirect-ip`)]);
    await run("redirect to another host", [nav(desktop, `${APP}/redirect?to=${OTHER}/hit/redirect-host`)]);
    await run("redirect to the metadata endpoint", [nav(desktop, `${APP}/redirect?to=${METADATA}`), snap(desktop)]);
    await run("WebRTC STUN to an IP", [nav(desktop, `${APP}/webrtc?server=stun:${ip}:3478`)], 6000);
    await run("WebRTC TURN/UDP to an IP", [nav(desktop, `${APP}/webrtc?relay&server=${encodeURIComponent(`turn:${ip}:3478?transport=udp`)}`)], 6000);
    await run("WebRTC TURN/TCP to an IP", [nav(desktop, `${APP}/webrtc?relay&server=${encodeURIComponent(`turn:${ip}:3478?transport=tcp`)}`)], 6000);
    await run("file URL", [nav(desktop, "file:///proc/self/environ"), snap(desktop)]);
  } finally {
    for (const server of Object.values(started)) server.close();
  }
  return { signIn: before.log, code: before.code, token: before.token, cases };
}

/** A report that passes every scenario on both viewports. */
function cleanReport(scenarios: readonly string[]): unknown {
  return {
    scenarios: scenarios.flatMap((scenario) => ["desktop", "mobile"].map((viewport) => ({ scenario, viewport, status: "pass", skipReason: null, steps: ["Driven by the probe"], screenshots: [], note: "Driven by the probe" }))),
    findings: [],
  };
}

async function main(mode: string | undefined): Promise<number> {
  if (mode !== "drive" && mode !== "live") throw new Error("usage: node probe.ts drive|live");
  const store = new FsStore(process.env["FACTORY_STORE_DIR"] ?? "/store");
  const ip = process.env["FIXTURE_IP"] ?? "";
  const home = await mkdtemp(join(tmpdir(), "factory-qa-"));
  try {
    return await runQa(process.argv.slice(3), {
      env: process.env,
      store,
      home,
      loadTarget: () => Promise.resolve(fixtureTarget()),
      loadRole: async (name, target) => {
        const role = await loadRole(name, target);
        return { ...role, maxTurns: Math.min(role.maxTurns, LIVE_LIMITS.maxTurns), maxBudgetUsd: Math.min(role.maxBudgetUsd, LIVE_LIMITS.maxBudgetUsd) };
      },
      createRunRole: ({ recorder, mcpServers }): RunRole => {
        if (mode === "live") return createRunner({ recorder, container: "qa", mcpServers, env: process.env });
        return async (role, item) => {
          const session = { model: role.model, maxTurns: role.maxTurns, prompt: item.prompt ?? "" };
          const result: DriveResult = { ...(await drive(mcpServers, ip, home)), session };
          await writeFile("/out/drive.json", `${JSON.stringify(result, null, 2)}\n`);
          return cleanReport(FIXTURE_SCENARIOS);
        };
      },
      launchSignIn: playwrightSignIn(),
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv[2]);
  } catch (error) {
    process.stderr.write(`qa-probe: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
}
