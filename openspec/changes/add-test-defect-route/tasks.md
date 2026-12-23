# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

**Read first,** in this order:
1. `CLAUDE.md`, and this change's `proposal.md`, `design.md` and `specs/`.
2. `docs/adr/0017-review-and-fix-rounds.md` and `docs/adr/0016-resuming-work-items.md`.
3. `factory/orchestrator/src/step.ts`, from its header comment on, with `build-io.ts`, `evidence.ts` and `resume.ts` beside it. Then `factory/worker/src/build.ts`.
4. The tests to copy from, in `factory/orchestrator/test/`: `step.test.ts`, `review-fix.test.ts` and `resume.test.ts`, with their helpers `build-harness.ts`, `fake-build-runner.ts` and `review-fixture.ts`.

**How it is built:**
- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.
- Scenarios carried unchanged inside MODIFIED requirements keep their existing tests. They are listed under 6.1.
- A file named without a folder is in the package its task is about: `factory/orchestrator/` for Step, `factory/worker/` for the build container. Its tests are in that package's `test/`.

**Commands:**
- Once per checkout: Node 24 and `pnpm install`.
- Unit tests need the local ledger. Run `pnpm db:up`, then `export FACTORY_DATABASE_URL=postgres://factory:factory@localhost:54329/factory`. One file: `pnpm test <path>`.
- Live tests read `ANTHROPIC_API_KEY` from the git-ignored `.env.local`, which the owner fills in and a new worktree does not have. They run in `api-key` mode, so they cost real money. One file: `pnpm test:live <path> --reporter=default --silent=false`, which prints the cost.
- `pnpm test:docker` and `build-e2e.live.test.ts` need Docker. The second also clones `vocab` from GitHub.

**In parallel with `fix-qa-run-gaps`:**
- Groups 1 to 5 need nothing from it. They can be built at the same time, on a branch and worktree of their own, from the commit that holds both changes' artifacts.
- Before group 6, `fix-qa-run-gaps` is merged, deployed and archived. Then its code, specs and documents are merged into this branch, and `pnpm check` runs again. The one code file both change is `factory/orchestrator/src/check-qa.ts`, with its test `check-qa.test.ts`.
- Both use one local ledger. Each test file makes a schema of its own, so both may run tests at once. Run `pnpm db:up` in one worktree only: Compose names its project after the folder, so a second one would try to take port 54329 again.
- The Docker and live tests give their images a random tag, so they do not overwrite each other's. Run them one worktree at a time all the same: two at once load the machine, and a test with a time limit may fail.

## 1. The red gate

- [x] 1.1 Write failing tests, then `timedOut` in `factory/gates/src/vitest-report.ts` (design, decision 12). Add a fixture folder `factory/gates/test/fixtures/report-timeouts` that sets a short limit in its tests: a test, a `beforeEach`, an `aroundEach`, an `afterEach` after a failed assertion, an app's own "timed out" error, and a synchronous wait before a thrown error. Leave the folder `report` as it is, since its test counts the files. Name the new folder in `factory/gates/test/fixtures/README.md`. Verify with `factory/gates/test/vitest-report.test.ts`, on a report of the pinned Vitest, that only the first three are timeouts.
- [x] 1.2 Write failing tests, then the timeout rule in `redCheck` (`factory/gates/src/run.ts`), in both forms, with `timeout` as a `problem` in `factory/artifacts/src/gates-result.ts`. Verify with `factory/gates/test/run.test.ts` and `factory/artifacts/test/gates-result.test.ts`. Scenarios:
  - A test that only times out fails the red gate
  - A hook that times out fails the red gate
  - A timeout beside a real failure passes the red gate
  - Fix-round test that only times out fails the red gate

## 2. The label and the prompts

- [x] 2.1 Write failing tests, then `test-defect` in `ClassificationResult` (`factory/artifacts/src/role-results.ts`), the shared `gateLabelOnly`, and its use in `review.ts`, `check-qa.ts` and `check-test.ts` under `factory/orchestrator/src/` (design, decision 11). Add the line that it does not fit to `classify-review.md`, `classify-qa.md` and `classify-deploy.md` in `factory/roles/overlays/`. Until task 4.2, Step treats the label as `bug`. Verify with `factory/artifacts/test/role-results.test.ts`, `factory/roles/test/classifier.test.ts`, and `review.test.ts`, `check-qa.test.ts` and `check-test.test.ts` in `factory/orchestrator/test/`. Scenarios:
  - Test defect on a review counts as a bug
  - Test defect on a QA report counts as a bug
  - Test defect on a deploy goes to the owner
- [x] 2.2 Write failing tests, then `factory/roles/failure-classifier.md` and the gate mode of `renderClassifierPrompt` in `factory/roles/src/classifier.ts`: the notes, and an optional part that says what ran again (a re-run with the repeated items, or a check on corrected tests with the test author's notes). Include notes that try to close their fence. Verify with `factory/roles/test/classifier.test.ts`. Scenarios:
  - Classifier knows a wrong test from wrong code
  - Implementer's notes are data to the classifier
  - Classifier is told the failure repeated
  - Classifier sees the test author's answer
- [x] 2.3 Write failing tests, then `factory/roles/implementer.md` and `factory/roles/test-author.md` (design, decision 14). Keep what earlier changes require of them. Verify with `factory/roles/test/build-roles.test.ts`. Scenarios:
  - Implementer is told to report a wrong test
  - Test author is told to keep tests fast
- [x] 2.4 Write failing tests, then `returned` in `renderTaskPrompt` (`factory/roles/src/prompt.ts`), as a section of its own with three fences (design, decision 3). Verify with `factory/roles/test/prompt.test.ts`. Scenarios:
  - Returned test author sees what failed
  - Instructions in a returned patch are data
  - Retried returned test author sees both failures

## 3. The build container

- [x] 3.1 Write failing tests, then `returned` in `BuildInput` and in the session's prompt, and when `acceptBuilt` is asked for, in `factory/worker/src/build.ts` (design, decision 6). Verify with `factory/worker/test/build.test.ts`, with the real gates' refusal in `factory/gates/test/run.test.ts`. Scenarios:
  - Weakened test is refused
  - Returned task with an empty patch may be built already
- [x] 3.2 Write failing tests, then the reason `patch-conflict` in `BUILD_FAILURE_REASONS` (`factory/artifacts/src/role-results.ts`) and in the ledger's `FailureReason` (`factory/ledger/src/queries.ts`), and a failed outcome with that reason and no gates when a gates-only patch does not apply (design, decision 4). Verify with `factory/worker/test/build.test.ts` that the clone is unchanged and the exit code is 0, and with `factory/artifacts/test/role-results.test.ts`. The scenario is finished in task 4.3:
  - Patch that no longer applies goes to the implementer
- [x] 3.3 Write failing tests, then `redact` over the role's result before `outcome.json` is written (design, decision 13). Verify with `factory/worker/test/build.test.ts`. Scenario:
  - Notes never hold the model credential

## 4. The route in Step

- [x] 4.1 Move `replay`, `evidenceOf`, `History` and the limits from `step.ts` to a new `factory/orchestrator/src/build-history.ts`, with no change in behaviour. Extend `factory/orchestrator/test/fake-build-runner.ts`: a failed step may have notes, as the real container writes its `roleResult`, and a gates-only patch that does not apply ends as `patch-conflict`. Verify that the tests of `step`, `contract-task`, `review-fix`, `qa-fix-round`, `resume` and `design-flaw` pass unchanged.
- [x] 4.2 Write failing tests, then the return to the test author: `returns`, `returned`, the counts that start again, `cutStart` in `factory/orchestrator/src/evidence.ts`, and `returned` in the build input (design, decisions 1 to 3 and 8). Test the history's table in a new `factory/orchestrator/test/build-history.test.ts`, and Step in a new `test-defect.test.ts`. Scenarios:
  - Test defect goes to the test author
  - Test defect on the last attempt does not escalate
  - Returned task in a fix round keeps its findings
  - Repeated step sends a task back once
  - Re-planned task forgets its return
- [x] 4.3 Write failing tests, then the check of the last patch: the mode `recheck` at the branch head, a `flaky` on it, `patch-conflict`, and the classifier's input for it with the test author's notes (design, decisions 4 and 5). Verify with `build-history.test.ts` and `test-defect.test.ts`. Scenarios:
  - Corrected test passes with the last patch
  - Last patch that fails again goes to the implementer
  - Patch that no longer applies goes to the implementer
  - Unchanged tests are checked again
  - Long notes and patches are cut
  - Attempts count again after a return
- [x] 4.4 Write failing tests, then the repeated failure: a pure function that compares two gates results, and its use when a re-run is recorded (design, decision 10). Cover tests, missing scenarios, a check that lists neither, and a file that does not load. Verify with `build-history.test.ts` and `test-defect.test.ts`. Scenarios:
  - Repeated timeout is not flaky
  - Repeated failure can be a test defect
  - Different failures do not repeat
- [x] 4.5 Write failing tests, then the limit of two returns, the notes and the number of returns in every escalation of `decide`, with a missing `outcome.json` too (design, decisions 8 and 15). Verify with `test-defect.test.ts`. Scenarios:
  - Third test defect escalates
  - Escalation quotes the implementer's notes
  - Escalation counts the returns
- [x] 4.6 Write failing tests, then resuming a return, and the guidance rule in `writeBuild` and `resumeGuidance` (`factory/orchestrator/src/resume.ts`) (design, decisions 8 and 9). Also cover an escalation on the third `infra` while the last patch waits. Verify with `factory/orchestrator/test/resume.test.ts`, whose existing guidance tests stay unchanged. Scenarios:
  - Resume after a third test defect starts with the test author
  - Aborted check of the last patch runs again
  - Guidance skips a gates-only run

## 5. Real sessions

- [x] 5.1 Extend `factory/roles/test/classifier.live.test.ts` with four gate results: #53's three failures, rebuilt from the proposal's "Why" (a repeated timeout in a fixture helper, a base-less `new URL()` in a mock, the same in an assertion), each with notes, and a plain wrong result whose notes blame the test. Expect `test-defect` three times, then `bug`. Each session is Haiku, capped at $0.10. Run it with the owner's consent. Record the labels, the turns and the cost here.
  - 23 December 2026, run twice, in `api-key` mode: all labels right both times. In the second run, whose output was kept: the repeated timeout `test-defect` ($0.0006), the mock `test-defect` ($0.0005), the assertion `test-defect` ($0.0005), the plain wrong result `bug` ($0.0005), each in 2 turns of 3. $0.0025 for the run, with the file's older session.
- [x] 5.2 Extend `factory/worker/test/build-e2e.live.test.ts` with a returned task (design, "Proof"): a seeded wrong mock committed on the branch, a right patch, the test author with `returned`, then the gates-only run on its commit. The file's task 1.1 is domain code with no `fetch`, so seed the defect in its test, `app/domain/test/lookup-counts.test.ts`: a helper that gets the words from `new URL("/lookups?word=the")`, with no base, beside a stub of `app/domain/src/lookup-counts.ts` that throws. The patch replaces the stub with a right `countLookups`. The file's helper `factoryBuild` takes neither `returned` nor `--patch` today: give it both. Start again from `base`: the first test has already pushed the finished task to the branch, and has used attempt 1 of both roles. Commit the test author's patch with `record`. The test author's budget is $2. Verify that the corrected test passes the red gate, that the patch then passes the green gates unchanged, and that the session wrote only tests. Run it with the owner's consent. Record the turns and the cost here.
  - 23 December 2026, in `api-key` mode, this test alone: passed. The test author took 5 turns and $0.0381 of its $2 (95 s with the red gate), dropped the wrong helper and kept both scenarios' assertions, and wrote only the test file. The seeded patch then passed all five green gates unchanged, with no session (94 s).

## 6. Gates and documents

- [x] 6.1 Run `pnpm gates coverage --change add-test-defect-route --tests factory`, `pnpm check` and `pnpm test:docker`. Verify that all three pass, and record the results here. The coverage gate also needs these scenarios, whose tests exist:
  - `run.test.ts`: Assertion failures pass the red gate, A test that cannot load fails the red gate, A passing new test fails the red gate, A broken existing test fails the red gate, Fix-round test that passes already passes the red gate, Fix-round red gate still refuses a test that cannot load, Task built by an earlier task passes on the green gates
  - `step.test.ts`: Spec ambiguity goes to the owner, Infrastructure failure waits and retries, Bug is retried with evidence, Three failed implementer attempts escalate, Flaky failure re-runs the gates only
  - `factory/roles/test/classifier.test.ts`: Instructions in gate output are data. `factory/ledger/test/classifier.test.ts`: Classifier labels a failed gate
  - 21 December 2026, before `fix-qa-run-gaps` was merged: the coverage gate passes, `pnpm check` passes (105 files, 2078 tests), and `pnpm test:docker` passes. All three run again once `fix-qa-run-gaps` is merged into this branch.
  - 23 December 2026, with `fix-qa-run-gaps` merged: all three pass again: the coverage gate, `pnpm check` (105 files, 2097 tests) and `pnpm test:docker` (4 files, 27 tests).
- [x] 6.2 Update the documents:
  - ADR 0017: a dated amendment (design, "ADRs"), and its status line. ADR 0016: one line on a resumed return and on guidance
  - The header comments of `step.ts`, `build.ts`, `build-io.ts` and `resume.ts`
  - `CLAUDE.md`, "Cloud runs": what a return is, the limit of two, what the owner sees in the escalation, and that a `/resume` after it starts with the test author, which may leave a test the owner corrected by hand as it is, after which the last patch is checked with no implementer session
  - The brief: section 3 (the failure loop's labels and the artifacts table), section 7 and section 8 (a dated decision)
  - The M4 document: section 12

  Verify with `grep -rn "flaky" docs CLAUDE.md factory --include=*.md`, each hit read.

## 7. The cloud

- [x] 7.1 The owner runs `AWS_PROFILE=ceh pnpm infra:diff -c budgetEmail=<address>` and then `pnpm infra:deploy` with the same variable and flag, with no execution running or paused. Verify that the diff shows new images only, and that every task definition of the stack is on its newest revision.
- [x] 7.2 Prove it on the next `vocab` issue with a seeded defect, as the owner decided on 21 December 2026 (design, "Proof"). Wait for a commit `test(<change-id>): tests for task <id>` on the change branch, for a task whose tests hold a mock. Comment `/abort`, push a commit that breaks the mock, and comment `/resume`. Confirm the push and each comment with the owner when it is made. If a real defect came first, use that and seed nothing. Verify in the artifact bucket and on the branch:
  - the label `test-defect`, one test-author build with `returned`, then a gates-only build of the last patch
  - the corrected test in a commit of its own, and the task's tick with the patch
  - no source change that only satisfies the wrong test

  Record the attempts and the cost in `design.md`, "Proof run".
- [ ] 7.3 Close M4.5: `CLAUDE.md`, the brief's section 7 and the M4 document's section 12 say that its four changes shipped and that M6 is next. Verify with `grep -rn "M4\.5" docs CLAUDE.md targets`, each hit read.

## Workflow follow-up

- Archive the change once task 7.3 is done.
