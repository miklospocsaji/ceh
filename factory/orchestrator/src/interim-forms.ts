/**
 * A design's interim forms (add-interim-contracts design, decisions 2 and 3): contracts it leaves
 * looser than the specs ask for, until a task of the plan writes their final form. `design.md`
 * lists them in a table for its readers and the architect's result holds the same entries for the
 * code, so Design refuses a result that differs from the table. Plan reads the latest accepted
 * design's forms from the ledger, and Step those of one task, whose implementer may write their
 * contract files (decision 5).
 */
import { DesignResult, PlanResult, type InterimForm } from "@ceh/factory-artifacts";
import { listAttempts, type Db, type TaskRow } from "@ceh/factory-ledger";
import { isContractFile } from "@ceh/factory-roles";

const TABLE = "the table under `### Interim forms` in `## Contracts` of design.md";
const FORM_ID = /^I\d+$/;

/** What is wrong with a design's interim forms, each naming the id or file; `changed` holds the contract files this change's designs changed. */
export function interimFormProblems(designMd: string, forms: readonly InterimForm[], contracts: string, changed: readonly string[]): string[] {
  const problems: string[] = [];
  const listed = new Set<string>();
  for (const id of tableIds(designMd)) {
    if (!FORM_ID.test(id)) problems.push(`"${id}" in ${TABLE} is not an interim form id such as I1`);
    else if (listed.has(id)) problems.push(`the interim form ${id} appears more than once in ${TABLE}`);
    listed.add(id);
  }
  const returned = new Set(forms.map((form) => form.id));
  for (const id of returned) {
    if (!listed.has(id)) problems.push(`the interim form ${id} is in the result's \`interimForms\`, but not in ${TABLE}`);
  }
  for (const id of listed) {
    if (FORM_ID.test(id) && !returned.has(id)) problems.push(`the interim form ${id} is in ${TABLE}, but not in the result's \`interimForms\``);
  }
  for (const form of forms) {
    if (!isContractFile(form.file, contracts) || !changed.includes(form.file)) {
      problems.push(`the interim form ${form.id} names ${form.file}, which is not a contract file under ${contracts} that this change's design changed`);
    }
  }
  return problems;
}

/** The first column of the table under `### Interim forms` in `## Contracts`, without backticks; no table gives none. */
export function tableIds(designMd: string): string[] {
  const lines = interimFormLines(designMd);
  const ids: string[] = [];
  let inTable = false;
  lines.forEach((line, index) => {
    if (isSeparator(line)) inTable = true;
    else if (line === "") inTable = false;
    // The line above the separator is the header. A row without one is still read, so a broken table is not taken for no forms.
    else if ((line.startsWith("|") || (inTable && line.includes("|"))) && !isSeparator(lines[index + 1] ?? "")) {
      ids.push((line.replace(/^\|/, "").split("|")[0] ?? "").trim().replace(/^`(.*)`$/, "$1").trim());
    }
  });
  return ids;
}

/** The trimmed lines of the section, code blocks left out. */
function interimFormLines(designMd: string): string[] {
  const lines: string[] = [];
  let fenced = false;
  let inContracts = false;
  let inForms = false;
  for (const raw of designMd.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading === null) {
      if (inForms) lines.push(line);
      continue;
    }
    const level = heading[1]?.length ?? 0;
    const title = heading[2]?.toLowerCase();
    if (level <= 2) inContracts = level === 2 && title === "contracts";
    if (level <= 3) inForms = inContracts && level === 3 && title === "interim forms";
  }
  return lines;
}

/** A table's `| --- | :---: |` line. */
function isSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  return line.replace(/^\|/, "").replace(/\|$/, "").split("|").every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/**
 * The interim forms of the work item's latest accepted design, or of the latest one before the
 * attempt `before`: the design a plan attempt was made from. A change without a design has none.
 * Selected by role, since other attempts can have the state `design` too.
 */
export async function latestInterimForms(db: Db, workItemId: string, before?: string): Promise<InterimForm[]> {
  const accepted = (await listAttempts(db, workItemId))
    .filter((attempt) => attempt.state === "design" && attempt.role === "architect" && attempt.outcome === "succeeded")
    .filter((attempt) => before === undefined || BigInt(attempt.id) < BigInt(before))
    .at(-1);
  return accepted === undefined ? [] : DesignResult.parse(accepted.result).interimForms;
}

/**
 * The interim forms a task finishes: the ids its plan attempt gave it, joined with the design that
 * plan was made from. Always from the ledger, never from a build's input or outcome.
 */
export async function taskInterimForms(db: Db, task: Pick<TaskRow, "workItemId" | "taskId" | "planAttemptId">): Promise<InterimForm[]> {
  const planned = (await listAttempts(db, task.workItemId)).find((attempt) => attempt.id === task.planAttemptId);
  const ids = PlanResult.parse(planned?.result).tasks.find((entry) => entry.id === task.taskId)?.finishes ?? [];
  if (ids.length === 0) return [];
  return (await latestInterimForms(db, task.workItemId, task.planAttemptId)).filter((form) => ids.includes(form.id));
}

/**
 * The contract files `role` may write to finish `forms`: none for any role but the implementer. A
 * form grants its file only if that is a contract file of the target's and exists at the base commit.
 */
export async function grantedContractFiles(role: string, forms: readonly InterimForm[], contracts: string, existsAtBase: (file: string) => Promise<boolean>): Promise<string[]> {
  if (role !== "implementer") return [];
  const granted: string[] = [];
  for (const { file } of forms) if (isContractFile(file, contracts) && (await existsAtBase(file))) granted.push(file);
  return granted;
}
