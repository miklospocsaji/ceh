/**
 * The question session at acceptance (add-acceptance-release, "Commands and resuming"): the
 * reviewer in question mode (the question overlay, Read, Grep and Glob only, the limits of
 * `overlays/question.yaml`), in a worktree at the branch head, with Review's input folder written
 * beside it plus the QA run's verdict and report as `qa-report.json`. The folder is not uploaded: the question
 * attempt is recorded in the ledger, and its answer on the issue.
 */
import { listAttempts, type WorkItemRow } from "@ceh/factory-ledger";
import { questionRole, type Role } from "@ceh/factory-roles";
import { lastQaRun } from "./qa-run.ts";
import { removeReviewInput, writeReviewInput, type ReviewContext } from "./review.ts";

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
  const qa = lastQaRun(await listAttempts(ctx.db, item.id));
  // A run before the current deploy checked another commit than the one the owner tries.
  const input = await writeReviewInput(ctx, item, worktree, 0, { dir, ...(qa?.current === true ? { qaReport: { verdict: qa.verdict, ...qa.report } } : {}) });
  return { role: questionRole(reviewer), inputDir: input.dir, commit: input.commit, dispose: () => removeReviewInput(input.dir) };
}
