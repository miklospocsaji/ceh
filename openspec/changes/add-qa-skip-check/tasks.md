# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

How it is built:
- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first. So is every use of the QA login.
- Tests that name a scenario this change removes are renamed or deleted with the code they test.

## 1. The target

- [x] 1.1 Write failing tests, then `qa.browserTests`, `qa.timezone` and `qa.files[].fixture` in `factory/target/src/target.ts`, with the glob match for browser tests, `vocab`'s values and the test target's (design, decision 12). Amend ADR 0014. Verify with `factory/target/test/target.test.ts`. Scenarios:
  - vocab's browser tests load
  - Browser test path outside the test directories is refused
  - vocab's time zone loads
  - Unknown time zone is refused
- [x] 1.2 Write failing tests, then `targets/vocab/qa-files/make.ts`, the two files it makes and their entries in `target.yaml` (design, decision 13). Verify that both open with `node:sqlite`, hold no name or address of a person, and that the image tests still find no `vocab.db`. Scenarios:
  - vocab's QA files load
  - QA file with a path is refused
  - Missing QA file is refused
  - QA file has a lookup without a sentence
  - QA file adds one lookup

## 2. The plan and the run's state

- [x] 2.1 Write failing tests, then `scenarioTests` in `factory/gates/src/coverage.ts` (design, decision 1), with an escaped apostrophe, a title that starts another, and a title in two files. Verify with `factory/gates/test/coverage.test.ts`, whose existing tests stay unchanged. Scenario:
  - Test names match exact titles
- [x] 2.2 Write failing tests, then the schemas in `factory/artifacts/src/qa.ts`: `QaReport` without a verdict and with shapes only, `QaInput` with `batch` and `progress`, and `QaRunReport` (design, decisions 2, 3 and 9). Verify with `factory/artifacts/test/qa.test.ts`. Scenario:
  - Report with a verdict is refused
- [x] 2.3 Write failing tests, then a new `factory/orchestrator/src/qa-plan.ts`: pure functions that parse scenarios in full from the delta specs, pack batches and build the first `progress` (design, decision 5). Verify with requirements of 6, 8, 7, 4 and 8 scenarios, and of 23. Scenarios:
  - Large change is split into batches
  - Scenario with a browser test is checked in the browser
  - Scenario with only API tests is covered by tests
  - Scenario no test names is checked in the browser
- [x] 2.4 Write failing tests, then how `advance` judges a report and merges it, in a new `factory/orchestrator/src/qa-progress.ts` (design, decisions 4, 8 and 9). It is pure: the screenshots' problems are passed in. Scenarios:
  - Check left out of a report stays open
  - Pass without a note stays open
  - Unchecked scenario stays open
  - Skip without a reason does not count
  - Pass with a skip reason stays open
  - Later failure replaces a pass
  - First skip is tried again
  - Scenario checked on one viewport only is refused
  - Phone-only scenario is skipped on desktop
- [x] 2.5 Write failing tests, then what comes next and how a run ends, in the same file (design, decisions 6 and 7). Scenarios:
  - Open check waits for the other batches
  - QA stopped on its turn cap splits its batch
  - Progress resets the failures in a row
  - Run with every check settled is clean

## 3. The session

- [x] 3.1 Write failing tests, then the batch, the notes, the turn cap, the time zone and the fixtures in `renderQaPrompt` (design, decision 11). Include a spec text that tries to close its fence. Verify with `factory/roles/test/prompt.test.ts`. Scenarios:
  - QA prompt holds each scenario's steps
  - QA prompt holds the earlier note
  - QA prompt names the turn cap
  - QA prompt names the fixture a file copies
- [x] 3.2 Write failing tests, then `factory/roles/qa-explorer.md`: the batch as the whole task, the order, the note on a pass, the second try at a skip, no verdict, and no "work economically". Keep what `add-qa-files` and `add-release-checks` require of it. Verify with `factory/roles/test/qa-explorer.test.ts`. Scenario:
  - QA explorer knows a pass needs a note
- [x] 3.3 Write failing tests, then `factory/worker/src/qa.ts`: the new input, no `scenarios.json`, the time zone in `serverConfig`, and a passed outcome for an empty batch before the sign-in (design, decision 10). Verify with `factory/worker/test/qa.test.ts`. Scenarios:
  - QA input holds no diff
  - QA session is not told the tests
- [x] 3.4 Extend the fixture site and the probe with a page that shows a fixed time. Verify with `pnpm test:docker`. Scenarios:
  - Page reads the target's time zone
  - Mobile viewport has touch
- [x] 3.5 Write a failing test, then set `model: claude-opus-5-5` and `maxBudgetUsd: 5` in `factory/roles/qa-explorer.yaml`, with its comment saying why (design, decision 16). Verify with `factory/roles/test/config.test.ts` that the loaded role has that model, a budget of 5 and 100 turns.

## 4. CheckQA

- [x] 4.1 Write failing tests, then `startQa` on the plan, from a detached worktree at the reviewed head, and `openQaAttempt` with the batch, the progress and the `qa-progress` event. Verify with `factory/orchestrator/test/check-test.test.ts`. Scenarios:
  - Deployed change goes to QA
  - New deploy checks everything again
- [x] 4.2 Write failing tests, then CheckQA's recording on `advance`: the screenshots' check, the failure reason `no-progress`, and the run's report as the attempt's result. Cover a CheckQA that runs twice on the same attempt. Verify with `factory/orchestrator/test/check-qa.test.ts`. Scenarios:
  - Pass with a screenshot that is not an image stays open
  - Report on an unknown scenario is refused whole
  - Session that settles nothing is a failed attempt
  - Settled checks are not checked again
  - Result holds the earlier sessions' checks
  - QA attempt is recorded with its cost
- [x] 4.3 Write failing tests, then CheckQA's routing: the next session, the verdict, the limits, and the escalation with its open checks. Scenarios:
  - Small change takes one session
  - Failure waits for the other batches
  - Fully blocked session ends the run
  - Major finding makes the run an issue
  - Failure counts when a limit ends the run
  - Session limit escalates with the open checks
  - Third failed QA session in a row escalates
  - Third turn cap in a row names the limit
  - QA report is classified with one label
- [x] 4.4 Write failing tests, then the report's comment for a whole run, its length limit, and the screenshots of several attempts (design, decision 15). Scenarios:
  - QA report is posted on the pull request
  - Repeated QA check posts the report once
  - Run of several sessions is posted once
  - Long QA report fits one comment
  - Only the report's screenshots are published
  - Screenshots of every session are published

## 5. What reads a QA run

- [x] 5.1 Write failing tests, then `lastQaRun`, used by the fix round in `step.ts`, `qaEscalation`, `qaReopener`, `/question` and the pull request's body (design, decision 3). Include a run whose last session failed, and a work item as #53's: attempts 1 to 5 in the old format, the last one failed. Verify with `qa-fix-round.test.ts`, `resume.test.ts` and `commands-qa.test.ts`. Scenario:
  - Work item with old QA reports is resumed
- [x] 5.2 Write failing tests, then the acceptance comment. Verify with `check-qa.test.ts`, where the comment is tested today, and `commands-acceptance.test.ts`. Scenarios:
  - API-only change goes to acceptance without a session
  - Second skip is accepted and named
  - Acceptance comment says what QA covered
  - Repeated acceptance comment is posted once
  - Acceptance comment says how to answer
- [x] 5.3 Write failing tests, then `/status` from the `qa-progress` event. Verify with `commands-qa.test.ts`. Scenarios:
  - Status names the QA run's progress
  - Status during QA

## 6. Gates and documents

- [x] 6.1 Amend ADR 0019. Update the brief (sections 3, 7 and 8: M4.5 is `add-release-checks`, this change and `add-test-defect-route`), the M4 document (sections 5 and 12; its QA role line names Opus 5.5, 100 turns and $5.00 a session) and `CLAUDE.md` (the QA paragraph, `target.yaml`'s fields, what an escalated QA run needs). Verify with `grep -rn "unchecked\|M4\.5\|3 attempts" docs CLAUDE.md`, each hit read.
- [x] 6.2 Run `pnpm gates coverage --change add-qa-skip-check --tests factory --tests infra`, `pnpm check` and `pnpm test:docker`. Verify that all three pass, and record the results here. The seven scenarios no task names (the five other `/status` ones, "Distribution serves only QA evidence" and "QA explorer cannot read outside its folders") keep their existing tests. `pnpm check` also validates `add-test-defect-route`, which has no deltas yet and fails strict validation: say so if it still does.
  - 21 December 2026: the coverage gate passes. `pnpm check`, run as its parts at the same time, passes typecheck, lint and all 2,001 unit tests; `add-test-defect-route` still fails strict validation for want of deltas, and everything else validates. `pnpm test:docker`, run by file, passes its 26 tests.
- [x] 6.3 Update `qa.live.test.ts` and its harness to the new input, with a batch of two scenarios, one of which needs a WHEN that its title does not tell. Run it on Opus, and verify that the scenario passes and that `advance` accepts the report. Record its turns and cost here.
  - 21 December 2026: passed twice, in subscription mode, with a cap of 30 turns and $1.50. Both scenarios passed on both viewports, and `advance` settled all 4 checks as `clean`. The second run took 14 turns, about 20 seconds and an estimated $0.13 on `claude-opus-5-5`. The first run's figures were not shown: Vitest hides the output of a passing test when an agent runs it.

## 7. Proof

- [x] 7.1 With the owner's consent to use the QA login, run #53's first batch in the local QA image against `test`. First check that the smoke URL still answers with commit `019d21dbd7e2a885546c76b665f52f8cbafe07f1`. Verify that the session, on Opus, settles most of its 20 checks within the turn cap and the $5.00 budget. Record the checks, turns and cost in `design.md` (decisions 5 and 16), and change the batch size if they say so.
  - 21 December 2026: all 20 checks settled, in 65 responses (95 turns as the SDK reports them) and an estimated $1.42. The screenshots were compared with each scenario's THEN and agree. The session deleted the three trajectories it created. The batch size stays 10.
- [x] 7.2 Run `pnpm infra:diff` with the owner, with nothing running or paused, then deploy once the owner confirms. Verify that the diff shows new images only.
  - 21 December 2026: the diff showed new images only, in the 8 task definitions. Deployed at 18:15 CET from `acb074c`, with nothing running or paused. All 8 live task definitions hold the images of the diff.
- [x] 7.3 After the owner's `/resume` on `vocab` #53, follow its QA run. Verify that it ends in acceptance or in a fix round on a real defect, and that the acceptance comment's counts match the report. Look at the nine scenarios the proposal says no session has passed. Record the sessions, turns and cost in `design.md`.
  - 21 December 2026: the run ended `clean` and awaits acceptance. 31 of 33 browser scenarios were checked, in 6 sessions and an estimated $7.59, and the acceptance comment's counts match the report. Eight of the nine scenarios passed; the ninth was skipped twice for want of test data. See `design.md`, "Proof run".

## Workflow follow-up

- Archive `add-release-checks` first, once #53's production deploy closes its task 4.3, then this change.
