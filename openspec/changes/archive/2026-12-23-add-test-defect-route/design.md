# Design

## Context

See `proposal.md` for the motivation and #53's evidence. It is written as if `fix-qa-run-gaps` were archived; the two changes modify no requirement in common.

A **return** here is a task that goes back to its test author because its tests were wrong. A **gates-only run** applies a stored patch and runs the green gates, with no session. What the code does today, read on 21 December 2026:

- **Step derives everything from the ledger.** `replay` in `factory/orchestrator/src/step.ts` folds the task's attempts, since its plan or its reopening, into a `History`, and `decide` picks the next build from it. A repeated Step gives the same answer.
- **A failed patch is never on the branch.** It stays in the artifact store, at `<storePrefix>/patch.diff`. The branch holds the task's tests and stubs, and in a fix round its earlier code.
- **The gates-only run exists for `flaky` only.** `next.json` names the patch, and the run uses the base commit of the session it re-checks.
- **The second `flaky` already counts as `bug`,** whatever failed. Its evidence still says `flaky`, so the implementer reads that load was the cause.
- **A failed attempt has no result in the ledger.** The constraint `attempts_result_succeeded` (migration 0002) allows `result` on a succeeded attempt only. The implementer's notes on a failed gate are in its `outcome.json` (`roleResult`) and nowhere else. Nothing redacts them.
- **A patch that does not apply crashes `factory-build`.** It exits 1 with no outcome, which Step records as `no-outcome`, labelled `infra`.
- **A test author can end a task alone.** `acceptBuilt` turns a red gate whose tests all pass into green gates, and the task is done with its tests (`add-contract-tasks`).
- **A stub becomes an existing file once it is committed.** `{taskStubs}` holds only files missing at the base commit, so a test author that runs again cannot change its earlier stubs.
- **No schema blocks the label.** `classification` is JSONB with no check, and `failure_reason` is free text.

### What a timeout looks like in Vitest's report

Seen with the pinned Vitest 5.0.5, which is also `vocab`'s version, by reading `makeTimeoutError` and by running throwaway tests with a 300 ms limit and the JSON reporter:

| Test | `failureMessages` |
| --- | --- |
| awaits past its timeout, or a synchronous body that is too slow and then passes | `Error: Test timed out in 300ms.`, then the line `If this is a long-running test, pass a timeout value …` |
| `beforeEach` or `afterEach` past its timeout | `Error: Hook timed out in 300ms.`, then the same line for a hook |
| `aroundEach` past its timeout | `Error: The setup phase of "aroundEach" hook timed out after 300ms.` |
| `expect.soft` failed, or the assertion failed and `afterEach` timed out | two messages: the assertion, then the timeout |
| `beforeAll` past its timeout | the tests are `skipped` with no message. A hook at file level puts its message on the file |
| a test that throws `Request timed out in 10ms`, or a `vi.waitFor` that gives up in time | its own message, without the second line |
| blocks synchronously for 900 ms, then the stub throws | **the stub's error, and no timeout** |

- The source also has the form `Test timed out in 300ms while waiting for <operation>.`, which the throwaway tests did not produce.
- The red gate refuses the `beforeAll` cases already, since a skipped test did not run.
- The last row matters: a slow synchronous fixture does not show as a timeout in red mode (Risks).

## Goals / Non-Goals

**Goals:**
- A wrong test costs one test-author session and a gates-only run, not three implementer sessions and the owner's time.
- The implementer's finding reaches whoever can act on it: the classifier, the test author, and the owner in an escalation.
- Every step of the route survives a repeat, an abort and a resume.

**Non-Goals:** those in the proposal's "Out of scope". Also no change to the state machine, to exit codes, to `next.json`'s format or to how a contract task is built.

## Decisions

1. **The route, in order.** An implementer attempt fails its green gate, and the classifier says `test-defect`.
   1. Step records the label and closes the attempt, as for any label. It writes a test-author build at the branch head, with the return in its input.
   2. The test author corrects its tests. A failed red gate retries it, up to 3 attempts.
   3. Its passed patch is committed as `test(<id>): tests for task <n>`, like the first one.
   4. Step writes a gates-only build of the implementer's last patch, at the new branch head.
   5. If the gates pass, the patch is committed with the tick, through the same `commitBuild` as any implementer patch. If they fail, the classifier labels the failure, and each label routes as usual: `bug` to an implementer session, `test-defect` to the second return, `design-flaw` to Design.

   The label is looked at before the attempt limits, so `test-defect` on the third implementer attempt returns the task and does not escalate.

2. **The history moves to its own pure file,** `factory/orchestrator/src/build-history.ts`, with `replay`, `evidenceOf` and the limits, as `qa-progress.ts` does for QA. It takes attempts and gives a `History`, with no database and no store. New fields:

   | Field | Meaning |
   | --- | --- |
   | `returns` | how often the task went back in this count |
   | `returned` | the attempt labelled `test-defect`, and the session whose patch and notes it had. Set until the last patch has been checked |
   | `mode` | `session`, `rerun` (after `flaky`) or `recheck` (the last patch on corrected tests) |

   How attempts change it:

   | Attempt | Effect |
   | --- | --- |
   | implementer, `test-defect`, in any mode | `returns` + 1, both roles' counts to 0, the evidence cleared, `tested` false, `returned` set, `mode` `session` |
   | test author failed | its count + 1, and its evidence. `returned` stays |
   | test author passed the red gate, with `returned` set | `tested` true, `mode` `recheck` |
   | any build, `infra` | the `infra` count + 1, nothing else, so the same build runs again |
   | implementer in `recheck`, first `flaky` of the task | `mode` `rerun`, on the base of the run that just failed |
   | implementer in `recheck` or `rerun`, any other failure | `mode` `session`, with its evidence. `returned` is cleared. No session is counted |
   | `aborted` | skipped, so the same build runs again |

   - The session kept for its patch survives a check that fails, since the second return needs it: a gates-only run writes no patch or notes of its own.
   - No field needs the store, so a missing object can never change the route. Step reads the store only to write an input or a comment.
   - *Rejected:* a column or an event for the return. It would be a second copy of what the labels already say.

3. **The return is its own part of the build input.** `BuildInput` gets an optional `returned: { evidence, notes, patch }`, all text. `evidence` is what an implementer retry would have got: the failed checks, then the classifier's evidence. It is separate from `evidence`, which stays the role's own last failure, so a test author that fails its red gate gets both.
   - The findings of a fix round stay in `reviewFindings` and `qaFindings`, as for every build of the task.
   - The implementer gets no patch, as today: a retry starts from the commit and the evidence.
   - *Rejected:* giving the build container the patch's store key. The input would then depend on a second object, and the 64 KB cut would move into the container.

4. **The last patch is checked at the branch head, whole, with plain `git apply`.** It is `patch.diff` of the last session, never the cut copy in a prompt.
   - **It almost always applies.** The implementer's paths and the test author's do not overlap in `vocab`, and the test author cannot change a stub that is committed (Context). The one clash it can make itself is a new stub for a file the patch creates. An owner's push can make others.
   - **When it does not apply,** `factory-build` writes a failed outcome with the new reason `patch-conflict`, no gates and an empty patch, instead of crashing. Step labels it `bug` without the classifier, with evidence that says the earlier patch does not apply over the corrected tests and that the code must be written again. An implementer session follows, with 3 attempts.
   - `git apply` changes nothing when any part fails, so there is never half a patch.
   - *Rejected:* `git apply --3way`, or dropping the clashing stub. Both make the factory choose between two agents' files. A new session is dearer and safer.
   - *Rejected:* Step checking first with `git apply --check` and going straight to a session. The ledger could then not tell a skipped check from a session, and the history would need the store.

5. **A test author who changes nothing is not an error.** If its unchanged tests pass the red gate, no commit is made and the last patch is checked at the branch head. So one path covers two cases:
   - The owner corrected the test by hand and sent `/resume`. The check then passes, and no implementer runs.
   - The test author says that the test is right. The check fails as before. The classifier gets the test author's notes and may now say `bug`, and the limit of two returns ends a dispute at the owner.

   *Rejected:* going to the implementer when nothing changed. It saves a run with no model cost, and breaks the owner's case.

6. **Corrected tests must fail again, except where they may not.**
   - **First build:** the branch has only stubs, so the usual red gate applies. `factory-build` asks for `acceptBuilt` only when the input has no `returned`, or when `returned.patch` is empty. Without this, a test weakened until it passes against the stubs would end the task with no code.
   - **Empty patch:** the implementer found nothing to write, so an earlier task may really have built this one. Refusing would leave the task no way out. If the tests then pass, the test author finishes the task, as in `add-contract-tasks`.
   - **Fix round:** the task's code exists, so the fix-round form stays and the corrected tests may pass. Here the gate cannot see a weakened test. Review reads the diff after every fix round.
   - A test author whose red gate fails 3 times in a return escalates, as today. Its `/resume` starts it again with the same return.

7. **Where the route does not apply:**
   - **Contract tasks and tasks built already** have no implementer attempt, so nothing is ever labelled.
   - **A re-planned task** counts from its new plan attempt, so the return, the patch and the notes are gone, and the test author starts it as today. A `design-flaw` on the checked patch takes this way.
   - **A reopened task** counts from its reopening. A return in an earlier window never carries over.

8. **What counts.** `MAX_TEST_RETURNS = 2` per window: since the plan, the reopening, or the `/resume` that met the work item escalated. A return starts both roles' 3 attempts again. It does not start the `infra` count or the single `flaky` re-run again, so those stay bounded per task.
   - **The worst case** in one window is 9 implementer and 9 test-author sessions, against 3 and 3 today. There are also up to 2 sessions repeated after `infra`, 3 gates-only runs and 12 classifier calls.
   - At the roles' caps ($3.00 and $2.00), the 18 sessions are $45, against $15 today. That is close to `vocab`'s $50 per work item, which nothing enforces in Build before M6.
   - **After an escalation,** a `/resume` clears the counts and keeps what is committed, the evidence and `returned`. So after a third `test-defect` the test author runs first, with the owner's text. After an escalation while the patch waited to be checked, the check runs first.
   - **After an abort,** nothing is cleared, as today.
   - *Rejected:* one count over all returns. The attempt that found the defect was no fault of the test author, and #53 needed fresh attempts after each fix.

9. **Guidance skips a gates-only run.** Today `writeBuild` gives a `/resume`'s text to any build, and `resumeGuidance` calls it used once any role attempt started after it. A gates-only run would swallow it, which the check of the last patch makes likely. `writeBuild` leaves it out of a gates-only input. For attempts in state `build`, `resumeGuidance` counts the text as used only by one that names the comment, as each session given it does.

10. **"The failure repeated" is computed, not judged.** It applies to a `rerun`, which has the same patch and the same tests as the run before it. Each run gives a set of items, from the failed checks in its stored `gates.json`:
    - for a check that lists tests, its check name, file and test name for each. A file that did not load has an empty test name
    - for a check that lists missing scenarios, its check name and each title
    - for a check that lists neither, such as typecheck, its name

    The failure repeated if the two sets share an item. Output, order and timings are not compared.
    - The worker passes the shared items to the classifier. If it still says `flaky`, the worker stores `bug`, with evidence that names them and says it is not load. The routing is what the second `flaky` has today; what changes is what the implementer is told, and that the classifier can say `test-defect`.
    - A `recheck` is not compared: its tests changed. Its first `flaky` may use the task's one re-run, if it is unused.
    - *Rejected:* equal sets. A loaded machine can add a failure to one that repeats.

11. **`test-defect`, for the classifier.** `ClassificationResult.kind` gets the label. In the gate mode the prompt gets the implementer's notes and what ran again. It tells the label from its neighbours:
    - `bug`: the code is wrong. Today it says "the code or the tests of this task".
    - `design-flaw` keeps contradictions between design, contracts and specs. A test that asks for more than the design or its scenario is a `test-defect`.
    - Notes alone never decide. If the gate result contradicts them, it is a `bug`; if it fits them, `test-defect`. The classifier does not see the test's source, and the test author, which does, may answer that the test is right (decision 5).
    - One schema serves all four modes, so the label can come back for a review, a QA report or a deploy. Their overlays say that it does not fit. A shared `gateLabelOnly` turns it into `bug`, saying so in the evidence, before it is stored, as `check-qa.ts` does with `flaky`. A review and a QA report then start a fix round, and a deploy escalates.
    - *Rejected:* a schema per mode. The result schema belongs to the role's YAML, and the other two unfit labels are handled this way already.
    - *Rejected:* a `testFault` field in the implementer's result. The one who failed would then choose the route.

12. **Timeouts in the red gate.** `readVitestReport` sets `timedOut` on a failed test when it has at least one message and every one is a timeout. A message is a timeout if it starts, after an optional `Error: `, with one of the two forms of the table: `Test` or `Hook`, `timed out in <n>ms`, the rest of that line, then the line that starts `If this is a long-running`; or `The setup|teardown phase of "aroundEach|aroundAll" hook timed out after <n>ms.` The second line keeps an app's own "timed out" error apart.
    - The red check refuses such a test of the task in both forms, listing it with the new `problem` value `timeout`. A regression test for something that hangs must bound its own wait and assert on it.
    - A fixture folder pins the messages against the real Vitest, as `fixtures/report` pins the fields. A Vitest upgrade that rewords them fails that test.
    - *Rejected:* reading the test's duration. The report does not hold the limit, and a target may set its own.

13. **Notes and patches are artifacts, and untrusted.** Both are what a role returned or wrote, never its messages, so principle 4 holds. No role gets a new tool or path, so the read and write boundaries are as before.
    - In prompts they stand in `untrusted()` fences, each with its own label. In comments they stand in a `fence`, so a name in them notifies nobody.
    - `factory-build` runs `redact` over the role's result before it writes `outcome.json`, since notes can now reach a public issue.
    - `cutStart(text, limit)` keeps the start, up to a line end, and says that it was cut: 4 KB of notes, 64 KB of a patch in a prompt.
    - **The test author now sees an implementation** before it corrects its tests, against the spirit of principle 3. Its prompt says that the scenario decides. It needs the patch: in #53's task 1.5 the defect was how the mock met the code's call.

14. **Prompts.**
    - `implementer.md`: what notes on a wrong test hold (file, test, why, fix), no source change only to satisfy it, and finish the rest of the code, since that patch is what is checked again.
    - `test-author.md`: a section "If your tests came back", and the rules on speed. Its fix-round section no longer says that a finding about a test is the only reason it runs.
    - Both name no target's file.

15. **Escalation comments.** Every escalation in `decide` adds the last implementer session's notes, if any, and how often the task went back, if it did. The notes are read from that session's `outcome.json`. If the object is missing or unreadable, the comment goes without them.

**ADRs.** No new one. Decisions 1, 6, 8 and 13 go in an amendment to 0017, whose route for a review finding of kind `test` this extends to the build loop. One line in 0016 says that a resumed return goes on where it stopped, and that a gates-only run takes no guidance (decision 9).

## Risks / Trade-offs

- **The implementer blames the test to get out of hard work.** → The classifier checks the claim against the gates, the test author may change nothing, and two returns are the limit.
- **A test is weakened to fit the code.** → Outside a fix round it must fail again without the code. Review reads the tests against the scenarios. A test that fails against a stub and then asks too little is still possible, as today.
- **A slow synchronous fixture passes the red gate.** If it blocks before the stub throws, the report shows the stub's error and no timeout. #53's task 1.2 may have been this case; its red-gate output was not kept. → The green gate then times out, and the repeat rule and the new label send it back, at the cost of one implementer session. The prompt asks for fast fixtures.
- **The classifier, on Haiku, picks the wrong label.** → A wrong `test-defect` costs one test-author session. A wrong `bug` costs one implementer session, as today, whose notes give it another chance. The live test runs #53's three failures.
- **A stub with a wrong signature stays wrong,** since the test author cannot change it. → The implementer can. If corrected tests cannot typecheck against it, the red gate fails 3 times and the owner decides.
- **A task costs up to three times as much before it escalates.** → Decision 8. M6 enforces the budget.
- **Evidence expires after 180 days.** A work item resumed later than that has no patch to check, and Step fails on the missing object, as a `flaky` re-run does today. → Accepted.

## Migration Plan

1. `fix-qa-run-gaps` is deployed and archived before this change's documents, deploy and archive. Both edit `factory/orchestrator/src/check-qa.ts`, `CLAUDE.md`, the brief and the M4 document. The code may be built before that (`tasks.md`, "In parallel with `fix-qa-run-gaps`").
2. No ledger migration, and no change to the state machine, task definitions, IAM, secrets, dependencies or `vocab`. The diff should show new images only.
3. Deploy with no execution running or paused: worker and build images must change together, since the old build image refuses an input with `returned`.
4. A work item that is stopped in Build may stay stopped. Its attempts hold no `test-defect`, so its history reads as before.
5. Rollback: deploy the previous commit with no work item in `build`, or stopped there after a return. The old Step would read `test-defect` as a bug.

**Proof.**
- **Locally,** in `vocab`'s build image: a task with a mock that parses a relative URL with no base, and an implementer's patch that is right. The test author corrects the test, and the patch passes unchanged. This is #53's task 1.5 again.
- **In the cloud,** on the next `vocab` issue, with a seeded defect. The owner decided this on 21 December 2026, since a real defect may not come and the local proof does not run Step on AWS. After a task's tests are committed: `/abort`, push a commit that breaks one of its mocks in the same way, `/resume`. The push and the comments on the issue are still confirmed with the owner when they are made. The task should go back once and finish with no owner fix. If a real defect comes first, that is the proof, and nothing is seeded.

M4.5 closes when this change is archived, and M6 is next.

**Documents to change:** ADR 0017 and 0016; `CLAUDE.md` (M4.5's state, and a paragraph on returns under "Cloud runs"); the brief's section 3 (the failure loop, and the artifacts table), section 7 (M4.5) and section 8 (a dated decision); the M4 document's section 12.

## Open Questions

1. **Should the red gate also refuse a slow test that does not time out?** Not answered yet. The default is not now, and the tasks are written for it: it would need a limit per target, and the route already handles the case.

## Proof run

Task 7.2, on 23 December 2026: `vocab` issue #58, change `add-translate-a-word-with-its-meanings`, task 1.3. A real defect came first, so nothing was seeded.

**The defect.** The test's `browse` helper called `handleBrowse` through `Reflect.apply(…) as Promise<BrowseResult>`, so that it compiled before the task added a fourth argument. With the argument in place, lint refuses the cast as unnecessary (`translation-handler.test.ts`, line 30). The red gate could not see this: the test is clean until the code is right.

**Before the deploy,** the old code sent the failure to an implementer three times, for an estimated $0.77. Each one's notes named the line and asked for the test author. The task escalated.

**After the deploy,** the owner commented `/resume` with no guidance, and corrected nothing (execution `issue-58-resume-7995848162`):

| Build | What ran | Result | Estimated cost |
| --- | --- | --- | --- |
| `implementer/4` | a session | lint failed on the same line; labelled `test-defect` | $0.28 |
| `test-author/2` | a session with `returned`, 7 turns | red gate passed; commit `9afce60c` | $0.14 |
| `implementer/5` | gates only, the patch of attempt 4 | lint passed; one unrelated test failed | none |
| `implementer/6` | gates only, the same patch | all five green gates passed; commit `1d143af3` | none |

- **The corrected test** changes only the helper, now a typed constant assigned from `handleBrowse`, which compiles with three or four arguments. No scenario's test changed.
- **The task's commit** holds the source of attempt 4's patch unchanged, and the tick. No source was written to satisfy the wrong test.
- **The unrelated failure** was `App.test.tsx`, "Signed-out visitor sees no trajectories", which passed on the same patch in attempts 4 and 6. That the same patch ran again with no session shows the label `flaky`; the ledger, which holds the label, was not read. The test is `vocab`'s to mend.
- **Time and cost:** 45 minutes from `/resume` to the task's commit, about $0.42 for the two sessions. The classifier's sessions are not in the bucket and are not counted.
- **Not shown:** a second return, the limit of two, and a `/resume` after a third `test-defect`. Only the unit tests cover them.
