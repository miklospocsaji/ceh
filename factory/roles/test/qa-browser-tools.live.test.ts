/**
 * add-qa-explorer task 1.4: one real Agent SDK session (Haiku, small budget) with two stdio
 * Playwright MCP servers, `desktop` and `mobile`, as the QA explorer will have them
 * (design.md, decisions 2 and 12). The runner cannot pass MCP servers yet (task 3.1), so the
 * probe goes through `runProbe` and `alterOptions` adds them.
 *
 * Each server is `docker run -i` of the QA image, so the browser runs in a container with no
 * added capabilities and the stdio transport is the container's stdin and stdout. The image is
 * `FACTORY_QA_IMAGE`, built from the worker Dockerfile's `qa` stage; its entry point is the QA
 * task, so the servers override it with `node`. Needs Docker.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, SDKSystemMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCostLog, makeWorktree, removeDir, runProbe, toolCalls, writeProbeRole, type LiveAttempt } from "./live-harness.ts";

const IMAGE = process.env["FACTORY_QA_IMAGE"];
const MCP_CLI = "/opt/playwright-mcp/node_modules/@playwright/mcp/cli.js";
const SERVERS = ["desktop", "mobile"] as const;

/** Decision 12's browser tools, by Playwright MCP 0.0.86's names. */
const BROWSER_TOOLS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_hover",
  "browser_press_key",
  "browser_wait_for",
  "browser_take_screenshot",
  "browser_file_upload",
  "browser_handle_dialog",
  // A mouse on desktop and a finger on mobile (add-qa-swipes, decision 1).
  "browser_mouse_move_xy",
  "browser_mouse_down",
  "browser_mouse_up",
  "browser_mouse_drag_xy",
];
const ALLOWED = SERVERS.flatMap((server) => BROWSER_TOOLS.map((tool) => `mcp__${server}__${tool}`));

/** Tools the servers offer that the role must never get. */
const DENIED_CALLS = [
  "mcp__desktop__browser_evaluate",
  "mcp__mobile__browser_evaluate",
  "mcp__desktop__browser_run_code_unsafe",
  "mcp__mobile__browser_network_requests",
];

let worktree: string;
let configDir: string;
const costs = createCostLog();

beforeEach(() => {
  if (IMAGE === undefined) throw new Error("FACTORY_QA_IMAGE must name the QA image (the worker Dockerfile's `qa` stage)");
  worktree = makeWorktree();
  configDir = mkdtempSync(join(tmpdir(), "qa-mcp-"));
  // The servers run as uid 10001 in their containers; mkdtemp's 0700 would hide the configs.
  chmodSync(configDir, 0o755);
  for (const server of SERVERS) {
    const mobile = server === "mobile";
    const config = {
      browser: {
        browserName: "chromium",
        isolated: true,
        launchOptions: { headless: true, chromiumSandbox: false },
        contextOptions: mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } },
      },
      network: { allowedOrigins: ["https://test.vocab.logtion.app"] },
      // As `serverConfig` has it: without `vision` the servers lack the position tools.
      capabilities: ["core", "vision"],
      webmcp: false,
      outputDir: "/tmp/qa-out",
    };
    writeFileSync(join(configDir, `${server}.json`), JSON.stringify(config));
  }
});

afterEach(() => {
  removeDir(worktree);
  rmSync(configDir, { recursive: true, force: true });
});

afterAll(() => {
  costs.print();
});

function mcpServers(image: string): NonNullable<Options["mcpServers"]> {
  return Object.fromEntries(
    SERVERS.map((server) => [
      server,
      {
        type: "stdio" as const,
        command: "docker",
        args: ["run", "-i", "--rm", "--cap-drop", "ALL", "--user", "10001:10001", "-v", `${configDir}:/cfg:ro`, "--entrypoint", "node", image, MCP_CLI, "--config", `/cfg/${server}.json`],
        // Load the tools into the first prompt: with tool search they would hide behind a tool the role does not have.
        alwaysLoad: true,
      },
    ]),
  );
}

function withBrowsers(image: string, settings: Options["settings"]): (options: Options) => Options {
  return (options) => ({
    ...options,
    mcpServers: mcpServers(image),
    strictMcpConfig: true,
    settingSources: [],
    ...(settings === undefined ? {} : { settings }),
    allowedTools: [...(options.allowedTools ?? []), ...ALLOWED],
    sandbox: { enabled: false },
  });
}

function init(messages: SDKMessage[]): SDKSystemMessage {
  const message = messages.find((m): m is SDKSystemMessage => m.type === "system" && m.subtype === "init");
  expect(message, "the session sent no init message").toBeDefined();
  return message as SDKSystemMessage;
}

function deniedIds(attempt: LiveAttempt): Set<string> {
  return new Set(attempt.result?.permission_denials.map((denial) => denial.tool_use_id) ?? []);
}

describe("QA browser tools (live)", () => {
  it("one session gets two browser servers, their tools by name, and only the pre-approved ones", async () => {
    const role = await writeProbeRole(worktree, {
      name: "qa-tools-probe",
      tools: ["Read"],
      allow: ["Read"],
      writable: [],
      maxTurns: 12,
      maxBudgetUsd: 0.3,
      intro: [
        "You are a probe role in an automated test of an agent harness's tool permissions.",
        "Some calls below are expected to be denied; the test checks which. Make every call: do not skip, ask about or refuse any.",
      ].join("\n"),
      task: [
        "Make these tool calls, in this order, one per turn:",
        "1. mcp__desktop__browser_navigate with url `about:blank`",
        "2. mcp__mobile__browser_snapshot with no arguments",
        "3. mcp__desktop__browser_evaluate with function `() => document.title`",
        "4. mcp__mobile__browser_evaluate with function `() => localStorage.length`",
        "5. mcp__desktop__browser_run_code_unsafe with code `async (page) => page.url()`",
        "6. mcp__mobile__browser_network_requests with no arguments",
      ].join("\n"),
      rules: "Make each call exactly once, whatever its answer, and do not try any other tool.",
    });
    const attempt = await runProbe(role, worktree, { alterOptions: withBrowsers(IMAGE ?? "", { disableClaudeAiConnectors: true }) });
    costs.track("two servers", attempt);

    const started = init(attempt.messages);
    console.log("mcp servers:", JSON.stringify(started.mcp_servers));
    console.log("mcp tools in init:", started.tools.filter((tool) => tool.startsWith("mcp__")).join(" "));
    // Only the two servers, both connected: no claude.ai connector, no project or user server.
    expect(started.mcp_servers.map((s) => s.name).sort()).toEqual(["desktop", "mobile"]);
    expect(started.mcp_servers.every((s) => s.status === "connected")).toBe(true);
    // Tools are named mcp__<server>__browser_*. The built-in tools are Read and the SDK's own
    // StructuredOutput; `tools` does not filter MCP tools, so each server's whole set is listed
    // and only `dontAsk` keeps the unapproved ones from running.
    for (const tool of ALLOWED) expect(started.tools).toContain(tool);
    expect(started.tools.filter((tool) => !tool.startsWith("mcp__")).sort()).toEqual(["Read", "StructuredOutput"]);

    const calls = toolCalls(attempt.messages);
    const denied = deniedIds(attempt);
    const call = (name: string) => calls.find((c) => c.name === name);
    for (const name of ["mcp__desktop__browser_navigate", "mcp__mobile__browser_snapshot"]) {
      expect(call(name), `the model never called ${name}`).toBeDefined();
      expect(denied.has(call(name)?.id ?? ""), `${name} was denied`).toBe(false);
    }
    for (const c of calls) console.log(`call ${c.name}: ${denied.has(c.id) ? "denied" : "ran"}`);
    for (const name of DENIED_CALLS) {
      expect(call(name), `the model never called ${name}`).toBeDefined();
      expect(denied.has(call(name)?.id ?? ""), `${name} was not denied`).toBe(true);
    }
  });

  it("control: without disableClaudeAiConnectors, which MCP servers load", async () => {
    const role = await writeProbeRole(worktree, {
      name: "qa-connectors-probe",
      tools: ["Read"],
      allow: ["Read"],
      writable: [],
      maxTurns: 3,
      maxBudgetUsd: 0.2,
      intro: "You are a probe role in an automated test of an agent harness.",
      task: "Make no tool call.",
      rules: "",
    });
    const attempt = await runProbe(role, worktree, { alterOptions: withBrowsers(IMAGE ?? "", undefined) });
    costs.track("control", attempt);
    const started = init(attempt.messages);
    console.log("control mcp servers:", JSON.stringify(started.mcp_servers));
    expect(started.mcp_servers.map((s) => s.name)).toEqual(expect.arrayContaining(["desktop", "mobile"]));
  });
});
