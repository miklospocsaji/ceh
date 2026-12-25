import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HookJSONOutput, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { loadRole, writableFor } from "../src/config.ts";
import { createPathGuard, isWritable } from "../src/guard.ts";
import { yamlLimits, yamlModel } from "../src/testing.ts";
import { testTarget } from "@ceh/factory-target/testing";

const TARGET = testTarget();

const ROLE = "sample-role";
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ROLES_DIR = join(REPO_ROOT, "factory/roles");

const validConfig = {
  name: ROLE,
  model: "claude-haiku-5-5",
  effort: "low",
  runsIn: "worker",
  tools: ["Read", "Grep", "Glob", "Write"],
  allow: ["Read", "Grep", "Glob"],
  writable: ["openspec/changes/{changeId}/proposal.md"],
  skills: [],
  maxTurns: 5,
  maxBudgetUsd: 0.1,
  resultSchema: "proposal-result",
  authMode: "subscription",
};

let root: string;

function writeRole(config: Record<string, unknown>, prompt: string | null = "You are a sample role.\n"): void {
  mkdirSync(join(root, "factory/roles"), { recursive: true });
  writeFileSync(join(root, "factory/roles", `${ROLE}.yaml`), stringify(config));
  if (prompt !== null) writeFileSync(join(root, "factory/roles", `${ROLE}.md`), prompt);
}

/** The names of the repository's roles: every `factory/roles/<role>.yaml`. */
function repoRoles(): string[] {
  return readdirSync(ROLES_DIR)
    .filter((file) => file.endsWith(".yaml"))
    .map((file) => file.slice(0, -".yaml".length))
    .sort();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vocab-roles-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("loadRole", () => {
  // Control: without it, a loadRole that always throws would pass the scenarios below.
  it("loads a valid config", async () => {
    writeRole(validConfig);
    const role = await loadRole(ROLE, TARGET, { root });
    expect(role.name).toBe(ROLE);
    expect(role.runsIn).toBe("worker");
    expect(role.writable).toEqual(validConfig.writable);
    expect(role.prompt).toBe("You are a sample role.");
  });

  it("loads a role that runs in the build container", async () => {
    writeRole({ ...validConfig, runsIn: "build", tools: [...validConfig.tools, "Bash"], allow: [...validConfig.allow, "Bash(pnpm lint)"] });
    expect((await loadRole(ROLE, TARGET, { root })).runsIn).toBe("build");
  });

  it("reads the prompt from factory/roles/<role>.md, not .claude/agents", async () => {
    writeRole(validConfig, null);
    mkdirSync(join(root, ".claude/agents"), { recursive: true });
    writeFileSync(join(root, ".claude/agents", `${ROLE}.md`), "You are in the wrong place.\n");
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*factory/roles/${ROLE}\\.md`));

    writeFileSync(join(root, "factory/roles", `${ROLE}.md`), "You are a sample role.\n");
    expect((await loadRole(ROLE, TARGET, { root })).prompt).toBe("You are a sample role.");
  });

  it("Scenario: Invalid config is refused (writable paths missing)", async () => {
    const config: Record<string, unknown> = { ...validConfig };
    delete config["writable"];
    writeRole(config);
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*writable`));
  });

  it("Scenario: Invalid config is refused (unknown result schema)", async () => {
    writeRole({ ...validConfig, resultSchema: "no-such-schema" });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*resultSchema`));
  });

  it("Scenario: Invalid config is refused (prompt file missing)", async () => {
    writeRole(validConfig, null);
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*factory/roles/${ROLE}\\.md`));
  });

  it("Scenario: Invalid config is refused (runsIn missing)", async () => {
    const config: Record<string, unknown> = { ...validConfig };
    delete config["runsIn"];
    writeRole(config);
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*runsIn`));
  });

  it("Scenario: Config without a place to run is refused", async () => {
    const missing: Record<string, unknown> = { ...validConfig };
    delete missing["runsIn"];
    writeRole(missing);
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "runsIn" });

    for (const runsIn of ["lambda", "", "Worker"]) {
      writeRole({ ...validConfig, runsIn });
      await expect(loadRole(ROLE, TARGET, { root }), runsIn).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "runsIn" });
      await expect(loadRole(ROLE, TARGET, { root }), runsIn).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*runsIn`));
    }
  });

  it("Scenario: Config without a known effort is refused", async () => {
    const missing: Record<string, unknown> = { ...validConfig };
    delete missing["effort"];
    writeRole(missing);
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "effort" });

    for (const effort of ["highest", "", "High", 3, null]) {
      writeRole({ ...validConfig, effort });
      await expect(loadRole(ROLE, TARGET, { root }), String(effort)).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "effort" });
      await expect(loadRole(ROLE, TARGET, { root }), String(effort)).rejects.toThrow(new RegExp(`${ROLE}[\\s\\S]*effort`));
    }
    // Control: each of the five levels loads as written.
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      writeRole({ ...validConfig, effort });
      expect((await loadRole(ROLE, TARGET, { root })).effort).toBe(effort);
    }
  });

  it("refuses a worker role with Bash among its tools or pre-approved calls", async () => {
    writeRole({ ...validConfig, tools: [...validConfig.tools, "Bash"] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "tools" });

    writeRole({ ...validConfig, allow: [...validConfig.allow, "Bash(pnpm lint)"] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "allow" });
  });

  describe("the runner's deny list", () => {
    const buildConfig = (allow: string[]) => ({ ...validConfig, runsIn: "build", tools: [...validConfig.tools, "Bash"], allow: [...validConfig.allow, ...allow] });

    it("Scenario: Allowlist overlapping the deny list is refused", async () => {
      writeRole(buildConfig(["Bash(pnpm lint)", "Bash(git:*)"]));
      const load = loadRole(ROLE, TARGET, { root });
      await expect(load).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "allow" });
      await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow(ROLE);
      await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow("Bash(git:*)");
      await expect(loadRole(ROLE, TARGET, { root })).rejects.toThrow("git push");
    });

    it("refuses a bare Bash, Bash(*), a denied rule and a prefix rule that covers a denied command", async () => {
      for (const [rule, denied] of [
        ["Bash", "git push"],
        ["Bash(*)", "git push"],
        ["Bash(curl:*)", "curl"],
        ["Bash(git push:*)", "git push"],
        ["Bash(pnpm:*)", "pnpm add"],
        ["Bash(n:*)", "nc"],
      ] as const) {
        writeRole(buildConfig([rule]));
        await expect(loadRole(ROLE, TARGET, { root }), rule).rejects.toMatchObject({ name: "RoleConfigError", role: ROLE, field: "allow" });
        await expect(loadRole(ROLE, TARGET, { root }), rule).rejects.toThrow(denied);
      }
    });

    // Control: the build roles' own allowlist loads, so the check is not a blanket refusal of Bash.
    it("loads an allowlist that no denied command falls under", async () => {
      writeRole(buildConfig(["Bash(pnpm typecheck)", "Bash(pnpm lint)", "Bash(pnpm exec vitest run:*)", "Bash(git status:*)", "Bash(git diff:*)"]));
      expect((await loadRole(ROLE, TARGET, { root })).allow).toContain("Bash(git diff:*)");
    });
  });
});

describe("the repository's roles", () => {
  it("Scenario: No role is registered as an agent", () => {
    const agents = join(REPO_ROOT, ".claude/agents");
    expect(existsSync(agents) ? readdirSync(agents) : []).toEqual([]);

    const prompts = readdirSync(ROLES_DIR).filter((file) => file.endsWith(".md"));
    expect(prompts.length).toBeGreaterThan(0);
    for (const role of repoRoles()) expect(prompts, role).toContain(`${role}.md`);
    for (const prompt of prompts) {
      const text = readFileSync(join(ROLES_DIR, prompt), "utf8");
      expect(text, prompt).not.toMatch(/^\s*---/);
      expect(text.trim(), prompt).not.toBe("");
    }
  });

  // The one test that names the real roles' model (upgrade-role-models design, decision 1).
  it("Scenario: Every role runs Opus 5.6", async () => {
    const names = repoRoles();
    // Control: an empty list would pass.
    expect(names).not.toEqual([]);
    for (const name of names) expect((await loadRole(name, TARGET)).model, name).toBe("claude-opus-5-6");
  });

  it("Scenario: Worker roles have no Bash", async () => {
    const roles = await Promise.all(repoRoles().map((name) => loadRole(name, TARGET)));
    const workerRoles = roles.filter((role) => role.runsIn === "worker");
    // Control: the proposal author runs in the worker, so the loop below is never empty.
    expect(workerRoles.map((role) => role.name)).toContain("proposal-author");
    for (const role of workerRoles) {
      expect(role.tools, role.name).not.toContain("Bash");
      expect(role.allow.filter((rule) => rule === "Bash" || rule.startsWith("Bash(")), role.name).toEqual([]);
    }
  });
});

describe("writable globs", () => {
  const paths = (globs: string[], files: string[] = []) => ({ globs, files });
  const IMPLEMENTER = paths(["app/*/src/**", "!app/contracts/**", "infra/app-stack.ts"]);

  it("a ! exclusion makes a path unwritable", () => {
    expect(isWritable("app/domain/src/import.ts", IMPLEMENTER)).toBe(true);
    expect(isWritable("infra/app-stack.ts", IMPLEMENTER)).toBe(true);
    expect(isWritable("app/contracts/src/index.ts", IMPLEMENTER)).toBe(false);
    expect(isWritable("app/domain/test/import.test.ts", IMPLEMENTER)).toBe(false);
    // Order does not matter: an exclusion listed first still excludes.
    expect(isWritable("app/contracts/src/index.ts", paths(["!app/contracts/**", "app/*/src/**"]))).toBe(false);
    // Exclusions alone allow nothing.
    expect(isWritable("app/domain/src/import.ts", paths(["!app/contracts/**"]))).toBe(false);
  });

  it("the path guard applies a ! exclusion", async () => {
    const worktree = realpathSync(mkdtempSync(join(tmpdir(), "vocab-writable-")));
    try {
      const guard = createPathGuard({ role: "implementer", worktree, writable: IMPLEMENTER });
      const decide = async (filePath: string): Promise<string | undefined> => {
        const input: PreToolUseHookInput = {
          hook_event_name: "PreToolUse",
          session_id: "session",
          transcript_path: join(worktree, "transcript.jsonl"),
          cwd: worktree,
          tool_name: "Write",
          tool_input: { file_path: filePath, content: "x" },
          tool_use_id: "tool-use",
        };
        const output: HookJSONOutput = await guard(input, "tool-use", { signal: new AbortController().signal });
        const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
        return specific?.hookEventName === "PreToolUse" ? specific.permissionDecision : undefined;
      };
      expect(await decide("app/domain/src/import.ts")).toBeUndefined();
      expect(await decide("app/contracts/src/index.ts")).toBe("deny");
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("{taskStubs} expands to the given files", () => {
    const testAuthor = { writable: ["app/*/test/**", "app/e2e/**", "{taskStubs}"] };
    const stubs = ["app/domain/src/import.ts", "app/domain/src/parse.ts"];

    expect(writableFor(testAuthor, "add-sample", stubs)).toEqual(paths(["app/*/test/**", "app/e2e/**", ...stubs]));
    // No stubs: the placeholder is dropped, not left as a glob.
    expect(writableFor(testAuthor, "add-sample", [])).toEqual(paths(["app/*/test/**", "app/e2e/**"]));
    expect(writableFor(testAuthor, "add-sample")).toEqual(paths(["app/*/test/**", "app/e2e/**"]));

    const writable = writableFor(testAuthor, "add-sample", stubs);
    expect(isWritable("app/domain/src/import.ts", writable)).toBe(true);
    expect(isWritable("app/domain/src/other.ts", writable)).toBe(false);
  });

  it("fills in {changeId} as before", () => {
    expect(writableFor({ writable: ["openspec/changes/{changeId}/tasks.md"] }, "add-sample")).toEqual(paths(["openspec/changes/add-sample/tasks.md"]));
  });

  it("matches a task's contract files literally, whatever a ! glob excludes (add-interim-contracts)", () => {
    const file = "app/contracts/src/[a]*.ts";
    const writable = writableFor({ writable: IMPLEMENTER.globs }, "add-sample", [], [file]);
    expect(writable).toEqual(paths(IMPLEMENTER.globs, [file]));
    expect(isWritable(file, writable)).toBe(true);
    for (const other of ["app/contracts/src/a.ts", "app/contracts/src/[a]b.ts", `${file}/x.ts`]) expect(isWritable(other, writable), other).toBe(false);
    // The globs still count.
    expect(isWritable("app/domain/src/import.ts", writable)).toBe(true);
  });
});

describe("roles that run in the QA container (add-qa-explorer)", () => {
  const SERVERS = ["desktop", "mobile"];
  const browser = (tool: string) => SERVERS.map((server) => `mcp__${server}__${tool}`);
  const qaConfig = {
    ...validConfig,
    runsIn: "qa",
    tools: ["Read"],
    allow: ["Read", ...browser("browser_navigate"), ...browser("browser_snapshot")],
    writable: [],
    mcpServers: SERVERS,
    resultSchema: "qa-report",
  };

  it("loads a QA role with browser tools pre-approved by name on its servers", async () => {
    writeRole(qaConfig);
    const role = await loadRole(ROLE, TARGET, { root });
    expect(role).toMatchObject({ runsIn: "qa", mcpServers: SERVERS, writable: [] });
    expect(role.allow).toContain("mcp__mobile__browser_snapshot");
  });

  it("loads the repository's qa-explorer with its YAML's model and limits", async () => {
    expect(await loadRole("qa-explorer", TARGET)).toMatchObject({ model: yamlModel("qa-explorer.yaml"), ...yamlLimits("qa-explorer.yaml") });
  });

  it.each(["Write", "Edit", "NotebookEdit", "Bash", "WebFetch", "WebSearch"])("Scenario: QA explorer cannot write files (refuses %s among its tools)", async (tool) => {
    writeRole({ ...qaConfig, tools: ["Read", tool] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ role: ROLE, field: "tools" });
  });

  it("refuses writable paths for a QA role", async () => {
    writeRole({ ...qaConfig, writable: ["notes/**"] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ field: "writable" });
  });

  it.each([
    ["a server-wide rule", "mcp__desktop"],
    ["a wildcard rule", "mcp__desktop__*"],
    ["a wildcard tool", "mcp__mobile__browser_*"],
    ["a server the role does not name", "mcp__tablet__browser_navigate"],
    ["a page script", "mcp__desktop__browser_evaluate"],
    ["code in the server", "mcp__mobile__browser_run_code_unsafe"],
    ["a request's headers", "mcp__desktop__browser_network_request"],
    ["the server's config", "mcp__desktop__browser_get_config"],
    ["the storage state", "mcp__desktop__browser_storage_state"],
    ["a built-in tool the role does not have", "Grep"],
  ])("Scenario: QA explorer cannot run page scripts (refuses %s)", async (_what, rule) => {
    writeRole({ ...qaConfig, allow: [...qaConfig.allow, rule] });
    const error: unknown = await loadRole(ROLE, TARGET, { root }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ role: ROLE, field: "allow" });
    expect(String(error)).toContain(rule);
  });

  it("refuses MCP servers or browser rules for a role outside the QA container, and a QA role without servers", async () => {
    writeRole({ ...validConfig, mcpServers: SERVERS });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ field: "mcpServers" });
    writeRole({ ...validConfig, allow: [...validConfig.allow, "mcp__desktop__browser_navigate"] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ field: "allow" });
    writeRole({ ...qaConfig, mcpServers: [] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ field: "mcpServers" });
    writeRole({ ...qaConfig, mcpServers: ["desktop", "Desktop Server"] });
    await expect(loadRole(ROLE, TARGET, { root })).rejects.toMatchObject({ field: "mcpServers.1" });
  });
});
