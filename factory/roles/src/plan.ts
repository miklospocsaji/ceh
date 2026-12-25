/**
 * Checks the planner's `tasks.json` against the change before it is accepted (the `roles` spec,
 * "Plans are checked before they are accepted"). Every problem is reported, each naming the
 * task, scenario or file it is about; an empty list means the plan passes. A failed check is a
 * failed attempt, with these messages as its evidence.
 */
import { basename, posix } from "node:path";
import type { InterimForm, PlanResult } from "@ceh/factory-artifacts";
import { scenarioTitles } from "@ceh/factory-gates";
import { writableFor } from "./config.ts";
import { isWritable } from "./guard.ts";

/** The writable globs, as in the role configs, that a plan's files and tests are checked against. */
export interface PlanPaths {
  /** The implementer's globs: every task's `files` must be writable by it. */
  implementer: readonly string[];
  /** The test author's globs: every task's `tests` must be writable by it, stubs aside. */
  testAuthor: readonly string[];
}

/** What the plan was made from: the latest accepted design's interim forms (add-interim-contracts, decision 3). */
export interface PlanDesign {
  /** The target's contracts path. */
  contracts: string;
  /** Each is finished by exactly one unfinished task; empty for a change without a design. */
  forms: readonly InterimForm[];
}

/** A checklist line of `tasks.md`, ticked or not: `- [ ] 1.2 Title` or `- [x] 1.2 Title`. */
const TASK_LINE = /^\s*[-*] \[( |x|X)\] (\d+(?:\.\d+)+)(?=\s|$)/;

interface TaskLine {
  ticked: boolean;
  line: string;
}

/**
 * Validates `plan` against the change in `changeDir` and the planner's `tasksMd`. `previous` is
 * `tasks.md` as it was before the session, on a re-plan: its ticked lines must stay as they were,
 * and its ticked tasks are left out of the rules on interim forms and contract files.
 */
export async function validatePlan(
  plan: PlanResult,
  changeDir: string,
  tasksMd: string,
  previous: string | undefined,
  paths: PlanPaths,
  design: PlanDesign,
): Promise<string[]> {
  const problems: string[] = [];
  const lines = taskLines(tasksMd);
  const position = new Map<string, number>();

  plan.tasks.forEach((task, index) => {
    if (position.has(task.id)) problems.push(`task ${task.id} appears more than once in the plan`);
    else position.set(task.id, index);
  });

  for (const task of plan.tasks) {
    if (!lines.has(task.id)) problems.push(`task ${task.id} has no "- [ ] ${task.id}" line in tasks.md`);
  }

  plan.tasks.forEach((task, index) => {
    for (const dependency of task.dependsOn) {
      const at = position.get(dependency);
      if (dependency === task.id) problems.push(`task ${task.id} depends on itself`);
      else if (at === undefined) problems.push(`task ${task.id} depends on task ${dependency}, which is not in the plan`);
      else if (at > index) problems.push(`task ${task.id} depends on task ${dependency}, which comes later in the plan`);
    }
  });

  const titles = await scenarioTitles(changeDir);
  const known = new Set(titles);
  const assigned = new Set<string>();
  for (const task of plan.tasks) {
    for (const scenario of task.scenarios) {
      if (known.has(scenario)) assigned.add(scenario);
      else problems.push(`task ${task.id} names the scenario "${scenario}", which is not in the change`);
    }
  }
  for (const title of titles) {
    if (!assigned.has(title)) problems.push(`the scenario "${title}" is assigned to no task`);
  }

  const before = previous === undefined ? new Map<string, TaskLine>() : taskLines(previous);
  const isTicked = (id: string) => before.get(id)?.ticked === true;
  const unfinished = plan.tasks.filter((task) => !isTicked(task.id));
  const forms = new Map(design.forms.map((form) => [form.id, form]));
  for (const task of unfinished) {
    for (const id of new Set(task.finishes)) {
      const form = forms.get(id);
      if (form === undefined) problems.push(`task ${task.id} finishes the interim form ${id}, which is not in the design`);
      else if (!task.files.includes(form.file)) problems.push(`task ${task.id} finishes the interim form ${id}, but its files do not include ${form.file}`);
    }
  }
  for (const form of design.forms) {
    const finishing = unfinished.filter((task) => task.finishes.includes(form.id)).map((task) => task.id);
    if (finishing.length === 0) problems.push(`the interim form ${form.id} (${form.file}) is finished by no unfinished task`);
    if (finishing.length > 1) problems.push(`the interim form ${form.id} is finished by more than one task: ${finishing.join(", ")}`);
  }

  const changeId = basename(changeDir);
  const implementer = writableFor({ writable: [...paths.implementer] }, changeId);
  const testAuthor = writableFor({ writable: [...paths.testAuthor] }, changeId);
  for (const task of plan.tasks) {
    for (const file of task.files) {
      // The implementer's globs exclude the contracts; only the task that finishes a form in one may list it.
      if (isContractFile(file, design.contracts)) {
        if (!isTicked(task.id) && !task.finishes.some((id) => forms.get(id)?.file === file)) {
          problems.push(`task ${task.id}: the contract file ${file} is listed, but the task finishes no interim form in it`);
        }
        continue;
      }
      if (!isPlainPath(file) || !isWritable(file, implementer)) {
        problems.push(`task ${task.id}: the file ${file} is outside the implementer's paths (${implementer.globs.join(", ")})`);
      }
    }
    for (const test of task.tests) {
      if (!isPlainPath(test) || !isWritable(test, testAuthor)) {
        problems.push(`task ${task.id}: the test ${test} is outside the test author's paths (${testAuthor.globs.join(", ")})`);
      }
    }
  }

  for (const [id, { ticked, line }] of before) {
    if (ticked && lines.get(id)?.line !== line) problems.push(`task ${id} is ticked and must stay as it was in tasks.md: "${line}"`);
  }

  return problems;
}

/** The checklist lines of a `tasks.md`, by task id; the first line wins for a repeated id. */
function taskLines(tasksMd: string): Map<string, TaskLine> {
  const lines = new Map<string, TaskLine>();
  for (const raw of tasksMd.split(/\r?\n/)) {
    const match = TASK_LINE.exec(raw);
    const id = match?.[2];
    if (id === undefined || lines.has(id)) continue;
    lines.set(id, { ticked: match?.[1] !== " ", line: raw.trim() });
  }
  return lines;
}

/** Whether `file` is a plain worktree-relative path under the target's contracts path. */
export function isContractFile(file: string, contracts: string): boolean {
  return isPlainPath(file) && file.startsWith(`${contracts.replace(/\/$/, "")}/`);
}

/** A worktree-relative path with no `.`, `..` or empty segments, and not absolute. */
function isPlainPath(path: string): boolean {
  return path !== "" && !path.startsWith("/") && posix.normalize(path) === path && !path.startsWith("../") && path !== "..";
}
