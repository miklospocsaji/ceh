# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

**Where:** branch `fix-revise-updates-spec`, worktree `/mnt/storage/private/projects/ceh-worktrees/fix-revise-updates-spec`, from `master` at `bc5912c`. Merge `master` first if it has moved.

**Read first:** `CLAUDE.md`, this change's `proposal.md`, `design.md` and `specs/`, ADR 0017 and ADR 0020, then `factory/orchestrator/src/triage.ts`, `resume.ts` and `resumeTarget` in `intake.ts`. For task 1.4, read `factory/roles/planner.md` and `factory/roles/test-author.md` in full.

**How it is built:**
- Each task's tests are written first and fail for the right reason before the code is changed.
- Tests are named after the scenario they prove.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.

## 1. The roles

- [x] 1.1 Let a target name documents under `writable.proposal-author`, with the loader's checks, and list `docs/design-system.md` for `vocab` (design, decision 2). Verify with the tests of `factory/target`. Scenarios:
  - vocab's design system can be corrected
  - Wildcard document is refused
- [x] 1.2 Add the result schema `spec-revision-result`, and the proposal author's acceptance mode with its overlay and prompt, beside `reviewer-modes.ts` (decisions 1 to 4). Verify with `proposal-author.test.ts` and `prompt.test.ts`. Scenarios:
  - Revision mode has its own paths
  - First proposal cannot write the target's documents
  - Revision prompt keeps examples consistent
  - Revision prompt settles a missing value
- [x] 1.3 Change `reviewer.md` and `overlays/revise.md`: the owner's revisions, the target's documents and the open findings (decisions 5 and 6). Read both once in full for sentences that contradict it, such as the `blocker` for a path outside the build roles'. Verify with the reviewer's prompt tests. Scenarios:
  - Reviewer is told not to undo a revision
  - Owner revision reaches the reviewer as feedback
- [x] 1.4 Change `planner.md` (a rule under step 2, and `tests` under "What you return") and `test-author.md` (a rule in "How to work", and step 6's sentence on tests of another task), on tests that a task breaks (decisions 9 to 12). Read `test-author.md` once in full for sentences that contradict it, "If your tests came back" and "In a fix round" included. Verify with `build-roles.test.ts`. Scenarios:
  - Planner is told to look for broken tests
  - Planner is told never to plan a failing test of another task
  - Test author is told to keep other tests passing
  - Test author is told to take out tests of removed behaviour

## 2. Triage and Review

- [x] 2.1 Revise the specs as Triage's first step: the session, the worker's checks, the commit, the retries and the escalation (decisions 1, 3, 4 and 8). Verify with `triage.test.ts`. Scenarios:
  - Owner's new limit reaches the spec
  - Revision within the specs changes no document
  - Triage that died after its commit goes on
  - Renamed scenario is refused
  - Ticked task cannot be changed
  - Third failed spec revision escalates
- [x] 2.2 Map on the revised specs: the open findings, the takeover of unfinished tasks, the round counts, the issue comment, and the budget check of `/revise` (decisions 4, 6 and 8). Verify with `triage.test.ts`, `step.test.ts` and `commands-acceptance.test.ts`. Scenarios:
  - Open findings reach the mapping
  - Stale finding does not reach the builders
  - Comment says what the specs now say
  - Comment names what has no scenario
  - Owner revision reopens the tasks the reviewer names
  - Revised change is accepted again
  - Owner revision is never classified
  - Owner revision resets the round counts
  - Sixth acceptance revision is refused
- [x] 2.3 Add `revisions.md` to Review's input folder (decision 5). Verify with `review-input.test.ts`. Scenarios:
  - Review gets the owner's revisions
  - Review without a revision has no such file

## 3. Resume

- [x] 3.1 Add the entry `revise` to `entries.ts`, `resumeTarget`, the state machine and the `/resume` reply (decision 7). Cover #74's exact history in a test: mapped once, sent back by Review, aborted in `build` with two tasks pending. Verify with `resume.test.ts`, `commands-resume.test.ts` and `state-machine.test.ts`. Scenarios:
  - Revision from before the specs could change is finished
  - Finished revision resumes in the build
  - Escalated revision is tried again

## 4. Documents and the whole change

- [x] 4.1 Amend ADR 0014, ADR 0017 and ADR 0020, and `CLAUDE.md`: `/revise` at acceptance, where `/resume` enters, and tests that a task breaks, beside the sentence on a partly built task.
- [x] 4.2 Run `pnpm check` and `pnpm gates coverage --change fix-revise-updates-spec --tests factory`. With the owner's agreement, since it costs model budget, add and run a live test of the revision session on a small change whose limit the owner moves. Record the results here.
  - **Gates, 1 January 2027:** typecheck, lint, spec validation and the coverage gate pass, and so do all unit tests (2500 in 108 files).
  - **Live test** (`factory/orchestrator/test/revise-specs.live.test.ts`), one session, run before the review fixes below: passed in 23 turns and 26 s, $0.22 estimated. It moved 80px to 120px in all five documents, with the examples on both sides of the limit, in one commit. It left an unrelated 80px alone, and named the wish that no scenario covers and a stale ADR. A comment that names no value was not tried.
  - **Turn cap:** the session used 23 of the proposal author's 30 turns on a very small change, and a turn cap escalates at once.
  - **Independent review** against all 32 scenarios: no blocker or major finding. Fixed: a `/resume` text lost when another followed before Triage ran, a repeated or moved scenario, an emptied document, two unusual `tasks.md` labels, and the escalation comment that did not name the revised specs. Left for the owner: Review is not told of tests that accept two forms, and a new value in a `/resume` after the mapping does not reach the specs.
- [x] 4.3 Add the owner's answers after the review (decision 14): the revision mode's own limits in `overlays/revise-specs.yaml`, a sentence in `reviewer.md` on tests that accept two forms, and the `/resume` reply once a revision is mapped. Update ADR 0017, ADR 0020 and `CLAUDE.md`. Verify with `proposal-author.test.ts`, `build-roles.test.ts`, `commands-resume.test.ts` and the `/status` tests. Scenarios:
  - Revision mode has its own limits
  - Reviewer is told about tests that accept two forms
  - New value after the mapping is pointed to the next revise
  - **Gates after it, 1 January 2027:** typecheck, lint, spec validation, the coverage gate and all 2507 unit tests pass. The live test was not run again.

## 5. Deploy and proof

- [x] 5.1 Ask the owner for the deploy, together with `add-qa-swipes` if it is ready: `infra:diff`, then `infra:deploy`, with no execution running or paused. Verify that the diff shows new images and the state machine, and nothing else. Record the commit and the time here.
  - Deployed from `6d35b44` on 1 January 2027 at 17:28 CET, with no execution running or paused. Together with `add-qa-swipes`. The diff showed new images and the state machine, and nothing else.
- [x] 5.2 Ask the owner to send `/resume` with the distance on `vocab` #74, follow it to acceptance, and fill in the first table of `design.md`, "Proof run".
  - #74 reached acceptance with 120px on 1 January 2027; the first table is filled in. The second waits for a fitting issue.

## Workflow follow-up

- The second table of the proof run waits for a fitting `vocab` issue and doesn't hold up the archive.
- Archive this change after 5.2 (`pnpm exec openspec archive fix-revise-updates-spec --yes`).
