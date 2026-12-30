# Design

## Context

See `proposal.md` for why. This section holds what a new session needs to know, read on 29 December 2026 from `master` (`cd8e2c8`) and from task 1.2's files in the artifact bucket (`work-items/add-restyle-the-app-s-frame-sign-in-and/tasks/1.2/test-author/<1..3>/`).

**`vocab` #69 today**
- Its execution `issue-69-69ff5ca0-0302-11f2-8668-053114a927b6` failed after the escalation on 28 December, about 23:50. The change is `add-restyle-the-app-s-frame-sign-in-and`, `medium`, and the branch has the same name.
- Task 1.1 (sign-in page) is done, at `e27e80d`. Tasks 1.2 to 1.5 are open.
- Scenarios of the open tasks that already have a test on that commit:

  | Task | With a test | New |
  | --- | --- | --- |
  | 1.2 Header | 9 of 17; "Sign out ends the Cognito session" twice, in `App.test.tsx` and, outside the task's test files, in `auth.test.ts` | the 8 header and menu scenarios |
  | 1.3 Trajectory page | 13 of 15, in `Upload.test.tsx`, `TrajectoryPage.test.tsx` and `TrajectoryUpload.test.tsx`; the plan's notes say this behaviour exists | the two 44px scenarios; the practice page's controls are 44px high already, by the proposal |
  | 1.4 List | 6 of 10 | 4 |
  | 1.5 Rename and delete | 7 of 8; "Delete asks for confirmation" is also the start of a longer title in `PracticeSectionSets.test.tsx` | 1 |

- A scenario with a test isn't always built: 1.2's `App.test.tsx` and `Version.test.tsx` tests were rewritten to press "Account" first, and failed as they should.

**How the code works today**
- **The red check** is `redCheck` in `factory/gates/src/run.ts`. `namesScenario` looks for `Scenario: <title>` anywhere in the full name, `describe` titles included. Any passing test that matches is a problem of kind `passed`.
- **A task built already** is decided in `runGates`, from the refused red check and a unit run with exit code 0 (`acceptBuilt`). One failing test of the task is enough to rule it out, which is why a partly built task has no way through.
- **`factory-build`** (`factory/worker/src/build.ts`) has the session's result (`roleResult`) before it runs the gates, so the gates can be given the declarations. It sets `acceptBuilt`, and leaves it off for a returned task whose patch changed something and that finishes no interim form.
- **The attempt history** is `replay` in `factory/orchestrator/src/build-history.ts`, a pure fold over the ledger's attempts. `h.evidence` is overwritten by each failure. Step copies it into `input.json` (`writeBuild`) and `escalateTask` quotes it.
- **The diff check** lists untracked files with `git ls-files --others --exclude-standard` (`factory/roles/src/diff-check.ts`), which honours the clone's `.git/info/exclude`. `diffPatch` uses the same list.
- **Titles:** of `vocab`'s 494 tests named `Scenario: …`, one extends its scenario's title, with a case in brackets ("Lambda may invoke only the configured model (${name})"). None puts the scenario on a `describe` block.

## Goals / Non-Goals

**Goals:**
- A task whose scenarios are partly built gets through with honest tests, with no owner in between.
- A new test that proves nothing still can't slip through unseen.
- No attempt fails for a cause its role was told about two attempts before.

**Non-Goals:** those under "Out of scope" in the proposal.

## Decisions

1. **The test author declares each test that passes already; the gate checks the claim.** The options:

   | Option | Why not |
   | --- | --- |
   | Accept any passing test when another one fails | A new test that asserts nothing passes too, and nobody would be told |
   | Accept a passing test only if its file is unchanged since the base commit | Covers `auth.test.ts`, but not task 1.3, which moves `Upload.test.tsx` to another page, nor a new test of behaviour that exists |
   | Let the planner mark the scenarios built already | It runs no tests, so it would guess, and a wrong guess costs a re-plan |
   | Have the planner put them into tasks of their own | Such a task would have source files that nobody needs to change, or be a contract task, which is for contracts only. The same file's tests would be split over tasks |
   | Rename the older test, so that it names no scenario | Works for 1.2 only, and costs coverage of a scenario that stays true |

   The author is the one that ran the tests and read the code. The reason goes to Review, which sees the finished change.

2. **A declaration names a file and a scenario, not only a scenario.** Two files can hold tests of one scenario, one passing and one failing, as in task 1.2. `TestResult` (`factory/artifacts/src/role-results.ts`) gains:

   ```ts
   alreadyPassing: z.array(z.strictObject({ file: text, scenario: text, reason: text })).default([])
   ```

   The default keeps stored results readable. Check that the schema handed to the SDK as the output format still suits a field with a default; `finishes` in `PlanTask` does the same.

3. **The red check decides, and records what it accepted.** `runGates` gets the declarations (`mayPass`), and `redCheck`:
   - takes a passing test of the task out of its problems when a declaration has its file and its scenario
   - adds a problem when no test of the task fails for a valid reason, with the line "No test of this task fails, so there is nothing to build". The line is left out when a missing test, a load error or a timeout already explains the failure, since it would be untrue there
   - lists the accepted ones in a new optional field of the red `GateCheck`, `alreadyPassing: { file, name, scenario, reason }[]`
   - names in its output the declarations that matched no passing test, which is no problem in itself
   - says, for an undeclared passing test, that it must be declared if it rightly passes. Today's line, "Passes already, but must fail until the task is built", is quoted in tests of three packages; keep its start.

   The rule holds only for a task with scenarios. The plan check allows a task without any, and it can have no failing test: its red gate passes as before, so that its implementer runs.

   "Built already" keeps its meaning: with exit code 0 and every scenario tested, the green checks run, whatever was declared. Take care that the new "nothing fails" problem does not block it: `builtAlready` requires every problem to be of kind `passed`. In fix rounds the declarations are ignored.

   Everything that leaves the build container is redacted and bounded in `clean`; the reasons need the same. Redact each reason first, then cut it to 500 characters, so that a cut can't leave part of a secret.

4. **After a return, only tests accepted before count.** A returned test author has seen the implementer's patch, and could otherwise weaken a test and declare it. Step puts the accepted list of `h.testPassed`'s gates (its red check's `alreadyPassing`) into `returned.alreadyPassing`, as file, scenario and name. `factory-build` then gives the gates that list beside the declarations, under the same condition that turns `acceptBuilt` off, and a declared test that passes counts only if the list has its file, scenario and name. The name matters because one file can hold several cases of a scenario: an accepted desktop case must not cover a phone case weakened after the return. For a declared test that is not in the list, the output says that it was not accepted before the return and must fail again, since "must be declared" would send the author round in circles. The prompt's "Your tests came back" section lists the accepted tests. Consequence: a test that was accepted and then moved to another file or renamed in a return is refused; its author must leave it as it is.

5. **A test belongs to a scenario by its own title.** `VitestTest.title` is there already. The rule is `Scenario: <title>` exactly, or followed by ` (` … `)` at the end. A title that merely starts alike is another test. Use one function for the red check's three uses: `missing`, passing and failing tests. A scenario whose own title ends in brackets matches exactly, so it needs no special case, but if both "X" and "X (phone)" are scenarios, the exact match wins. The base gates use the same function for the titles they tolerate: the test author's prompt now asks for cases in brackets, and a design check that refused them would cost the architect, who can't change a test, its 3 attempts. Coverage stays as it is.

6. **Earlier failures travel beside the last one.** `History` gains `earlier: RetryEvidence[]`. When a failure sets `h.evidence`, the previous one moves to `earlier`, which keeps the last 3. Both are cleared together: on a success, on a return, and never on a `/resume`. A failure of the implementer never lands among the test author's, since a success or a return lies between them.
   - `RetryEvidence` in `factory/roles/src/prompt.ts` gains `earlier?: { reason, evidence }[]`, and so does `evidence` in `BuildInput`, optional, so inputs written before the deploy still read.
   - Step cuts each earlier one with `cutStart(…, NOTES_LIMIT)`. The start of a gate's output names the tests that failed.
   - Escalations keep using `h.evidence.evidence`.
   - Since the history is a fold over the ledger, #69's three failures reach its next attempt after `/resume` with no migration.

7. **The clone ignores `/.vitest/`.** `checkout` in `factory/worker/src/build.ts` appends the line to the clone's `.git/info/exclude` before the session. The alternatives were a line in each target's `.gitignore`, which every new target would need again, and telling the roles not to use the JSON reporter, which costs an attempt when forgotten. The rule hides no source: it covers only untracked files in that folder, and what is ignored is never in the patch, so it can't be committed.

8. **Review gets one file.** `review.ts` writes `already-passing.json` into the input folder: for each live task its id and the accepted tests of its last passed test author attempt under its current plan that did not run in a fix round, from the gates in the ledger. A fix round ignores declarations, so its own list would always be empty and hide the first one. It is written also when every list is empty, so the prompt can name it plainly. The folder's `README.md` lists it, and `reviewer.md` gets the check. The reasons are agent-written, so the prompt calls them untrusted.

**Decisions that need an ADR:** 1 and 4 change what the red gate promises. Record them, with 6, as an amendment to ADR 0017, which holds the build loop's rules for tests.

## Risks

- **An author declares a weak test to get through.** At least one test must fail, the reason is recorded, and Review checks each declared test on the finished change. The same reviewer already judges every other test.
- **An older test contradicts the changed scenario.** It passes now and fails once the task is built. The green gate then fails, and the classifier can send it back as a `test-defect`.
- **A corrected test that rightly passes is refused after a return.** A test of existing behaviour can fail at first only because its mock is wrong. Its author then doesn't declare it, and once it is corrected, it was never accepted before, so the gate refuses it, also after a `/resume`. The red gate before this change refused it too. Watch the real runs for it.
- **A returned author drops a failing case.** If a scenario has an accepted passing test, the gate doesn't notice when another, failing case of it is deleted, skipped or renamed, as long as another scenario's test fails. Review still checks that each scenario's tests prove it.
- **Longer prompts.** At most 12 KB more, only on third and later attempts.
- **A target that names cases without brackets.** Its red gate would say that the scenario has no test or that another test fails. The prompt states the rule, and `vocab` has no such test.

## Migration Plan

- New images only. Deploy with no execution running or paused; #69's has ended. Check again for others first.
- Deploying doesn't wait for #69, unlike the change in `ceh-utils/20261228-next-steps.md`: #69 waits for this one.
- `fix-qa-reporting` is proposed in another worktree, not committed when this was written. It changes `/status` and the QA report, which this change doesn't touch; both edit `CLAUDE.md`. Its tasks say not to deploy before `add-interim-contracts` is in; `master` has it.
- Rollback: deploy the commit before. Inputs with the new fields would then be refused (`strictObject`), so do it with nothing running.

## Proof run

`vocab` #69 proves the change. After the deploy, the owner comments on the issue:

```
/resume
app/web/test/auth.test.ts already has a test named "Sign out ends the Cognito session". It is right and stays as it is: it proves that signOut itself calls Cognito's logout. Declare it as already passing.
```

To follow, for tasks 1.2 to 1.5 (`gates.json` and `input.json` of each test author attempt):
- 1.2: the input holds all three failures; `auth.test.ts` is unchanged and accepted; the header tests fail as they did.
- 1.3: the upload tests are declared, at least "Trajectory page controls are 44px high on a phone" fails, and the implementer runs.
- 1.5: the practice test with the longer title is neither declared nor refused.
- Review: `already-passing.json` holds those tests.

Also open on #69, and not part of this change: its approved proposal and design promise to add `navigation` to three lists of capabilities, which no build role can write. `vocab` #70 did that on `master`, and `tasks.md` leaves it to the owner under "Not in a task". If Review still reports it missing, merge `master` into the change branch and `/resume`.

Results, 29 December 2026 (execution `issue-69-resume-8183724802`): every point above holds. Tasks 1.2 to 1.5 each passed the red gate on the first test author attempt after the `/resume`, and each implementer passed on its first.
- 1.2: attempt 4's input held the last failure and the 2 earlier ones. `auth.test.ts` is not in its patch, and its sign-out test was declared and accepted.
- 1.3: 15 tests were declared: the upload tests, some of them edited, and "Practice controls are 44px high on a phone". "Trajectory page controls are 44px high on a phone" was not declared, so it had to fail, and the implementer ran. The three cases of "Refused upload leaves the table unchanged", such as "(API)", counted for their scenario.
- 1.4: 5 tests were declared, among them the cases "(409)" and "(400)" of one scenario.
- 1.5: 2 tests were declared. The practice test with the longer title was neither declared nor refused.
- Review: `already-passing.json` held these tests per task. The first review approved, with one minor finding on test helpers copied between files; it did not report `navigation`.
- Afterwards QA's verdict was `clean`, with no QA round, and the owner accepted the change. When this was written, the release to production was still running.

Not shown: a return to the test author, so the limit on what may be declared after one is proven only by tests.
