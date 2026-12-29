/**
 * The way to a fix once a change is archived on its branch (fix-spec-length-at-release, decision 6):
 * the archive commit is dropped, so the change has its active folder again, and the fix goes on the
 * accepted commit. Merge's comments and the refused `/resume` give the same commands.
 */
import { fence } from "./evidence.ts";

export interface ResetCommands {
  /** The change branch. */
  branch: string;
  /** The commit Review approved and the owner accepted. */
  accepted: string;
  /** The branch's head now, which the push must still find there. */
  head: string;
}

/** The commands, fenced; `fix` is the line between the reset and the push. */
export function resetCommands({ branch, accepted, head }: ResetCommands, fix = "# make the fix and commit it"): string {
  return fence([`git fetch origin && git switch -C ${branch} ${accepted}`, fix, `git push --force-with-lease=${branch}:${head} origin ${branch}`].join("\n"));
}

/** What a `/resume` does once the commands were run. */
export const AFTER_RESET = "Then reply `/resume`: the new head is reviewed, deployed to `test` and tested again before you accept it.";
