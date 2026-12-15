# Proposal

## Why

When a task's test is wrong, the build loop has no way to say so: it retries the implementer until the work item escalates. `vocab` #53 (`add-browse-a-trajectory-s-words`) escalated on 15 December 2026 this way, on task 1.2:

- The test author's "Large trajectory is paged" builds a SQLite file with 5,500 inserts, each its own commit. It took about 40 seconds, against Vitest's 5-second default timeout. `uploads-handler.test.ts` builds a file of the same size inside one transaction in about 2 seconds.
- The red gate accepted the test (test-author attempt 3). Whether it failed there by its timeout is not recorded.
- Implementer attempt 1 failed only that test, by its timeout. The classifier labelled it `flaky`, citing load, and the gates-only rerun (attempt 2) failed the same test the same way. The classifier labelled that `flaky` again, which now counts as `bug`, and its evidence still said "load".
- Implementer attempts 3 and 4 failed the same way. All three implementer sessions named the cause in their `notes`, quoting `uploads-handler.test.ts` and the fix. Nothing reads an implementer's `notes` in the build loop, and the implementer may not edit tests, so the work item escalated with no change to the test.

The reviewer can already send a task back to the test author with a finding of kind `test` (`add-reviewer`). The build loop needs the same route, and the gates and the classifier should stop reading a test's own slowness as load.

## What Changes

- **The implementer can report a test at fault.** Its result gets a `testFault` field: the tests it believes wrong and why, or `null`. When its green gate fails only in those tests, and every other check passes, the task goes back to the test author with the implementer's report and the gate output, as a review finding of kind `test` does. The test author fixes the tests, which pass the red gate again, or keeps them and says why, which the implementer's next attempt gets.
  - It happens at most once per task, so the two roles cannot pass a task back and forth.
  - The implementer attempt counts toward its 3 attempts, and the test author's attempt toward its 3.
  - A report whose named tests are not the only failures is ignored: the failure is classified as today.
- **A failure that repeats on the gates-only rerun is not `flaky`.** When the rerun fails in the same tests as the session it re-checks, the worker counts it as `bug` with no second classifier call. Its evidence says that the failure repeated on the same patch and is not load. The classifier's prompt also says that a test that times out every time is slow, not flaky.
- **The classifier and the escalation see the implementer's notes.** The classifier gets the implementer's `notes` and `testFault`, fenced as untrusted data, and a task's escalation comment quotes the last implementer's notes, so the owner sees the cause it named.
- **A timeout is not a red failure.** In `red` mode, a new test whose only failure is a timeout fails the red gate, and the output names the test and says why. The test author's next attempt gets that output, as for any failed red gate. A test must fail on what it checks, quickly; one that runs past its timeout against a stub would do the same against slow code.
- **The test author's prompt asks for fast fixtures.** Large fixtures are built in bulk, such as SQLite inserts inside one transaction, and each test finishes well within the target's default timeout. Raising a test's timeout is not the fix. The prompt says it generally, without naming a target's files.
- **M4.5 has two changes.** The brief and `CLAUDE.md` say so, and M4.5 closes when both have shipped.

Out of scope:
- A new classifier label for a test at fault. The implementer's report and the deterministic rerun rule cover it, with the labels and routes that exist (design).
- The test author reporting that the implementer is at fault: the green gate already decides that.
- Hints for one target in a role's prompt, such as naming `vocab`'s `uploads-handler.test.ts`. Role prompts stay target-neutral.
- Timing tests in the red gate, or a lower timeout during it.
- Resuming `vocab` #53: once this change is deployed, the owner `/resume`s it with guidance on the test.
- The red gate not seeing a contradiction between new and existing tests, found in M4's exit run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: the build loop's route back to the test author, the repeated failure on a gates-only rerun, and the implementer's notes in the escalation
- `roles`: the implementer's `testFault` result, what the classifier is given and told about repeated timeouts, and the test author's prompt on fixtures
- `gates`: the red gate refuses a new test whose only failure is a timeout

## Impact

- **Code:** `factory/artifacts` (the implementer's result), `factory/orchestrator` (`step.ts`: the history, the route and the rerun rule; the escalation), `factory/roles` (`implementer.md`, `test-author.md`, `failure-classifier.md`, the classifier's prompt builder), and `factory/gates` (the red check, from Vitest's report).
- **Documents:** an amendment to ADR 0017, whose route for a finding of kind `test` this extends to the build loop, the brief's section 7, and `CLAUDE.md`.
- **No** new task definition, image stage, IAM, secret, migration or dependency. The worker and build images change, so it needs a deploy. `vocab` does not change.
- **Cost:** a task sent back costs one more test-author session, at most once per task. It saves the implementer sessions and the escalation that #53's task 1.2 used.
