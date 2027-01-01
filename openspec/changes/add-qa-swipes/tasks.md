# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

**Where:** branch `add-qa-swipes`, worktree `/mnt/storage/private/projects/ceh-worktrees/add-qa-swipes`, from `master` at `bc5912c`. Merge `master` first if it has moved.

**Read first:** `CLAUDE.md`, this change's `proposal.md`, `design.md` and `specs/`, ADR 0019, then `factory/worker/src/qa.ts` and `factory/roles/qa-explorer.md` in full.

**How it is built:**
- Each task's tests are written first and fail for the right reason before the code is changed.
- Tests are named after the scenario they prove.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.

## 1. The browser

- [x] 1.1 Add a page to the fixture site (`factory/worker/test/qa-fixture/site.ts`) that shows the pointer and touch events it got and holds a card that follows the pointer and a list that scrolls. Drive it on both viewports in `probe.ts`. Then add `factory/worker/src/qa-touch.ts`, and `capabilities` and `mobile`'s `initPage` to `serverConfig` (design, decisions 1 and 2). Verify with `qa.test.ts` for the configs, and `qa-image.docker.test.ts` against a freshly built QA image. Scenarios:
  - Desktop drag goes an exact distance
  - Drag is held while the page is read
  - Mobile drag is a touch
  - Finger scrolls the page's content
  - Second press cancels the touch
  - Touch left down does not spoil the next page

## 2. The report and the acceptance comment

- [x] 2.1 Add `missing-tool` to `QA_SKIP_REASONS`, its text to `SKIP_CELL`, and its rule to `settleSkips` (decision 5). Verify with `qa.test.ts` in `factory/artifacts`, `qa-progress.test.ts` and `qa-comment.test.ts`; the existing tests of the two requirements that change still pass. Scenarios:
  - Missing tool is not tried again
  - Missing tool on one viewport only is tried again
  - First skip is tried again
  - Second skip is accepted and named
  - Report with a verdict is refused
  - Skip without a reason does not count
  - Pass with a skip reason stays open
- [x] 2.2 Add the warning to the acceptance comment (decision 6), above `acceptanceInstruction`. Verify with the acceptance tests. Scenarios:
  - Acceptance comment warns of untried swipes
  - Acceptance comment without a missing tool has no warning

## 3. The explorer

- [x] 3.1 Allow the four tools on both servers in `qa-explorer.yaml`, and update the tool lists in `qa-explorer.test.ts` and `qa-browser-tools.live.test.ts` (decision 1). Scenario:
  - QA explorer has the pointer tools
- [x] 3.2 Change `qa-explorer.md`: how to drag, `missing-tool` among the skip reasons, and `blocked` (decisions 4 and 5). Verify with `qa-explorer.test.ts`, and by reading the whole prompt once for sentences that contradict it, such as "one of the four reasons below" and the list of tools in step 2. Scenarios:
  - QA explorer knows how to swipe
  - QA explorer does not swap a swipe for a button
  - QA explorer knows how to interrupt a touch
  - QA explorer knows a missing tool
  - Server error is no missing tool
  - QA explorer knows unchecked from skipped

## 4. Documents and the whole change

- [x] 4.1 Amend ADR 0019, and `CLAUDE.md` under "Then QA": the pointer tools, `missing-tool`, and what to do when the acceptance comment warns of it.
- [x] 4.2 Run `pnpm check`, `pnpm gates coverage --change add-qa-swipes --tests factory` and the QA image's docker tests. With the owner's agreement, since they cost model budget, run `qa-browser-tools.live.test.ts` and `qa.live.test.ts`. Record the results here.
  - 1 January 2027: `pnpm check`'s four gates pass (2521 unit tests), and so does the coverage gate. `qa-image.docker.test.ts` passes on a freshly built QA image (19 tests). The change was also archived in a temporary copy, and `openspec validate --specs --strict` passes there.
  - A drag in one call is as quick as a flick, so the fixture's list scrolled about 1,200px for a 150px drag. The prompt and ADR 0019 say so.
  - 1 January 2027, with the owner's agreement, on a fresh image of `f66cb05` and in `subscription` mode: `qa-browser-tools.live.test.ts` passes (2 tests, estimated $0.01). Both servers offer the four position tools, and the unapproved calls were denied. `qa.live.test.ts` passes (1 test, 15 turns, estimated $0.28). Neither session drags anything; the proof run is the first that does.

## 5. Deploy and proof

- [x] 5.1 If `vocab` #74 is still running or paused, ask the owner to send `/abort` on it. Then ask for the deploy: `infra:diff`, then `infra:deploy`, with no execution running or paused. Verify that the diff shows new images and nothing else. Record the commit and the time here.
  - Deployed from `6d35b44` on 1 January 2027 at 17:28 CET, with no execution running or paused. The diff showed new images and, from `fix-revise-updates-spec`, the state machine's `revise` entry to Triage, which this change's task did not foresee; the owner agreed to it.
- [x] 5.2 Ask the owner to send `/resume` on #74, or take the next `vocab` issue with a drag if #74 is released by then. Follow its QA run, and fill in `design.md`, "Proof run".
  - `design.md`, "Proof run", is filled in from #74's QA run of 1 January 2027.

## Workflow follow-up

- Archive this change after 5.2 (`pnpm exec openspec archive add-qa-swipes --yes`).
