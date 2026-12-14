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

- [x] 1.4 Write failing tests, then a task built already: the red gate's `acceptBuilt` in `run.ts`, asked by `factory-build` for the test author outside a fix round; Step finishing a task whose test author's gates ran green; `coveredSoFar` in every build's input; the implementer's prompt line. Verify with the scenarios Task built by an earlier task passes on the green gates, Task built already is done with its tests and Implementer is told to leave later tasks' scenarios alone.
  - 2026-12-11: the gates' scenario and its negative cases were written with the code in one step, not run red first; the Step, build and prompt tests failed first, for the right reasons. The coverage gate passed with nothing missing, `pnpm check` passed (1557 tests, 8 of 8 validated) and `pnpm test:docker` passed (22 tests).

## 2. Gates and the cloud

- [x] 2.1 Run `pnpm gates coverage --change add-contract-tasks --tests factory`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.
  - 2026-12-11: the coverage gate passed, no scenario missing. `pnpm check` passed (typecheck, lint, 1550 tests, `openspec validate --all --strict` 8 of 8). `pnpm test:docker` passed (22 tests in 4 files). The scenario Failed contract task retries the test author passed before Step changed: the test author's retries and escalation already held, and the fake runner took the green mode from task 1.1.
- [x] 2.2 `pnpm infra:diff` with the owner, with no execution running, then deploy once the owner confirms. Then `/resume` `vocab` #46. Verify that task 1.1 is built by the test author alone, in green mode, and that the build goes on to task 1.2. Record the result here.
  - 2026-12-11: deployed (130 s, new images only); the owner sent `/resume` on #46, execution `issue-46-resume-7619723600`. Task 1.1 was built by the test author alone and committed with its tick (`e0f2c94`); tasks 1.2 and 1.3 were built as usual. Then task 1.4 escalated at 13:54: task 1.3's implementer had written 1.4's routes too, so 1.4's tests passed at once and the red gate refused them three times. Task 1.4 above handles that.
- [x] 2.3 After task 1.4: run the coverage gate, `pnpm check` and `pnpm test:docker` again, deploy once the owner confirms, and `/resume` `vocab` #46. Verify that task 1.4 is finished by its test author and the build goes on. Record the result here.
  - 2026-12-11: the coverage gate passed with nothing missing, `pnpm check` passed (1557 tests) and `pnpm test:docker` passed (22 tests). Deployed with the owner's confirmation; the owner sent `/resume` on #46, execution `issue-46-resume-7621962589`. Task 1.4's test author passed on the green gates, its commit `00bf7f1` holds its tests and the tick, and no implementer ran. The build went on through 1.7, Review approved, and the work item reached `awaiting-test`.
