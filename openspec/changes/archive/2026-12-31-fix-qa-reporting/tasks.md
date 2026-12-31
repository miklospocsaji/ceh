# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory. Tests are written before the code they prove. Run `pnpm db:up` first.

## 1. `/status`

- [x] 1.1 Write the tests in `factory/orchestrator/test/commands-qa.test.ts`: the new "Status after a first clean QA run" and "Status after the QA round limit", "Status before the first QA report" in place of the untitled "names no QA verdict before the first report", and the new wording in "Status during QA" and "Status names the QA run's progress". Change the old wording in the other tests that quote it (`grep -rnE "last QA verdict|of 2 QA rounds" factory --include=*.test.ts`), such as "3 of 2 QA rounds" in `qa-fix-round.test.ts`, "Work item with old QA reports is resumed". Verify that they fail on the wording alone.
- [x] 1.2 Change the QA line of `statusReply` in `factory/orchestrator/src/commands/replies.ts` (design, decisions 1 to 3), and the comment on its figures. Verify that 1.1's tests pass, and that `grep -rn "of 2 QA rounds" factory --include=*.ts` finds nothing.
- [x] 1.3 Update what `CLAUDE.md` (the QA paragraph's `/status` line) and `docs/m4-review-preview-qa-release.md` (the paragraph on `/status`) say about QA rounds in `/status`. Verify by reading each hit of `grep -n "QA rounds" CLAUDE.md docs/m4-review-preview-qa-release.md`: those on the limit itself stay.

## 2. Screenshots of skipped checks

- [x] 2.1 Write the tests "Skipped check shows no screenshot" and "Screenshots of a skipped check are not published" in `factory/orchestrator/test/check-qa.test.ts`. In `qa-comment.test.ts`, add one where a skipped and a passed check share a URL: the image is shown once, with the pass. Verify that all three fail because the skip's images are published or shown.
- [x] 2.2 Add the shared function of design decision 4 and use it in `publish` (`check-qa.ts`) and `reportBody` (`qa-comment.ts`). Update their doc comments. Verify that 2.1's tests pass, and with them "Only the report's screenshots are published", "Screenshots of every session are published" and "QA report is posted on the pull request", unchanged.
- [x] 2.3 Say that skipped checks' screenshots are not published in `CLAUDE.md` ("When the run ends") and in `docs/m4-review-preview-qa-release.md` ("The report on the pull request"). Verify that both say where the files stay: the artifact bucket.

## 3. Integration and deploy

- [x] 3.1 Run `pnpm check`, `pnpm gates coverage --change fix-qa-reporting --tests factory`, and the check of the specs as archived, from the repository's root. Verify that all three pass, and record the results here. The last one is needed because `pnpm check` doesn't see a MODIFIED requirement of over 500 characters until the change is archived:

  ```
  T=$(mktemp -d) && cp -r openspec "$T/" && O="$PWD/node_modules/.bin/openspec" && (cd "$T" && "$O" archive fix-qa-reporting --yes && "$O" validate --specs --strict)
  ```

  Results, 31 December 2026, all three pass:
  - `pnpm check`: exit 0, 2370 tests in 107 files, and 4 of 4 OpenSpec items.
  - Coverage: passes with `--tests factory --tests infra`. With `--tests factory` alone it fails on "Distribution serves only QA evidence", an unchanged scenario of a modified requirement, whose test is in `infra/test`.
  - The specs as archived: 3 modified requirements, and 3 of 3 specs valid.

- [x] 3.2 Before the deploy, merge the latest `origin/master` into this branch and, if that brought anything in, run 3.1's commands again. Verify that `git merge-base --is-ancestor origin/master HEAD` succeeds after a `git fetch`, so that the deploy takes nothing back (design, "Migration Plan"). Done 31 December 2026: `origin/master` brought nothing in, and the check succeeded right before the deploy.
- [x] 3.3 Ask the owner for the deploy: `infra:diff`, then `infra:deploy`, with no execution running or paused. Verify that the diff shows new images and nothing else. Record the commit and the time here. Done 31 December 2026: the diff showed new images in 8 task definitions and nothing else, and no execution was running or paused. Deployed `35488be` from 15:21 to 15:24 (CET), `UPDATE_COMPLETE`.

## Workflow follow-up

- Archive the change after 3.3: `pnpm exec openspec archive fix-qa-reporting --yes`.
- On the next `vocab` issue, read `/status` and the QA report once each to see the new wording and the images.
