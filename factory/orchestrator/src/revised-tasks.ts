/**
 * What a revision of the specs must leave as it is in `tasks.md` (fix-revise-updates-spec, decisions 3
 * and 13): the plan's rows, the red gate and the ticks are tied to it. In each task's block, from
 * its checklist line to the next one or the next heading:
 * - the task line: its tick, id and title
 * - the lines labelled `Depends on`, `Scenarios`, `Files`, `Tests` or `Finishes`, with what belongs to them
 * - every path and scenario title of the stored plan that the block held, wherever it stood
 * Everything else, such as `Notes:`, may change.
 */
import type { TaskRow } from "@ceh/factory-ledger";

const CHECKBOX = /^\s*[-*+] \[[ xX]\]/;
const TASK_LINE = /^\s*[-*+] \[[ xX]\] (\d+(?:\.\d+)+)(?=\s|$)/;
const HEADING = /^#{1,6}\s/;
const BULLET = /^\s*[-*+]\s/;
/** A protected label at the start of a line, with or without a bullet, bold or backticks. */
const PROTECTED = /^\s*(?:[-*+]\s+)?[*_`]{0,3}(?:depends on|scenarios|files|tests|finishes)[*_`]{0,3}\s*:/i;
/** The same for `Depends on 1.1`, with no colon: only a task id after it tells it from a note. */
const DEPENDS_ON_TASK = /^\s*(?:[-*+]\s+)?[*_`]{0,3}Depends on[*_`]{0,3}\s+(?:tasks?\s+)?`?\d+(?:\.\d+)+/;
/** Any label, such as `Notes:`: it ends the wrapped lines of the one before. */
const LABEL = /^\s*[*_`]{0,3}[A-Z][\w ()-]{0,40}[*_`]{0,3}:/;

interface Block {
  /** The task's id; undefined for the lines before the first task and under a later heading. */
  id: string | undefined;
  lines: string[];
}

/** Why `after` is no acceptable revision of the `tasks.md` in `before`, naming each task it concerns; undefined if it is one. */
export function revisedTasksProblem(before: string, after: string, plan: readonly Pick<TaskRow, "files" | "tests" | "scenarios">[]): string | undefined {
  const [old, now] = [blocks(before), blocks(after)];
  const ids = (all: readonly Block[]) => all.flatMap((block) => (block.id === undefined ? [] : [block.id]));
  const [oldIds, nowIds] = [ids(old), ids(now)];
  const gone = oldIds.filter((id) => !nowIds.includes(id));
  const added = nowIds.filter((id, i) => !oldIds.includes(id) || (nowIds.indexOf(id) !== i && oldIds.indexOf(id) === oldIds.lastIndexOf(id)));
  const problems = [...gone.map((id) => `Task ${id} is gone from \`tasks.md\`.`), ...added.map((id) => `\`tasks.md\` has a new line for task ${id}.`)];
  if (problems.length === 0) {
    const moved = oldIds.find((id, i) => nowIds[i] !== id);
    if (moved !== undefined) problems.push(`Task ${moved} is no longer at its place in \`tasks.md\`.`);
  }
  if (problems.length === 0) {
    const paths = [...new Set(plan.flatMap((task) => [...task.files, ...task.tests]))];
    const titles = [...new Set(plan.flatMap((task) => task.scenarios))];
    const nowTasks = now.filter((block) => block.id !== undefined);
    for (const [i, block] of old.filter((entry) => entry.id !== undefined).entries()) problems.push(...blockProblems(block, nowTasks[i]?.lines ?? [], paths, titles));
    const loose = (all: readonly Block[]) => all.filter((block) => block.id === undefined).flatMap((block) => block.lines.filter((line) => CHECKBOX.test(line)));
    if (loose(old).join("\n") !== loose(now).join("\n")) problems.push("A checklist line outside the tasks of `tasks.md` was added, removed or changed.");
  }
  if (problems.length === 0) return undefined;
  return [
    ...problems,
    "In `tasks.md` the tasks stay as they are: each task's line with its tick, the lines under it labelled `Depends on`, `Scenarios`, `Files`, `Tests` or `Finishes`, and every path and scenario title it names. Only other text, such as notes, may change.",
  ].join("\n");
}

function blockProblems(block: Block, now: readonly string[], paths: readonly string[], titles: readonly string[]): string[] {
  const id = block.id ?? "";
  if (block.lines[0] !== now[0]) return [`Task ${id}: its line was "${block.lines[0] ?? ""}" and is now "${now[0] ?? ""}".`];
  const [kept, found] = [protectedFields(block.lines), protectedFields(now)];
  const at = kept.findIndex((field, i) => field !== found[i]);
  if (at !== -1) return [`Task ${id}: these lines changed or are gone:\n${kept[at] ?? ""}`];
  const extra = found[kept.length];
  if (extra !== undefined) return [`Task ${id}: these lines are new:\n${extra}`];
  const [oldText, nowText] = [flat(block.lines), flat(now)];
  const missing = [
    ...paths.filter((path) => namesPath(oldText, path) && !namesPath(nowText, path)).map((path) => `the path \`${path}\``),
    ...titles.filter((title) => oldText.includes(title) && !nowText.includes(title)).map((title) => `the scenario title "${title}"`),
  ];
  return missing.length === 0 ? [] : [`Task ${id} no longer names ${missing.join(", ")}.`];
}

/** `tasks.md` in blocks: one per task line, and the lines outside them. */
function blocks(tasksMd: string): Block[] {
  const found: Block[] = [{ id: undefined, lines: [] }];
  for (const raw of tasksMd.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const id = TASK_LINE.exec(line)?.[1];
    if (id !== undefined || HEADING.test(line)) found.push({ id, lines: [] });
    found.at(-1)?.lines.push(line);
  }
  return found;
}

/**
 * The protected parts of a block after its task line: each labelled line with its wrapped lines and
 * nested list, and every other checklist line, which Release would count as an open task.
 */
function protectedFields(lines: readonly string[]): string[] {
  const fields: string[][] = [];
  // The labelled line whose continuation the next lines may be, and whether a blank line came after it.
  let open: { lines: string[]; indent: number; blank: boolean } | undefined;
  for (const line of lines.slice(1)) {
    if (line === "") {
      if (open !== undefined) open.blank = true;
      continue;
    }
    const deeper = open !== undefined && indentOf(line) > open.indent;
    const wrapped = open !== undefined && !open.blank && !BULLET.test(line) && !LABEL.test(line);
    if (open !== undefined && (deeper || wrapped)) {
      open.lines.push(line);
      continue;
    }
    open = undefined;
    if (PROTECTED.test(line) || DEPENDS_ON_TASK.test(line)) {
      open = { lines: [line], indent: indentOf(line), blank: false };
      fields.push(open.lines);
    } else if (CHECKBOX.test(line)) {
      fields.push([line]);
    }
  }
  return fields.map((field) => field.join("\n"));
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const flat = (lines: readonly string[]): string => lines.join(" ").replace(/\s+/g, " ");

/** Whether `text` names exactly `path`, not a longer path that holds it. */
function namesPath(text: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w@./-])${escaped}(?![\\w/-]|\\.\\w)`).test(text);
}
