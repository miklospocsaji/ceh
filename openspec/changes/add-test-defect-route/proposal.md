# Proposal

Written on 16 December 2026, and corrected on 21 December 2026 against the code and the specs, once `add-qa-skip-check` was archived and `vocab` #53 was released to production. #53 is the evidence for this change, not open work. This is the fourth and last change of M4.5, after `fix-qa-run-gaps`.

## Why

`vocab` issue #53 (browse a trajectory's words) escalated three times in Build between 15 and 16 December 2026. Each time the task's code was right and its committed test was wrong. The implementer found the defect each time, but it may not write tests. It spent its attempts and escalated, or it bent the source code to fit the test.

- **Task 1.2.** The test's SQLite fixture helper made about 5,500 inserts without a transaction, so "Large trajectory is paged" took about 40 s and hit Vitest's 5 s timeout. `uploads-handler.test.ts` builds a file of the same size inside one transaction in about 2 s.
  - The red gate accepted the test (test-author attempt 3). Whether it failed there by its timeout is not recorded.
  - The classifier labelled the first failure `flaky`, citing load. The gates-only rerun on the same patch timed out the same way, and the classifier labelled it `flaky` again, still citing load. That second `flaky` counted as `bug`.
  - Three implementer sessions followed, each naming the helper as the cause and the fix in its `notes`. Nothing in the build loop reads an implementer's `notes`. The task escalated.
  - The owner fixed the test by hand (`vocab` commit `03ff7c7`).
- **Task 1.5.** The test's fetch mock parsed the relative `"/config.json"` with `new URL()` and no base, which throws. A second test matched `/English/`, which the trajectory's name also matches.
  - Five sessions said so. The owner's `/resume` guidance, "You are allowed to fix the test", could not take effect, because the implementer's writable paths exclude tests.
  - The sixth session passed by working around both defects in source code. It added an absolute-URL fallback to `config.ts`, and it split the language name's first letter into its own `<span>`.
- **Task 1.8.** The same base-less `new URL()` was in a new test's assertion. Three sessions diagnosed it, and the task escalated.
  - The owner fixed both test files and removed the `<span>` by hand (`vocab` commit `171715b`).
  - With that fix, implementer 3's last patch passes all 73 web tests unchanged.

The build loop knows two ways out of a failed green gate: run the implementer (or its gates) again, or leave the task, for Design or the owner. Only a review finding of `kind: test` can send a task back to its test author (`add-reviewer`). In Build there is no such route, so a wrong test costs three sessions and an owner's time. It can also leave a workaround in the source code that only Review might catch. And the gates and the classifier read a test's own slowness as load.

This change merges two proposals for the same problem: `add-test-fault-route` (15 December, task 1.2 only), whose implementer-reported `testFault` field it drops in favour of a classifier label, and this one. It keeps from the first the worker's rule for a repeated failure, the red gate's timeout check, the test author's prompt on fast fixtures and the implementer's notes in the escalation.

## What Changes

- **A new classifier label, `test-defect`.** It means the implementer's green gate failed because of the task's own tests, not its code. A wrong mock, fixture or helper, a query that any correct page would also match, or a test whose own setup outlasts its timeout. Or a test that cannot pass without breaking another test or the spec.
  - It applies only to a failed green gate of an implementer attempt.
  - The review, QA and deploy overlays say it does not fit them. If returned there anyway, it is recorded as `bug`: a fix round for a review or a QA report, and an escalation for a deploy.
- **More evidence for the classifier.** The classifier's input also holds:
  - the implementer's notes, fenced as untrusted data like the gate output
  - for a gates-only rerun after `flaky`, the previous failure's checks, with a statement that the same patch ran again
  - for the last patch checked again on corrected tests (below), that it is one, and the test author's notes

  Its prompt says that a failure repeated on the same patch is not `flaky`, and that a test that times out every time is slow, not loaded.
- **A failure that repeats on the gates-only rerun is never `flaky`.** A second `flaky` counts as `bug` already. What is new is what the roles are told:
  - The worker, not the classifier, decides that it repeated: a test, a missing scenario or a whole check failed in both runs of the same patch.
  - The classifier is told so, since the cause may be `test-defect`.
  - A `flaky` label on a repeated failure is recorded as `bug`, and the evidence says that the failure repeated on the same patch and is not load.
- **Implementer prompt.** When the implementer finds that a test of its task is wrong, it says so in its notes: the file, the test, why, and the fix. It never changes source code only to satisfy a wrong test.
- **Routing on `test-defect`.**
  1. The task goes back to its test author. The test author's input holds the failing checks, the classifier's evidence, the implementer's notes and the implementer's last patch, as untrusted data.
  2. The test author fixes its tests on the change branch, which holds the task's tests but none of its code, since a failed implementer patch is never committed. Outside a fix round, the fixed tests must still fail there, for the right reason. Tests that pass without the patch are refused, and no longer count as a task built already, unless the patch is empty. In a fix round the task's code is on the branch, so the red gate keeps its fix-round form and Review judges the tests.
  3. A passed attempt commits the fixed tests.
  4. The worker then runs the green gates only, on the implementer's last patch over the fixed tests. If they pass, that patch is committed with the task's tick, and no implementer session runs. If they fail, the failure is classified and routed like any other. If the patch no longer applies, the implementer runs, told so.
- **Limits.**
  - A task goes back to its test author at most twice, counted since its plan, its reopening or the `/resume` of an escalation. A third `test-defect` escalates, naming the tests and the evidence.
  - After each return, the implementer's 3 attempts and the test author's 3 attempts count again from the return, as they do after a review reopens a task.
  - The gates-only run after a return counts toward no limit.
- **`/resume` guidance waits for a session.** A gates-only run no longer uses it up: the next test author or implementer gets it.
- **A timeout is not a red failure.** In `red` mode, in a fix round too, a test of the task whose only failure is a timeout of the test or its hooks fails the red gate, and the output names the test and says why. The test author's next attempt gets that output, as for any failed red gate. A test must fail on what it checks, quickly; one that runs past its timeout against a stub would do the same against slow code.
- **The test author's prompt asks for fast fixtures.** Large fixtures are built in bulk, such as SQLite inserts inside one transaction, and each test finishes well within the target's default timeout. Raising a test's timeout is not the fix. The prompt says it generally, without naming a target's files.
- **Escalation comment.** A task's escalation quotes the last implementer's notes, so the owner sees the cause it named. Since they can now reach a public issue, the build container redacts the model credential from a role's result. An escalation of a task that went back to its test author names how many times it did.
- **No migration.** The ledger stores the classification as JSON, so the new label needs none. The notes of a failed attempt stay in the artifact store, where they are today: the ledger refuses a result on a failed attempt.
- **M4.5 closes with this change.** It has four: `add-release-checks` and `add-qa-skip-check` (done), `fix-qa-run-gaps`, and this one. M6 is next.

## Out of scope

- **An implementer-reported fault field.** `add-test-fault-route`'s `testFault` result. The classifier sees the implementer's notes, and one label routes the task whoever spotted the defect.
- **Other red gate failure reasons.** Apart from a timeout, the red gate does not check why the new tests fail. In task 1.5 they failed because the mock crashed and sign-in broke, not because the page was missing. That is a `gates` change of its own. Nor does it time tests, or lower their timeout. So a fixture that blocks synchronously before the stub throws still passes the red gate, since Vitest reports the stub's error and no timeout; the new route catches it at the green gate.
- **Owner-directed routing.** A `/resume` that sends a task to its test author, or guidance that widens a role's writable paths. The owner's guidance still goes to the next role, which after a `test-defect` escalation is the test author.
- **Test author failures.** Classifying a test author's red-gate failures, and contract tasks, which are not classified (`add-contract-tasks`). The test author reporting that the implementer is at fault: the green gate already decides that.
- **Hints for one target in a role's prompt**, such as naming `vocab`'s `uploads-handler.test.ts`. Role prompts stay target-neutral.
- **Budget enforcement.** Enforcing the work item's budget in Build. A task can now take up to 9 implementer and 9 test-author sessions before it escalates, against 3 and 3 today: about $45 at the roles' caps, against `vocab`'s $50 per work item in `subscription` mode. M6 enforces the budget.
- **Repairing #53.** Its three tests were fixed by hand, and it is released.
- **Workarounds already committed.** Removing the absolute-URL fallback in `vocab`'s `config.ts`.
- **The red gate not seeing a contradiction** between new and existing tests, found in M4's exit run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: the build loop's route back to the test author and its limits, the check of the implementer's last patch on the corrected tests, resuming a return, the repeated failure on a gates-only rerun, and the escalation comment
- `roles`: the classifier's `test-defect` label, input and prompt; the implementer's prompt; the test author's prompt (fixtures) and input (the returned task's evidence); the bounds and the redaction of what a role passes on
- `gates`: the red gate refuses a test of the task whose only failure is a timeout, and a returned task's tests that pass without the patch

## Impact

- **Code:** `factory/artifacts` (the classification's label, a build failure reason, a gate problem), `factory/orchestrator` (`step.ts` and its history: the route, the check of the last patch, the limits, the rerun rule, the escalation; `resume.ts`; the unfit label in Review, CheckQA and CheckTest), `factory/worker` (`build.ts`: the returned input, a patch that does not apply, redaction), `factory/roles` (`implementer.md`, `test-author.md`, `failure-classifier.md` and its overlays, the prompt builders), and `factory/gates` (the red check, from Vitest's report).
- **Documents:** an amendment to ADR 0017, whose route for a finding of kind `test` this extends to the build loop, a line in ADR 0016, the brief's sections 3, 7 and 8, the M4 document's section 12, and `CLAUDE.md`.
- **No** new task definition, image stage, IAM, secret, migration or dependency. The worker and build images change, so it needs a deploy. `vocab` does not change.
- **Cost:** a returned task costs one more test-author session and a gates-only run, at most twice per task. It saves the implementer sessions and the escalations that #53's tasks 1.2, 1.5 and 1.8 used.
