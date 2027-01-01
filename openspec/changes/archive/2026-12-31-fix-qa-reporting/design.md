# Design

## Context

- `statusReply` (`commands/replies.ts`) prints `work_items.qa_rounds`, which counts the QA reports labelled `bug`. The third one escalates, so the count can be 3 with a limit of 2.
- `publish` (`check-qa.ts`) copies every screenshot that a settled check names to the public `qa-evidence/` prefix, and returns their URLs by attempt, viewport and file name. `reportBody` (`qa-comment.ts`) shows each check's screenshots that have a URL: first those of the checks that did not pass, then those of passes. A settled skip counts among the first.
- An open check's screenshots are never published today, and that stays so.

## Goals / Non-Goals

**Goals:** the owner can tell from one line of `/status` whether QA ran and how it ended, and the first images in a QA report are those of failed and blocked checks.

**Non-Goals:** a new order or layout for the report, or new figures in `/status`.

## Decisions

1. **The verdict comes first, as "last verdict", not "finished".** While a second QA run is going on, the verdict shown is the previous run's, so "finished" would be wrong. The run in progress keeps its own line, "QA run: 41 of 66 checks settled, session 3".
2. **"QA fix rounds used" replaces "QA rounds".** It is the spec's own term ("at most 2 QA fix rounds"), and "used" says that 0 is good.
3. **The reply shows at most the limit.** `statusReply` prints the lower of the count and the limit. The stored count stays as it is, since the escalation depends on it. Alternative: keep "3 of 2", which is wrong under the new name, as the third report starts no fix round.
4. **A skipped check's screenshots are left out of both the publishing and the comment, by one shared function.** It returns a check's screenshots if the check is settled and not `skipped`, and none otherwise.
   - Filtering only the comment would leave images on a public address that nothing links to.
   - Filtering only `publish` is not enough: a skipped and a passed check may name the same file, and the skip would then show the pass's image. The same goes for a CheckQA that repeats with a `published.json` written before this change.
5. **Every skip reason is treated alike.** A skip settles nothing about the app, whatever its reason, and its note must say why. Alternative: keep the images of `cannot-arrange` and `missing-file`. Their notes already have to name what was tried or what is missing.

No decision here needs an ADR: ADR 0019 stands, with fewer files published.

## Risks / Trade-offs

- [A skip was wrong, and only its screenshot shows it] → The note is still in the report, and the session's files stay under `qa/<change-id>/<n>/output/` in the artifact bucket until they expire.
- [Someone reads the old wording out of `/status` by program] → Nothing in the repository does but the tests; the reply is for the owner.

## Migration Plan

It ships with the next image deploy and changes no data, so rolling back means deploying the earlier commit.

**Deploy from a branch that holds all of `master`.** The stack is one, so a deploy from an older base takes back what was merged since. This change was written before `upgrade-role-models` (with `add-interim-contracts`), which the stack already ran, reached `master`. That branch was merged on 25 December 2026 (pull request #13), and this branch was brought up to `master` at `cd8e2c8` on 29 December 2026, so nothing blocks the deploy any more.
