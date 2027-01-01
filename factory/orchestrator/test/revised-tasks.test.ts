// What a revision of the specs must leave as it is in tasks.md (fix-revise-updates-spec, decisions 3 and 13).
import { describe, expect, it } from "vitest";
import { revisedTasksProblem } from "../src/revised-tasks.ts";

const TASKS = `# Tasks

Swipes of 80px.

## 1. Cards

- [x] 1.1 Parse the card
  - Scenarios: Card is shown; Card is
    hidden
  - Files: app/a.ts
  - Tests: app/a.test.ts
  - Notes: 80px, and app/b.test.ts passes before and after. See "Swipe right".

- [ ] 1.2 Swipe the card
  **Depends on:** 1.1
  **Finishes:** I1 (\`x\` becomes required)
  **Scenarios:**
    - Swipe right
    - Swipe left
  Files: app/b.ts,
  app/c.ts
  Notes: 80px
  wrapped note

## 2. Rest

Text on 80px.

- [ ] 2.1 Report
`;
const PLAN = [
  { files: ["app/a.ts"], tests: ["app/a.test.ts"], scenarios: ["Card is shown", "Card is hidden"] },
  { files: ["app/b.ts", "app/c.ts"], tests: ["app/b.test.ts"], scenarios: ["Swipe right", "Swipe left"] },
  { files: [], tests: [], scenarios: [] },
];
const revised = (from: string | RegExp, to: string) => {
  const after = TASKS.replace(from, to);
  expect(after).not.toBe(TASKS);
  return revisedTasksProblem(TASKS, after, PLAN);
};

describe("revisedTasksProblem", () => {
  it("accepts an unchanged file and changed notes, wherever they stand", () => {
    expect(revisedTasksProblem(TASKS, TASKS, PLAN)).toBeUndefined();
    expect(revised(/80px/g, "120px")).toBeUndefined();
    expect(revised("  wrapped note\n", "")).toBeUndefined();
    expect(revised("  Notes: 80px\n  wrapped note\n", "  Notes: 120px.\n  Another: two\n  - a bullet\n")).toBeUndefined();
  });

  it.each([
    ["a tick", "- [ ] 1.2 Swipe", "- [x] 1.2 Swipe", /Task 1\.2: its line/],
    ["a removed tick", "- [x] 1.1", "- [ ] 1.1", /Task 1\.1: its line/],
    ["a title", "1.2 Swipe the card", "1.2 Swipe it", /Task 1\.2: its line/],
    ["an id", "2.1 Report", "2.2 Report", /Task 2\.1 is gone[^]*new line for task 2\.2/],
    ["a removed task", "- [ ] 2.1 Report\n", "", /Task 2\.1 is gone/],
    ["a new task", "- [ ] 2.1 Report\n", "- [ ] 2.1 Report\n- [ ] 2.2 More\n", /new line for task 2\.2/],
    ["a repeated task", "- [ ] 2.1 Report\n", "- [ ] 2.1 Report\n- [ ] 1.1 More\n", /new line for task 1\.1/],
    ["a scenario", "Card is shown;", "Card is seen;", /Task 1\.1: these lines/],
    ["a wrapped line", "    hidden\n", "    gone\n", /Task 1\.1: these lines/],
    ["a file", "Files: app/a.ts", "Files: app/a.ts, app/z.ts", /Task 1\.1: these lines/],
    ["a wrapped file without a bullet", "  app/c.ts\n", "  app/d.ts\n", /Task 1\.2: these lines/],
    ["a test", "Tests: app/a.test.ts", "Tests: app/z.test.ts", /Task 1\.1: these lines/],
    ["a dependency in bold", "**Depends on:** 1.1", "**Depends on:** none", /Task 1\.2: these lines/],
    ["an interim form", "I1 (", "I2 (", /Task 1\.2: these lines/],
    ["a nested scenario", "    - Swipe left\n", "", /Task 1\.2: these lines/],
    ["a new label", "  - Notes: 80px, and", "  - Depends on: 2.1\n  - Notes: 80px, and", /Task 1\.1: these lines are new/],
    ["a new checklist line", "  Notes: 80px\n", "  Notes: 80px\n  - [ ] check it\n", /Task 1\.2: these lines are new/],
    ["a path in the notes", "app/b.test.ts passes", "another test passes", /Task 1\.1 no longer names the path `app\/b\.test\.ts`/],
    ["a longer path in its place", "app/b.test.ts passes", "app/b.test.tsx passes", /Task 1\.1 no longer names the path/],
    ["a title in the notes", 'See "Swipe right".', 'See "Swipe far".', /Task 1\.1 no longer names the scenario title "Swipe right"/],
  ])("refuses a changed %s, and names the task", (_, from, to, expected) => {
    expect(revised(from, to)).toMatch(expected);
  });

  it.each([
    ["a label in backticks", "  `Files`: app/a.ts\n", "  `Files`: app/a.ts, app/z.ts\n"],
    ["a label in backticks with its colon", "  - `Tests:` none\n", "  - `Tests:` app/z.test.ts\n"],
    ["a label in backticks and bold", "  **`Files`**: none\n", "  **`Files`**: app/z.ts\n"],
    ["a dependency without a colon", "  - Depends on 1.1\n", "  - Depends on 1.2\n"],
    ["a dependency in bold without a colon", "  **Depends on** tasks 1.1 and 1.2\n", "  **Depends on** tasks 1.1\n"],
  ])("protects %s", (_, from, to) => {
    expect(revisedTasksProblem(`- [ ] 1.3 Three\n${from}`, `- [ ] 1.3 Three\n${to}`, [])).toMatch(/Task 1\.3: these lines/);
  });

  it.each(["Tests need a phone viewport", "Files are small", "Depends on the phone viewport", "`Notes`: 80px", "Notes: this\n  depends on 1.1 as it was"])("lets the note %j change", (note) => {
    const before = `- [ ] 1.3 Three\n  Files: app/a.ts\n`;
    const bullet = note.startsWith("`") ? "" : "- ";
    expect(revisedTasksProblem(`${before}  ${bullet}${note}\n`, `${before}  ${bullet}${note} or so\n`, [])).toBeUndefined();
  });

  it("refuses tasks in another order, and a checklist line outside the tasks", () => {
    const [one, two] = ["- [ ] 1.1 One\n", "- [ ] 1.2 Two\n"];
    expect(revisedTasksProblem(one + two, two + one, [])).toMatch(/Task 1\.1 is no longer at its place/);
    expect(revised("Text on 80px.", "Text on 80px.\n- [ ] ask the owner")).toMatch(/outside the tasks/);
  });
});
