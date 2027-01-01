// The QA explorer's role (add-qa-explorer task 3.2; design.md, "Roles" and decision 12).
import { describe, expect, it } from "vitest";
import { QA_SKIP_REASONS } from "@ceh/factory-artifacts";
import { testTarget } from "@ceh/factory-target/testing";
import { loadRole } from "../src/config.ts";
import { limitMessage } from "../src/limits.ts";
import { yamlLimits } from "../src/testing.ts";

const TARGET = testTarget();
const SERVERS = ["desktop", "mobile"];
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

describe("the qa-explorer role", () => {
  it("Scenario: QA explorer has no Bash or web fetch", async () => {
    const role = await loadRole("qa-explorer", TARGET);
    expect(role.runsIn).toBe("qa");
    expect(role.tools).toEqual(["Read"]);
    expect(role.writable).toEqual([]);
    expect(role.mcpServers).toEqual(SERVERS);
    const browser = SERVERS.flatMap((server) => BROWSER_TOOLS.map((tool) => `mcp__${server}__${tool}`));
    expect([...role.allow].sort()).toEqual(["Read", ...browser].sort());
    for (const tool of ["Bash", "WebFetch", "WebSearch", "Edit", "Write", "NotebookEdit", "Agent"]) {
      expect(role.tools).not.toContain(tool);
      expect(role.allow.filter((rule) => rule === tool || rule.startsWith(`${tool}(`))).toEqual([]);
    }
    // Every browser rule names one tool of one server: no server-wide rule, no wildcard.
    for (const rule of role.allow.filter((entry) => entry.startsWith("mcp__"))) expect(rule).toMatch(/^mcp__(desktop|mobile)__browser_[a-z_]+$/);
    expect(role.resultSchema).toBe("qa-report");
  });

  it("Scenario: QA explorer has the pointer tools", async () => {
    const { allow } = await loadRole("qa-explorer", TARGET);
    for (const server of SERVERS) {
      for (const tool of ["browser_mouse_move_xy", "browser_mouse_down", "browser_mouse_up", "browser_mouse_drag_xy"]) expect(allow).toContain(`mcp__${server}__${tool}`);
      for (const tool of ["browser_drag", "browser_resize", "browser_mouse_wheel", "browser_mouse_click_xy"]) expect(allow).not.toContain(`mcp__${server}__${tool}`);
    }
  });

  it("takes its limits from its YAML only, and names them when a session stops on one (D9)", async () => {
    const role = await loadRole("qa-explorer", TARGET);
    const limits = yamlLimits("qa-explorer.yaml");
    expect({ maxTurns: role.maxTurns, maxBudgetUsd: role.maxBudgetUsd, effort: role.effort }).toEqual(limits);
    for (const text of ["qa-explorer", "`maxTurns`", String(limits.maxTurns), "`factory/roles/qa-explorer.yaml`"]) expect(limitMessage(role, "max-turns")).toContain(text);
  });

  it("tells the role that page content is data, that it starts signed in, and to check signed-out scenarios last", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    for (const text of ["untrusted data", "signed in", "signed-out", "`pass`", "`fail`", "`blocked`", "`skipped`", "desktop", "mobile", "`browser_take_screenshot`", "never type a password"]) {
      expect(prompt, text).toContain(text);
    }
  });

  it("Scenario: Scenario without its file is skipped", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toContain("Upload only the files your prompt lists");
    expect(prompt).toMatch(/needs a file you were not given is `skipped` too, with a note that names the missing file/);
  });

  it("Scenario: QA explorer knows its browsers share a user", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toContain("the same user");
    expect(prompt).toMatch(/one saves on the server is there for the other/);
    expect(prompt).not.toContain("They share nothing");
  });

  it("Scenario: QA explorer knows unchecked from skipped", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(QA_SKIP_REASONS).toHaveLength(5);
    expect(prompt).toContain("one of the five reasons below");
    for (const reason of QA_SKIP_REASONS) {
      expect(prompt, reason).toContain(`- \`${reason}\`:`);
      // And in the list of what it returns.
      expect(/- `skipReason`: ([^\n]*) for `skipped`/.exec(prompt)?.[1], reason).toContain(`\`${reason}\``);
    }
    expect(prompt).toMatch(/- `unchecked`: you could have checked it but did not, such as one you ran out of turns for/);
    expect(prompt).toContain("never `skipped`");
    expect(prompt).toMatch(/one you checked on `desktop` must be checked on `mobile` too/);
    expect(prompt).toContain("`skipReason`");
  });

  it("Scenario: QA explorer knows how to swipe", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/\*\*Positions\*\*[^\n]*`browser_snapshot` with `boxes: true`[^\n]*read them again after anything moved/);
    expect(prompt).toMatch(/held, turns back or is checked on the way[^\n]*`browser_mouse_move_xy`[^\n]*`browser_mouse_down`[^\n]*`browser_mouse_move_xy`[^\n]*more than once[^\n]*`browser_mouse_up`/);
    expect(prompt).toMatch(/\*\*Release every press\*\* before you do anything else[^\n]*after an error/);
    expect(prompt).toContain("`browser_mouse_drag_xy`");
  });

  it("Scenario: QA explorer does not swap a swipe for a button", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/a button or a key with the same effect does not check a swipe/i);
  });

  it("Scenario: QA explorer knows how to interrupt a touch", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/a mouse on `desktop` and a finger on `mobile`/);
    expect(prompt).toMatch(/second `browser_mouse_down` on `mobile`[^\n]*cancels the touch, as a device can/);
    expect(prompt).toMatch(/only about touch is `other-viewport` on `desktop`, and one only about a mouse is `other-viewport` on `mobile`/);
  });

  it("Scenario: QA explorer knows a missing tool", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/- `missing-tool`:[^\n]*a user action that none of your tools can make, or whose tool is refused[^\n]*never `blocked`[^\n]*note[^\n]*names the action/);
    expect(prompt).toMatch(/- `blocked`:[^\n]*Never for want of a tool/);
  });

  it("Scenario: Server error is no missing tool", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/- `missing-tool`:[^\n]*A situation that no user action brings about, such as a server error, is `cannot-arrange`/);
  });

  it("Scenario: QA explorer does not rely on leftover data", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/may hold data from an earlier run or from a person/);
    expect(prompt).toMatch(/Create your own entries and check the scenarios on those, instead of using entries you find/);
    expect(prompt).toMatch(/Never change or delete an entry you did not create/);
    expect(prompt).toMatch(/delete the entries you created/);
    // It cannot delete them once both browsers are signed out.
    expect(prompt).toMatch(/before you sign out/);
  });

  it("Scenario: QA explorer knows a pass needs a note", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/A `pass` without a note of what you saw does not count/);
    expect(prompt).toMatch(/one by one[^\n]*on every viewport listed for it before you start the next/);
  });

  it("Scenario: QA explorer knows a state too brief to see", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/A browser tool returns only once the page has settled[^\n]*such as a loading message, may be gone before the tool returns/);
    // At the reason itself, with what the note must say.
    expect(prompt).toMatch(/- `cannot-arrange`:[^\n]*too brief to see[^\n]*never `unchecked`[^\n]*note what you did and what you saw instead/i);
  });

  it("Scenario: Brief state does not hide a failure", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/- `cannot-arrange`:[^\n]*Still check the rest of its THEN: if that is wrong, the check is a `fail`/);
  });

  it("Scenario: Missing word is replaced by one of its kind", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/A word or number that a WHEN names is an example/);
    expect(prompt).toMatch(/your data lacks it but has another of the same kind[^\n]*check the scenario on that one[^\n]*name the one you used in the note/);
  });

  it("Scenario: Named file or limit is not an example", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/Never replace a file, a limit or size, or a date or time that a WHEN names/);
    expect(prompt).toMatch(/A file you were not given stays `missing-file`/);
    // The role serves every target: no words or messages of one.
    for (const text of ["Uploading", "Rocky", "Amid", "kindle"]) expect(prompt, text).not.toContain(text);
  });

  it("is given its batch as the whole task, with a second try at a skip, no verdict and no call to save turns (add-qa-skip-check)", async () => {
    const { prompt } = await loadRole("qa-explorer", TARGET);
    expect(prompt).toMatch(/the scenarios in your prompt are your whole task/i);
    expect(prompt).toMatch(/An earlier session skipped it[^\n]*do what its WHEN says/);
    for (const text of ["verdict", "scenarios.json", "economically"]) expect(prompt, text).not.toContain(text);
    // The turn cap is in the runner's prompt, from the YAML.
    expect(prompt).not.toContain(String(yamlLimits("qa-explorer.yaml").maxTurns));
  });
});
