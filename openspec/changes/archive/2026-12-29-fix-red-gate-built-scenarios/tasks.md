# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

**Where:** branch `fix-red-gate-built-scenarios`, worktree `/mnt/storage/private/projects/ceh-worktrees/fix-red-gate-built-scenarios`, from `master` at `cd8e2c8`. Merge `master` first if it has moved.

**Read first,** in this order:
1. `CLAUDE.md`, and this change's `proposal.md`, `design.md` and `specs/`.
2. `docs/adr/0017-review-and-fix-rounds.md`, with its amendments.
3. `factory/gates/src/run.ts`, `factory/worker/src/build.ts`, then `factory/orchestrator/src/build-history.ts` and `step.ts`.

**How it is built:**
- Each task's tests are written first and fail for the right reason before its code is written.
- Tests are named after the scenario they prove. Scenarios carried unchanged inside MODIFIED requirements keep their existing tests.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.
- Unit tests need `pnpm db:up` and `FACTORY_DATABASE_URL`.

## 1. The red gate

- [x] 1.1 Match tests to scenarios by their own title in `redCheck`, with one function for all its uses (design, decision 5). Verify with `factory/gates/test/run.test.ts`. Scenarios:
  - Longer title is another scenario's test
  - Case in brackets belongs to the scenario
  - Case in brackets of an unbuilt task does not fail the base gates
- [x] 1.2 Add `alreadyPassing` to `TestResult` and to the red `GateCheck` in `factory/artifacts` (decisions 2 and 3). Verify with the tests in `factory/artifacts/test/`, one of them a stored gates result without the field. Scenario:
  - Stored test results stay readable
- [x] 1.3 Accept declared tests in `redCheck`, need a failing one, and redact and cut the reasons (decision 3). Keep the existing "built already" tests green unchanged. Verify with `run.test.ts`. Scenarios:
  - A passing new test fails the red gate
  - Partly built task passes the red gate
  - Older test with the same scenario may be declared
  - Declaration covers only its own file
  - Declared test that fails is no harm
  - Declaring every test does not pass the red gate
  - Task without scenarios passes the red gate

## 2. The build container

- [x] 2.1 `factory-build` passes the session's declarations to the red gate, and for a returned task only those in `returned.alreadyPassing` (decision 4). The new input field is optional. Verify with `factory/worker/test/build.test.ts`. Scenarios:
  - Weakened test cannot be declared
  - Accepted case does not cover another case
  - Test accepted before the return may still pass
- [x] 2.2 Write `/.vitest/` into the clone's `.git/info/exclude` (decision 7). Verify with `build.test.ts`, on a real git clone. Scenario:
  - Vitest's report folder passes the diff check

## 3. What the roles are told

- [x] 3.1 Change `factory/roles/test-author.md`: the declarations, the search for existing tests, the naming of cases, step 6 ("Every new test must fail"), what the red gate checks, and "If your tests came back". Verify with `factory/roles/test/build-roles.test.ts`, and by reading the whole prompt once for sentences that contradict the new rule. Scenario:
  - Test author is told to declare what passes already
- [x] 3.2 Show the earlier failures in the task prompt (`renderTaskPrompt`'s retry section in `factory/roles/src/prompt.ts`, decision 6), and mention them under "On a retry" in `test-author.md` and `implementer.md`. Verify with `factory/roles/test/prompt.test.ts`. Scenarios:
  - Prompt shows every earlier failure
  - First retry shows one failure
  - Returned prompt lists the accepted tests
- [x] 3.3 Change `reviewer.md` (decision 8). Verify with the reviewer's prompt test in `factory/roles/test/`. Scenario:
  - Reviewer is told to check declared tests

## 4. Step and Review

- [x] 4.1 Keep the earlier failures in `replay`, and write them into the build input, cut to 4 KB each (decision 6). Verify with `factory/orchestrator/test/build-history.test.ts` and `step.test.ts`, and the resume tests. Scenarios:
  - Third attempt sees both failures
  - Resumed test author sees every failure
  - Settled failures are left out
  - Escalation quotes only the last failure
- [x] 4.2 Step puts the accepted tests into `returned.alreadyPassing` (decision 4). Verify with `factory/orchestrator/test/test-defect.test.ts`. Scenario:
  - Returned test author's input names the accepted tests
- [x] 4.3 Write `already-passing.json` into the reviewer's input folder, and into its `README.md` (decision 8). Verify with `factory/orchestrator/test/review-input.test.ts`. Scenario:
  - Reviewer sees the tests that passed already
  - Accepted tests outlast a fix round

## 5. Documents and the whole change

- [x] 5.1 Amend ADR 0017. Update `docs/brief.md` (section 3, the build loop) and `CLAUDE.md` (the sentence on a task whose tests all pass at once, and the build loop's retries). Verify that `grep -rniE "must fail|failing tests" docs/brief.md CLAUDE.md factory/roles/*.md` shows no line that still says every test of a task must fail.
- [x] 5.2 With the owner's yes, since it costs model budget, run `build-e2e.live.test.ts` (`pnpm test:live`) extended, or a test beside it, with a task of two scenarios of which one is built and tested already. Verify that the test author declares it, writes a failing test for the other, and leaves the older test unchanged. Record the result and cost here.
  - Result, 29 December 2026: `factory/worker/test/build-partly-built.live.test.ts` passed in 216 s, image build included. The test author declared the older test, left it unchanged and wrote a failing test for the other scenario. Its cost was not captured: Vitest hid the printed line of a passing test. The session's budget is $4.
- [x] 5.3 Run `pnpm check`, `pnpm gates coverage --change fix-red-gate-built-scenarios --tests factory` and `pnpm test:docker`. Verify that all three pass, and record the results here.
  - Result, 29 December 2026, uncommitted on `aa0c9ed`: typecheck, lint, 2339 unit tests and the spec validation pass (run as the parts of `pnpm check`), the coverage gate passes, and so do all 28 tests of `pnpm test:docker`.

## 6. Deploy and proof

- [x] 6.1 Ask the owner for the deploy: `infra:diff`, then `infra:deploy`, with no execution running or paused. Verify that the diff shows new images and nothing else. Record the commit and the time here.
  - Deployed 29 December 2026, 12:18 (Budapest), from `96fc9ca`, with no execution running or paused. The diff showed new images in the 8 task definitions and nothing else; the stack is `UPDATE_COMPLETE`.
- [x] 6.2 The owner comments the `/resume` of `design.md`, "Proof run", on `vocab` #69. Verify the points listed there for tasks 1.2 to 1.5 and Review, and fill in its results.

## Workflow follow-up

- Archive this change after 6.2 (`pnpm exec openspec archive fix-red-gate-built-scenarios --yes`).
- Then `ceh-utils/20261228-next-steps.md` is next. It needs #69 released first.
