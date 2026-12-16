# Proposal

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

The build loop knows two ways out of a failed green gate: retry the implementer, or leave the task. Only a review finding of `kind: test` can send a task back to its test author (`add-reviewer`). In Build there is no such route, so a wrong test costs three sessions and an owner's time. It can also leave a workaround in the source code that only Review might catch. And the gates and the classifier read a test's own slowness as load.

This change merges two proposals for the same problem: `add-test-fault-route` (15 December, task 1.2 only), whose implementer-reported `testFault` field it drops in favour of a classifier label, and this one. It keeps from the first the worker's rule for a repeated failure, the red gate's timeout check, the test author's prompt on fast fixtures and the implementer's notes in the escalation.

## What Changes

- **A new classifier label, `test-defect`.** It means the implementer's green gate failed because of the task's own tests, not its code. A wrong mock, fixture or helper, a query that any correct page would also match, or a test whose own setup outlasts its timeout. Or a test that cannot pass without breaking another test or the spec.
  - It applies only to a failed green gate of an implementer attempt.
  - The review, QA and deploy overlays say it does not fit them. If returned there anyway, it counts as `bug` for a review or a QA report, and as a non-`infra` kind for a deploy, which escalates.
- **More evidence for the classifier.** The classifier's input also holds:
  - the implementer's notes, fenced as untrusted data like the gate output
  - for a gates-only rerun after `flaky`, the previous failure's checks, with a statement that the same patch ran again

  Its prompt says that a failure repeated on the same patch is not `flaky`, and that a test that times out every time is slow, not loaded.
- **A failure that repeats on the gates-only rerun is never `flaky`.** The worker, not the classifier, decides that it repeated: the rerun fails in the same checks as the session it re-checks. The classifier is still called, since the cause may be `test-defect`, but a `flaky` label on a repeated failure counts as `bug`, and the worker's record says that the failure repeated on the same patch and is not load.
- **Implementer prompt.** When the implementer finds that a test of its task is wrong, it says so in its notes: the file, the test, why, and the fix. It never changes source code only to satisfy a wrong test.
- **Routing on `test-defect`.**
  1. The task goes back to its test author. The test author's input holds the failing checks, the classifier's evidence, the implementer's notes and the implementer's last patch.
  2. The test author fixes its tests on the change branch, which holds the task's tests but none of its code, since a failed implementer patch is never committed. Its red gate runs as for any test author: the fixed tests must still fail there, for the right reason, so a fix cannot weaken them.
  3. A passed attempt commits the fixed tests.
  4. The worker then runs the green gates only, on the implementer's last patch over the fixed tests. If they pass, that patch is committed with the task's tick, and no implementer session runs. If they fail, the implementer runs with that evidence.
- **Limits.**
  - A task goes back to its test author at most twice. A third `test-defect` escalates, naming the tests and the evidence.
  - After each return, the implementer's 3 attempts and the test author's 3 attempts count again from the return, as they do after a review reopens a task.
  - The gates-only run after a return counts toward no limit.
- **A timeout is not a red failure.** In `red` mode, a new test whose only failure is a timeout fails the red gate, and the output names the test and says why. The test author's next attempt gets that output, as for any failed red gate. A test must fail on what it checks, quickly; one that runs past its timeout against a stub would do the same against slow code.
- **The test author's prompt asks for fast fixtures.** Large fixtures are built in bulk, such as SQLite inserts inside one transaction, and each test finishes well within the target's default timeout. Raising a test's timeout is not the fix. The prompt says it generally, without naming a target's files.
- **Escalation comment.** A task's escalation quotes the last implementer's notes, so the owner sees the cause it named. An escalation of a task that went back to its test author names how many times it did.
- **No migration.** The ledger stores the classification as JSON, so the new label needs none.
- **M4.5 has two changes**, `add-release-checks` and this one. The brief and `CLAUDE.md` say so, and M4.5 closes when both have shipped.

## Out of scope

- **An implementer-reported fault field.** `add-test-fault-route`'s `testFault` result. The classifier sees the implementer's notes, and one label routes the task whoever spotted the defect.
- **Other red gate failure reasons.** Apart from a timeout, the red gate does not check why the new tests fail. In task 1.5 they failed because the mock crashed and sign-in broke, not because the page was missing. That is a `gates` change of its own. Nor does it time tests, or lower their timeout.
- **Owner-directed routing.** A `/resume` that sends a task to its test author, or guidance that widens a role's writable paths. The owner's guidance still goes to the next role, which after a `test-defect` escalation is the test author.
- **Test author failures.** Classifying a test author's red-gate failures, and contract tasks, which are not classified (`add-contract-tasks`). The test author reporting that the implementer is at fault: the green gate already decides that.
- **Hints for one target in a role's prompt**, such as naming `vocab`'s `uploads-handler.test.ts`. Role prompts stay target-neutral.
- **Budget enforcement.** Enforcing the work item's budget in Build. A task can now take up to 9 implementer sessions, against 3 today.
- **Repairing #53.** Its three tests are already fixed by hand.
- **Workarounds already committed.** Removing the absolute-URL fallback in `vocab`'s `config.ts`.
- **The red gate not seeing a contradiction** between new and existing tests, found in M4's exit run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: the build loop's route back to the test author and its limits, the gates-only replay of the implementer's last patch, the repeated failure on a gates-only rerun, and the escalation comment
- `roles`: the classifier's `test-defect` label, input and prompt; the implementer's prompt; the test author's prompt (fixtures) and input (the returned task's evidence)
- `gates`: the red gate refuses a new test whose only failure is a timeout

## Impact

- **Code:** `factory/artifacts` (the classification's label, the test author's input), `factory/orchestrator` (`step.ts`: the route, the replay, the limits, the rerun rule; the escalation), `factory/roles` (`implementer.md`, `test-author.md`, `failure-classifier.md` and its overlays, the classifier's prompt builder), and `factory/gates` (the red check, from Vitest's report).
- **Documents:** an amendment to ADR 0017, whose route for a finding of kind `test` this extends to the build loop, the brief's section 7, `add-release-checks`' task 4.1 wording, and `CLAUDE.md`.
- **No** new task definition, image stage, IAM, secret, migration or dependency. The worker and build images change, so it needs a deploy. `vocab` does not change.
- **Cost:** a returned task costs one more test-author session and a gates-only run, at most twice per task. It saves the implementer sessions and the escalations that #53's tasks 1.2, 1.5 and 1.8 used.
