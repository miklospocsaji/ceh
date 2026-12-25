# Design

## Context

See `proposal.md` for #60's evidence. What the code does today, read on 24 December 2026:

- **Only the architect writes contracts.** `target.yaml` is refused if a build role's globs match the contracts path. `vocab`'s implementer globs hold `!app/contracts/**`, and an exclusion wins over every other glob, so adding a path to the list can't open one file.
- **Design loops inside one worker task.** `design()` runs the architect, commits, pushes, and runs the reviewer, all in `factory/orchestrator/src/design.ts`. The state is re-derived from the ledger, so a retried task goes on where it ended.
- **The worker never runs a target's code.** Typecheck and tests run only in the build container, through `factory-build`.
- **The gates know a task and two modes.** `GatesResult` needs a `taskId` and `red` or `green`.
- **A test author can end a task alone** when its tests all pass at once (`acceptBuilt`). No implementer runs then.
- **Results are in the ledger.** `attempts.result` holds the architect's and the planner's results of succeeded attempts, and each task row names its `planAttemptId`. A failed attempt's result is only in its `outcome.json`.
- **`failure_reason` and `state` have no list of allowed values** in the database, and `gates` and `store_prefix` exist on every attempt.

Terms: an **interim form** is a contract as the design leaves it, looser than the specs ask for. A task **finishes** it by writing its final form.

## Goals / Non-Goals

**Goals:**
- The first task of every plan starts on a commit that passes typecheck, lint and all tests.
- No interim form is forgotten: the design lists it, the plan must finish it, and the review checks it.
- A build role can write a contract only where the accepted design and plan say so.

**Non-Goals:** those under "Out of scope" in the proposal. Also no migration, and no new AWS resource, task definition or secret.

## Decisions

1. **Interim form first, final form in a task.** The alternatives:

   | Option | Why not |
   | --- | --- |
   | The design commits the final form, and the red gate tolerates a broken branch | The gate could no longer tell a wrong test from the broken start, for every task until the last user is updated |
   | The architect also updates the code and tests that break | It has no Bash, writes no source, and would build part of the change without tests |
   | An optional field that stays optional | The contract never says what the specs require |
   | A second architect session at the end makes the forms final | One more session and check per change, and its edit could break tests nobody is there to fix |

2. **The list lives in `design.md` and in the result.** `design.md` is what the owner, the planner and the reviewers read. The result is what the code checks. `DesignResult` gains `interimForms`, an empty list if none:

   | Field | Example |
   | --- | --- |
   | `id` | `I1`, unique in the design |
   | `file` | `app/contracts/src/browse.ts` |
   | `interim` | `WordEntry.translated` is `z.boolean().optional()` |
   | `final` | `WordEntry.translated` is `z.boolean()` |
   | `waitsFor` | `listWords` returns it, and the `WordEntry` data in `app/web/test/Trajectory*.test.tsx` holds it |

   `design.md` has the same five columns as a table under `### Interim forms`. The handler compares the ids in the table's first column with the result's, and each `file` with the contract files the session changed or an earlier design commit of this change did. The changed files are read from git, and the stored result's `contracts` is set to them, since Adopt and the check rely on it. Results stored before this change have no `interimForms`, which reads as an empty list.

3. **The plan names what each task finishes.** `PlanTask` gains `finishes`, a list of ids. `validatePlan` gets the latest accepted design's forms and applies the rules in "Plans finish every interim form". Ticked tasks are left out of the count, so a re-plan after a design flaw needs only the current design's forms. A finishing task is an ordinary task with scenarios of its own, so its red gate has something to fail on.

4. **How a finishing task is built.** For `I1`, in the task that finishes it:
   1. The test author writes the task's tests, and adds `translated` to the existing test data. That is legal while the field is optional, so typecheck and the other tests still pass.
   2. The implementer writes the task's code and makes the field required, in the same patch.
   3. The green gate proves that every producer and all test data now fit.

   Tests corrected after a `test-defect` may also pass at once in such a task, unlike in others (`acceptBuilt` stays on). Refusing them would escalate the task.

   If the test author's tests all pass at once, its tests are committed without the tick and the implementer runs. Otherwise the form would stay interim.

5. **The write permission is per task, and the worker decides it.** `writableFor` gets the task's contract files beside its stubs, and returns the globs and a list of literal extra paths. The path guard and `diffCheck` allow a path that matches either, so the `!` exclusion stays as it is and the target schema's rule too.
   - Step computes the list from the ledger: the task's `finishes` in its plan attempt's result, joined with the forms in the design it was planned from. It writes them into `input.json` as `finishes`.
   - The build container uses that input for the guard and its own diff check. The worker's re-check computes the list again from the ledger, so a forged input or outcome opens nothing.
   - A form's `file` must be under the target's contracts path, be a plain relative path, and exist at the base commit.
   - A patch that turns the contract file into a symlink is refused, by both diff checks: a later task could then change the contract through the file it points to.

6. **The check runs in the build container as a new state, `CheckDesign`.**
   - The check is needed when a succeeded architect attempt that changed contracts is newer than the last passed `design-check`. So a design that follows a failed check is checked even if it edits only `design.md`. After a passed check, a design whose contracts are the ones that check ran on needs none: the ledger holds the contracts' git tree of each design and check. Adopt uses the same rule.
   - When the check is needed, Design commits, pushes, writes the check's input, opens a check attempt and ends with a new exit code, `checkDesign: 25`. The state machine runs the build task with `build --issue <n> --design`, then Design again. `$changeId` is not set before Plan in a new execution, so Design writes a pointer to the check's input, `work-items/design-checks/<issue>/next.json`, which the build task's role may read already.
   - Rejected: Design as a token task like Plan, which could answer the change id. It would lose the retries after a crash.
   - The architect's attempt is closed as succeeded only after the push, so a crash never leaves an accepted design that is not on the branch.
   - Design finds the open check attempt and records it. Passed: it goes on to the reviewer or the owner's approval. Failed: the gate output is the evidence for the architect's next attempt.
   - The check attempt has state `design`, role `design-check` and a store prefix `work-items/<change-id>/design/check/<n>`. The code that counts architect attempts by state today counts them by role instead. A failed check counts its architect attempt as used, which the count does already.
   - `CheckDesign` exits 0 whenever it wrote an outcome, as `Build` does. A crashed task is retried twice by the state machine, as `Build`'s is. If there is still no outcome, Design runs the same check once more, then escalates.
   - Rejected: a first step in `BuildTasks`. It needs no new state, but the owner would already have approved the design, and the planner would have planned from it.
   - Rejected: running it in the worker. The worker holds the App's key and the ledger, and must not run code an agent wrote (ADR 0011).

7. **A third gate mode, `base`.** It runs typecheck, lint and the unit command, and wants all of them clean, with one exception: a failing test named with exactly the scenario title of an unfinished task whose tests the factory has committed is tolerated, and named in the output. After a design flaw or a `/resume` with no task done, the branch can hold a task's committed tests without its code, which the architect can't fix. Design writes those titles into the check's input: none on a first design. Rejected: every scenario that no finished task covers. A MODIFIED requirement repeats scenarios that existing tests name, so a first design could break those tests and still pass. A failed check has the reason `base`, in `BuildOutcome` and in the ledger's type. `GatesResult` allows a missing `taskId` in this mode only. The worker keeps the same redaction and output limits.

8. **A failure on the default branch itself looks the same.** If the target's own default branch is broken, the check fails for a reason the architect can't fix. The prompt tells it to say so in `openQuestions`, and the escalation quotes the output. Merges wait for the target's own check, so this is rare, and a second check of the base commit isn't worth its minutes on every design.

9. **Test-author notes in the escalation.** `replay` already keeps the last failed test-author attempt. `escalateTask` reads its notes from `outcome.json`, as it does the implementer's, with the same limit. They come before the gate output, because that output can be long: #60's filled the comment.

10. **`/resume` into Design.** Adopt picks `design` in place of `build` when all three hold: no task is done, an accepted architect result names contract files, and no passed `design-check` is newer than the latest such result. Design then sees an accepted design with contracts and no check, which is the same situation as after a commit, and runs the check.
    - `resumeGuidance` skips `design-check` attempts, so the `/resume` text still reaches the next role.
    - This is what continues #60. Afterwards it also catches a crash between the design's commit and its check.
    - The alternative for #60 is a hand-made commit, or a new issue that pays for the proposal, design and plan again.
    - When the check passes, no approval opens, since that design was approved already. The planner runs again, which costs one session.
    - After a new design, the old plan's rows are replaced by the re-plan, as after a design flaw.
    - A work item that stopped on a design flaw skips the check of its old design, which is known to be wrong: the architect gets the flaw, and the new design is checked.
    - The `/resume` reply says that the design is checked first, and that a design that fails needs a new approval. Otherwise it would name `build` and promise that nothing approved is asked for again.

11. **Prompts.** Five change: architect, design reviewer, planner, reviewer, and the task prompt of the two build roles. `implementer.md` and `test-author.md` say today that contracts are never theirs. They now say "except the contract file your task finishes, if your prompt names one". The architect's line "Keep existing exports working unless the specs require a breaking change" becomes the interim-form rule.

12. **Local runs.** `run.ts` runs the check with the same Docker runner as a build, for `--until design` too.

13. **A failed check keeps a revision open.** Design ends for the check and starts again, and today a succeeded architect attempt after the `/revise` ends the revision. A failed check would then drop the owner's feedback and `whatChanged`, and count attempts from before the `/revise`. So `revisionRun` treats a `/revise` as answered only by an architect attempt whose design passed its check, or needed none.

14. **Readers of design attempts select by role.** `approval.ts` takes the last succeeded attempt in state `design` for the summary, which would now be the check.

## Decisions that need an ADR

- **ADR 0011, amendment:** an implementer may write the contract file its task finishes, and the design's commit is checked in the build container (decisions 5 and 6).
- **ADR 0014, amendment:** the contracts path stays outside every build role's globs. The one exception comes per task from the accepted plan, never from `target.yaml` (decision 5).

## Risks / Trade-offs

- **An implementer changes more of the contract than its form.** → Its prompt forbids it, the green gate catches what breaks, and the reviewer compares the contract diff with the design. Nothing in code limits the edit within the file.
- **The architect lists no interim form for a contract that is looser than the specs.** → The design reviewer looks for it on a `medium` change, the owner on a `large` one, and the reviewer checks the built contract against the specs either way.
- **An interim form weakens a check while the change is built,** such as an optional field that lets a missing value through. → It never leaves the branch: the change is merged only after every form is final and reviewed.
- **The check adds minutes to each design with contracts,** and to each of its retries. → It uses no model. Its time is recorded, and the proof run reports it.
- **An existing flaky test fails the check.** → The architect's attempt is lost, and the evidence shows the test. If it happens in practice, a re-run is a small addition.
- **A paused or running execution meets a new state.** → As for every deploy, none may be running or paused.

## Migration Plan

1. `upgrade-role-models` is merged and archived first. This change edits prompts and tests that it touched.
2. Deploy with no execution running or paused. The diff should show new images and the state machine's definition, and nothing else.
3. Comment `/resume` on `vocab` #60 with guidance: the new fields may be optional only until the task that finishes them.
4. To go back, deploy the previous commit. A work item then in `design` with an open check attempt must be aborted first.

## Proof run

`vocab` issue #60, a `large` change whose first design made two fields of a contract in use required. Its build had escalated with no task done. `/resume` with guidance on 25 December 2026, on the stack deployed from `45aae42`:

- **Back to Design:** Adopt entered Design, and the reply said that the design is checked first and that a new one needs a new approval.
- **Old design (`9ebd0ce9`):** the check failed on typecheck and on 50 of 364 unit tests, in about 7 minutes. It tolerated no scenario, since no tests were committed.
- **New design (`e8a7c0af`):** the architect's first attempt made both fields optional and listed them as I1 and I2, with the code and the seven web test files that must change first. It passed the check, and the owner approved it.
- **Plan:** the planner gave both forms to task 1.2, before the web tasks that read the fields.
- **Task 1.1:** the test author, which had failed three attempts on the old design, passed the red gate on its first.
- **Task 1.2:** the test author updated the seven test files. The implementer returned the fields from the API and wrote both final forms in `app/contracts/src/browse.ts`, changing only those fields and their comments. Each needed one attempt.
- **The rest:** all 12 tasks were built with no escalation, the review approved in round 1, QA was `clean`, and the change reached acceptance at 15:21 the same day.

Not shown by this run: a new design that fails its check, a check that crashes, tolerated tests of a returned design, and a refused contract patch. The tests cover these.
