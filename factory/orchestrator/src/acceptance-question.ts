/**
 * The question session at acceptance (add-acceptance-release, "Commands and resuming"): the
 * reviewer in question mode (the question overlay, Read, Grep and Glob only, the limits of
 * `overlays/question.yaml`), in a worktree at the branch head, with Review's input folder written
 * beside it plus the last QA report as `qa-report.json`. The folder is not uploaded: the question
 * attempt is recorded in the ledger, and its answer on the issue.
 */
import { listAttempts, type Db, type WorkItemRow } from "@ceh/factory-ledger";
import { questionRole, type Role } from "@ceh/factory-roles";
import { QA, QA_ROLE } from "./qa-run.ts";
import { removeReviewInput, writeReviewInput, type ReviewContext } from "./review.ts";

/** The result of the work item's last accepted QA report; undefined before one. */
export async function lastQaReport(db: Db, workItemId: string): Promise<unknown> {
  const attempts = await listAttempts(db, workItemId);
  return attempts.filter((attempt) => attempt.state === QA && attempt.role === QA_ROLE && attempt.outcome === "succeeded").at(-1)?.result ?? undefined;
}

export interface AcceptanceQuestionSession {
  /** The reviewer in question mode. */
  role: Role;
  /** The input folder, read-only. */
  inputDir: string;
  /** The branch head the worktree is at. */
  commit: string;
  /** Removes the input folder. */
  dispose(): Promise<void>;
}

/** Writes the input folder at `dir` for a question at acceptance about the change in `worktree`. */
export async function acceptanceQuestionSession(
  ctx: Pick<ReviewContext, "db" | "forge" | "target" | "store" | "home">,
  item: WorkItemRow,
  reviewer: Role,
  worktree: string,
  dir: string,
): Promise<AcceptanceQuestionSession> {
  const qaReport = await lastQaReport(ctx.db, item.id);
  const input = await writeReviewInput(ctx, item, worktree, 0, { dir, ...(qaReport === undefined ? {} : { qaReport }) });
  return { role: questionRole(reviewer), inputDir: input.dir, commit: input.commit, dispose: () => removeReviewInput(input.dir) };
}
