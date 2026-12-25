# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

**Read first,** in this order:
1. `CLAUDE.md`, and this change's `proposal.md`, `design.md` and `specs/`.
2. `docs/adr/0011-bash-roles-in-a-build-container.md` and `docs/adr/0014-target-configs.md`.
3. `factory/orchestrator/src/design.ts`, `plan.ts` and `step.ts`, then `factory/worker/src/build.ts`.

**How it is built:**
- Each task's tests are written first and fail for the right reason before its code is written.
- Tests are named after the scenario they prove. Scenarios carried unchanged inside MODIFIED requirements keep their existing tests.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.
- Unit tests need `pnpm db:up` and `FACTORY_DATABASE_URL`.

## 1. Results and gates

- [x] 1.1 Add `interimForms` to `DesignResult` and `finishes` to `PlanTask` in `factory/artifacts/src/role-results.ts`; stored results without them read as empty lists (design, decisions 2 and 3). Verify with `factory/artifacts/test/role-results.test.ts`.
- [x] 1.2 Add the `base` mode to `factory/gates/src/run.ts` and to `gates-result.ts`, with `taskId` missing only there, the tolerated scenario titles, and the reason `base` in `BuildOutcome` and the ledger's `FailureReason` (decision 7). Verify with `factory/gates/test/run.test.ts`. Scenarios:
  - Sound commit passes the base gates
  - Required contract field fails the base gates
  - Committed tests of an unbuilt task do not fail the base gates
  - Failing test of a finished task fails the base gates
  - Title that only begins alike is not tolerated

## 2. The architect and the planner

- [x] 2.1 Write the interim-form rule and the `### Interim forms` table into `factory/roles/architect.md`, and the check into `design-reviewer.md` (decisions 2 and 11). Verify with `factory/roles/test/build-roles.test.ts`. Scenarios:
  - Architect is told to keep the branch green
  - Design reviewer is told to check interim forms
- [x] 2.2 Compare the ids in `design.md` with the result, and each file with the changed contracts, in the Design handler (decision 2). Verify with `factory/orchestrator/test/design.test.ts`. Scenarios:
  - Design lists its interim form
  - Interim form missing from design.md is refused
  - Interim form missing from the result is refused
  - Interim form outside the contracts is refused
- [x] 2.3 Check `finishes` in `validatePlan` (`factory/roles/src/plan.ts`), pass it the design's forms from `plan.ts`, and change `planner.md` (decision 3). Verify with the plan tests of both packages. Scenarios:
  - Planner is told to finish interim forms
  - Plan that leaves an interim form out is refused
  - Interim form finished twice is refused
  - Finishing task without its contract file is refused
  - Contract file without an interim form is refused
  - Re-plan finishes only the current design's forms

## 3. Building a task that finishes a form

- [x] 3.1 Extend `writableFor`, the path guard and `diffCheck` with literal extra paths that a `!` glob does not exclude (decision 5). Verify with the guard and diff-check tests in `factory/roles/test/`. Scenarios:
  - Finishing task writes its contract file
  - Finishing task cannot write another contract
  - Other tasks cannot write contracts
- [x] 3.2 Step writes the task's forms into `input.json` and re-checks patches against the ledger, and `factory-build` uses the input for its guard and diff check (decision 5). Verify with `factory/orchestrator/test/step.test.ts` and `factory/worker/test/build.test.ts`. Scenarios:
  - Forged contract permission is refused
  - Contract turned into a symlink is refused
  - Finished form is committed with its task
- [x] 3.3 A finishing task whose tests all pass at once goes on to its implementer (decision 4). Cover a repeated Step, a return after `test-defect`, and a resume. Verify with `step.test.ts` and `contract-task.test.ts`. Scenario:
  - Built task that finishes a contract still gets its implementer
  - Corrected tests of a finishing task may pass at once
- [x] 3.4 Add the forms to the task prompt, and change `implementer.md`, `test-author.md` and `reviewer.md` (decision 11). Verify with the prompt tests in `factory/roles/test/`. Scenarios:
  - Implementer is told what to finish
  - Test author is told to prepare the test data
  - Reviewer is told to check the final forms

## 4. The design check

- [x] 4.1 `factory-build build --issue <n> --design` reads the pointer and runs the `base` gates on the input's commit with no session, and writes `gates.json` and `outcome.json` (decision 6). It refuses factory credentials as a build does. Verify with `factory/worker/test/build.test.ts`.
- [x] 4.2 Design opens, records and routes the check, and counts architect attempts by role; keeps a revision open, and selects the architect's attempt for the summary (decisions 6, 13 and 14). Cover a crash before and after each write. Verify with `design.test.ts`. Scenarios:
  - Contract change is checked before the owner is asked
  - Contract change is checked before the design reviewer
  - Design without contract changes is not checked
  - Architect gets the failed check
  - Third failed design check escalates
  - Crashed design check runs again
  - Second crashed design check escalates
  - Design after a failed check is checked again
  - First design may break no existing test
  - Returned design tolerates the committed tests of an unfinished task
  - Design summary shows the architect's result
  - Changed contracts are read from git
  - Failed check of a revised design keeps the owner's feedback
- [x] 4.3 Add exit code 25 and the `CheckDesign` state (decision 6), and run the check in the local loop (decision 12). Verify with the state machine and run tests in `factory/orchestrator/test/`, and `infra/test/factory-stack.test.ts`, and the Docker runner in `factory/cli/test/`. Scenario:
  - Design check starts in a new execution

## 5. Escalation and resume

- [x] 5.1 Quote the test author's notes in `escalateTask`, before the gate output (decision 9). Verify with `step.test.ts`. Scenarios:
  - Escalation quotes the test author's notes
  - Escalation without test author notes
- [x] 5.2 Adopt enters Design for an unchecked design (decision 10). Use a fixture with #60's shape: a `large` change, contracts changed, a plan of nine tasks, none done, escalated in `build`. Verify with the resume tests in `factory/orchestrator/test/`. Scenarios:
  - Resume sends an unchecked broken design to the architect
  - Resume with a sound unchecked design goes on
  - Revised design asks for approval again
  - Resume with a finished task keeps building

## 6. Documents and the whole change

- [x] 6.1 Amend ADR 0011 and ADR 0014. Update `docs/brief.md` (sections 3 and 4) and `CLAUDE.md` (the design check, interim forms, what an escalation quotes, where `/resume` enters, and Docker for `--until design`). Verify that `grep -rn "contracts" docs/brief.md CLAUDE.md` shows no line that still says no build role ever writes a contract.
- [x] 6.2 Add `architect-interim-forms.live.test.ts` in `factory/orchestrator/test/` (`factory/roles` can't import the orchestrator's check of the forms) with a spec that needs a new required field on a used contract, and assert an interim form and a branch that typechecks. Extend `build-e2e.live.test.ts`, or add a test beside it, with one task that finishes a form. Both cost real money, so ask the owner before running them. Record the results and cost here.
  - Run on 24 December 2026 with the owner's yes, in api-key mode, once each. $0.39 in total.
  - Architect: 3 tests passed, $0.1609, 13 turns, 31 s. It left the new field optional, listed it as `I1` with the code and test data it waits for, and its branch passed the `base` gates.
  - Build (`build-interim.live.test.ts`, in vocab's build image): passed, $0.2319, 413 s. The test author ($0.1236, 15 turns) added the field to the existing test data and passed the red gate. The implementer ($0.1082, 13 turns) made the field required with its code, changed nothing else in the contracts, and passed the green gates.
- [x] 6.3 Run `pnpm check`, `pnpm gates coverage --change add-interim-contracts --tests factory --tests infra` and `pnpm test:docker`. Verify that all three pass, and record the results here.
  - Run on 24 December 2026, on the code after the final review's fixes: `pnpm check` passed (2274 unit tests), the coverage gate found a test for every scenario, and `pnpm test:docker` passed (28 tests).
  - The final review, by an agent that wrote none of the code, found that the check excused existing tests a first design had broken. Decision 7 and the gates and orchestration specs were changed with the owner's yes, and a contract turned into a symlink is refused.

## 7. Deploy and proof

- [x] 7.1 Ask the owner to run `infra:diff` and `infra:deploy` from the commit to be deployed, with no execution running or paused. Verify that the diff shows new images and the state machine's definition, and nothing else. Record the commit and the time here.
  - Deployed on 24 December 2026 at 23:40 CET from `45aae42`, at the owner's request, after the owner had checked the diff. No execution was running or paused. The diff showed new images in the eight task definitions and the state machine's definition, and nothing else.
- [x] 7.2 With the owner's yes, run `AWS_PROFILE=ceh pnpm test:cloud`. Record the result here.
  - Run on 24 December 2026, at the owner's request. The full suite: 14 of 16 tests passed. The two others passed when rerun alone, with no change in between:
    - "Unsigned webhook is rejected" got its 401s, but counted the execution that the resume test had started for its throwaway issue #63.
    - "QA boundaries hold on Fargate" failed at the last sign-in step in the full run and again alone, then passed. `vocab`'s shared database pauses after 10 minutes without use and takes 15 to 20 seconds to resume, and the `/me` Lambda times out after 10. The test passes once the database is awake. A real QA run comes after CheckTest, whose smoke check wakes it.
- [x] 7.3 The owner comments `/resume` with guidance on `vocab` #60. Verify that it enters Design, that the check fails on the old design, that the new design lists its interim forms, and that the first task passes its red gate. Fill in `design.md`, "Proof run".
  - Proven on 25 December 2026: `/resume` went back to Design. The check failed on the old design (`9ebd0ce9`: typecheck, and 50 failing tests). The architect's first new design (`e8a7c0af`) lists I1 and I2, both in `app/contracts/src/browse.ts`, and passed its check. The owner approved it. Task 1.1 passed its red gate on the first attempt, and task 1.2 finished both forms. Details in `design.md`, "Proof run".

## Workflow follow-up

- Archive this change after 7.3 (`pnpm exec openspec archive add-interim-contracts --yes`).
