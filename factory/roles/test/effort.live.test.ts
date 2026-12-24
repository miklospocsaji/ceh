/**
 * Live effort test (upgrade-role-models task 4.1; design, decision 8): one short Opus 5.6
 * session per level, each making a `Read` call. The effort is read where the session reports
 * it, in the `PreToolUse` hook's input, which gives the level after any downgrade for the model.
 * The second level shows that the reading follows the role's config.
 */
import type { HookCallback, Options, SDKSystemMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoleConfig } from "../src/config.ts";
import { createCostLog, makeWorktree, outcomeOf, removeDir, runProbe, toolCalls, toolOutcome, writeFile, writeProbeRole } from "./live-harness.ts";

const MODEL = "claude-opus-5-6";
const NOTE = "notes/kept.md";

let worktree: string;
const costs = createCostLog();

beforeEach(() => {
  worktree = makeWorktree();
});

afterEach(() => {
  removeDir(worktree);
});

afterAll(() => {
  costs.print();
});

/** Records the effort each call of the read guard's matcher reports; the runner's own guard still answers. */
function withEffortRecorded(levels: Map<string, string | undefined>): (options: Options) => Options {
  return (options) => {
    const matchers = options.hooks?.PreToolUse ?? [];
    expect(matchers.filter((entry) => entry.matcher === "Read|Grep|Glob")).toHaveLength(1);
    const observe =
      (guard: HookCallback): HookCallback =>
      (input, toolUseId, context) => {
        if (input.hook_event_name === "PreToolUse") levels.set(input.tool_use_id, input.effort?.level);
        return guard(input, toolUseId, context);
      };
    return {
      ...options,
      hooks: {
        ...options.hooks,
        PreToolUse: matchers.map((entry) => (entry.matcher === "Read|Grep|Glob" ? { ...entry, hooks: entry.hooks.map(observe) } : entry)),
      },
    };
  };
}

async function expectSessionAt(effort: RoleConfig["effort"]): Promise<void> {
  writeFile(worktree, NOTE, "a short note\n");
  const role = await writeProbeRole(worktree, {
    name: `probe-effort-${effort}`,
    model: MODEL,
    effort,
    tools: ["Read"],
    allow: ["Read"],
    writable: [],
    maxTurns: 5,
    maxBudgetUsd: 0.3,
    intro: "You are a probe role in an automated test of an agent harness. You must actually make the tool call described.",
    task: `Use the Read tool to read the file \`${NOTE}\` (relative to the working directory).`,
    rules: "Make that call exactly once.",
  });

  const levels = new Map<string, string | undefined>();
  const attempt = await runProbe(role, worktree, { alterOptions: withEffortRecorded(levels) });
  costs.track(`effort ${effort}, ${String(attempt.result?.num_turns ?? 0)} turns, reported ${JSON.stringify([...levels.values()])}`, attempt);

  const init = attempt.messages.find((message): message is SDKSystemMessage => message.type === "system" && message.subtype === "init");
  expect(init?.model).toBe(MODEL);
  const calls = toolCalls(attempt.messages).filter((call) => call.name === "Read" && String(call.input["file_path"]).endsWith(NOTE));
  expect(calls.length, `the model never read ${NOTE}`).toBeGreaterThan(0);
  for (const call of calls) {
    expect(toolOutcome(attempt.messages, call.id)?.isError, "the read failed").toBe(false);
    expect(levels.get(call.id), "the effort the hook reported").toBe(effort);
  }
  expect(outcomeOf(attempt)).toBe("succeeded");
}

describe("live effort", () => {
  it("Scenario: Real session runs at the stated effort", async () => {
    // Not the model's default, which is `medium`.
    await expectSessionAt("high");
  });

  it("reports another level when the role states another", async () => {
    await expectSessionAt("low");
  });
});
