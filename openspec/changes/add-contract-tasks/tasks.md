# Tasks

A fix found by `add-qa-explorer`'s proof run (`vocab` #46). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Unit tests run in `pnpm check`, after `pnpm db:up`, with the fake build runner, the real local ledger and local bare repositories.
- Each task's tests are written first and fail for the right reason before its code is written.
- Every deploy, AWS write and GitHub write is confirmed with the owner first.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests and are not listed below.

## 1. Contract tasks

- [x] 1.1 Write failing tests, then `isContractTask` and `buildGateMode` in `build-io.ts`, and the build container's gate mode in `build.ts` and the fake build runner. Verify with the scenario Contract task's tests run the green gates.
- [x] 1.2 Write failing tests, then Step: a contract task's builds are the test author's, in green mode with `coveredSoFar`; a passed one commits its tests with the tick and marks the task done; failures retry the test author up to 3 times; a reopened one starts with the test author. Verify with the scenarios Contract task is built by the test author alone, Failed contract task retries the test author, Reopened contract task is rebuilt by the test author and Contract task is ticked with its tests.
- [x] 1.3 Write failing tests, then the planner's and the test author's prompts. Verify with the scenarios Planner is told when a task has no source files and Test author is told its contract tests must pass.

## 2. Gates and the cloud

- [x] 2.1 Run `pnpm gates coverage --change add-contract-tasks --tests factory`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.
  - 2026-12-11: the coverage gate passed, no scenario missing. `pnpm check` passed (typecheck, lint, 1550 tests, `openspec validate --all --strict` 8 of 8). `pnpm test:docker` passed (22 tests in 4 files). The scenario Failed contract task retries the test author passed before Step changed: the test author's retries and escalation already held, and the fake runner took the green mode from task 1.1.
- [ ] 2.2 `pnpm infra:diff` with the owner, with no execution running, then deploy once the owner confirms. Then `/resume` `vocab` #46. Verify that task 1.1 is built by the test author alone, in green mode, and that the build goes on to task 1.2. Record the result here.
