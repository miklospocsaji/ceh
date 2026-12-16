# Proposal

## Why

`vocab` issue #53 (browse a trajectory's words) escalated three times in Build between 15 and 16 December 2026. Each time the task's code was right and its committed test was wrong. The implementer found the defect each time, but it may not write tests. It spent its attempts and escalated, or it bent the source code to fit the test.

- **Task 1.2.** The test's SQLite fixture helper made about 5,500 inserts without a transaction, so "Large trajectory is paged" took about 40 s and hit Vitest's 5 s timeout.
  - The classifier labelled the first failure `flaky`, and the gates-only rerun on the same patch timed out the same way.
  - Three implementer sessions followed, each naming the helper as the cause and the fix. The task escalated.
  - The owner fixed the test by hand (`vocab` commit `03ff7c7`).
- **Task 1.5.** The test's fetch mock parsed the relative `"/config.json"` with `new URL()` and no base, which throws. A second test matched `/English/`, which the trajectory's name also matches.
  - Five sessions said so. The owner's `/resume` guidance, "You are allowed to fix the test", could not take effect, because the implementer's writable paths exclude tests.
  - The sixth session passed by working around both defects in source code. It added an absolute-URL fallback to `config.ts`, and it split the language name's first letter into its own `<span>`.
- **Task 1.8.** The same base-less `new URL()` was in a new test's assertion. Three sessions diagnosed it, and the task escalated.
  - The owner fixed both test files and removed the `<span>` by hand (`vocab` commit `171715b`).
  - With that fix, implementer 3's last patch passes all 73 web tests unchanged.

The build loop knows two ways out of a failed green gate: retry the implementer, or leave the task. Only a review finding of `kind: test` can send a task back to its test author (`add-reviewer`). In Build there is no such route, so a wrong test costs three sessions and an owner's time. It can also leave a workaround in the source code that only Review might catch.

## What Changes

- **A new classifier label, `test-defect`.** It means the implementer's green gate failed because of the task's own tests, not its code. A wrong mock, fixture or helper, a query that any correct page would also match, or a test whose own setup outlasts its timeout. Or a test that cannot pass without breaking another test or the spec.
  - It applies only to a failed green gate of an implementer attempt.
  - The review, QA and deploy overlays say it does not fit them. If returned there anyway, it counts as `bug` for a review or a QA report, and as a non-`infra` kind for a deploy, which escalates.
- **More evidence for the classifier.** The classifier's input also holds:
  - the implementer's notes, fenced as untrusted data like the gate output
  - for a gates-only rerun after `flaky`, the previous failure's checks, with a statement that the same patch ran again

  Its prompt says that a failure repeated on the same patch is not `flaky`.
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
- **Escalation comment.** An escalation of a task that went back to its test author names how many times it did.
- **No migration.** The ledger stores the classification as JSON, so the new label needs none.

Affected capabilities: `orchestration` (the build loop's routing and limits) and `roles` (the classifier's label, input and prompt; the implementer's and test author's prompts and inputs).

Milestone: M4.5. M4.5 is still only proposed (brief section 7), so adding this change to its scope is the owner's decision.

## Out of scope

- **Red gate failure reasons.** The red gate does not check why the new tests fail. In task 1.5 they failed because the mock crashed and sign-in broke, not because the page was missing. That is a `gates` change of its own.
- **Owner-directed routing.** A `/resume` that sends a task to its test author, or guidance that widens a role's writable paths. The owner's guidance still goes to the next role, which after a `test-defect` escalation is the test author.
- **Test author failures.** Classifying a test author's red-gate failures, and contract tasks, which are not classified (`add-contract-tasks`).
- **Budget enforcement.** Enforcing the work item's budget in Build. A task can now take up to 9 implementer sessions, against 3 today.
- **Repairing #53.** Its three tests are already fixed by hand.
- **Workarounds already committed.** Removing the absolute-URL fallback in `vocab`'s `config.ts`.
