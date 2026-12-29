# Proposal

Written on 29 December 2026, from `vocab` issue #69's escalation the evening before.

## Why

`vocab` issue #69 (restyle the frame, sign-in and the trajectory list) escalated on task 1.2 of 5, "Header with the Account menu on the signed-in pages". Its test author failed 3 attempts, although its tests were right. The red gate allows two kinds of task: one whose tests all fail, and one whose tests all pass. Task 1.2 is neither.

| Attempt | Failed with | What happened |
| --- | --- | --- |
| 1 | `red` | `app/web/test/auth.test.ts` has an older test, also named "Sign out ends the Cognito session", which rightly passes. The gate wants every test of the task's scenarios to fail. |
| 2 | `diff-check` | The author rewrote that older test so that it failed, which answered the gate. But it had run Vitest once with `--reporter=json`, which writes `.vitest/json/output.json` in the checkout. |
| 3 | `red` | Its evidence named only the stray file, so it left the older test alone, and the gate refused it for attempt 1's reason. |

The other 17 scenario tests failed as they should, and all 144 other web tests passed.

A `/resume` with guidance could get task 1.2 through. **Task 1.3 would then almost surely escalate too:** 13 of its 15 scenarios have tests today, and the plan says that behaviour is there already. Only its 44px scenarios are new. Tasks 1.4 and 1.5 restyle a page whose scenarios mostly have tests as well. Every change that restyles or moves existing behaviour is like this: OpenSpec carries a changed requirement's scenarios along, also those that stay true.

Attempt 3 shows a second fault. Every attempt starts from the same commit without the earlier attempts' files, but is told only the last failure. A cause fixed in one attempt can come back in the next.

## What Changes

- **A task may be partly built.** The red gate accepts tests of the task that pass already, if the test author declares each one with its file, its scenario and the reason, and at least one other test of the task fails as today. A passing test that is not declared still fails the gate.
- **Corrected tests can't use this to get weaker.** When a task went back to its test author for a `test-defect`, a declaration counts only for a test that had passed already before the implementer ran.
- **Review checks the declared tests.** The reviewer gets the list the gate accepted, and checks that each test proves its scenario on the change as built.
- **A test belongs to a scenario by its whole title.** Today the gate looks for the scenario's title anywhere in the test's name, so task 1.5's "Delete asks for confirmation" also claims the practice test "Delete asks for confirmation in the page". Now the title must be the scenario's, with nothing after it but a case in brackets, such as "(phone)".
- **A retried build role sees its earlier failures.** Beside the last failure, its prompt holds up to 3 earlier ones, shortened, that no later success has settled. This is for the test author and the implementer.
- **Vitest's report folder is no stray file.** The build container's clone ignores `.vitest/` at its root, so the folder neither fails the diff check nor gets into a patch.

## Out of scope

- **Other checks of `vocab` #69's branch or plan.** It continues with `/resume` once this is deployed (`design.md`, "Proof run").
- **Handing a failed attempt's patch to the next one.** The next session writes its tests again; the evidence says what to avoid.
- **Earlier failures for the roles in the worker** (proposal author, architect, planner, reviewer) and for QA. No run has needed them.
- **More attempts for a role.** The limit stays 3.
- **Changing the coverage check or the design check's tolerated titles.** Coverage only asks that a scenario has a test, and the design check already compares whole titles.
- **Fix rounds and contract tasks.** Their gates let the task's tests pass already.
- **Owner steps, and capabilities without lists.** #69 showed those too. They are a change of their own, described in `ceh-utils/20261228-next-steps.md`, beside this repository.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `gates`: which tests belong to a task, and when the red gate lets some of them pass.
- `roles`: the test author's declarations, the earlier failures in the build roles' prompts, what the reviewer sees and checks, and the ignored report folder.
- `orchestration`: what Step passes to a returned and to a retried build.

## Impact

- **Code:** `factory/artifacts` (the test author's result and the gates result), `factory/gates` (the red check), `factory/roles` (two prompts and the retry evidence), `factory/worker` (`factory-build`), `factory/orchestrator` (the attempt history, Step and Review's input).
- **AWS:** new images only. No new resource, permission or secret, and the state machine stays as it is.
- **Ledger:** no migration. Stored results without the new fields still read.
- **Documents:** an amendment to ADR 0017, `docs/brief.md` (section 3, the build loop) and `CLAUDE.md`.
