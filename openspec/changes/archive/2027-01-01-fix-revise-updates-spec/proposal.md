# Proposal

The run of `vocab` #74 showed two gaps in the factory, and this change closes both. It holds what was drafted as `fix-plan-broken-tests`, merged on 31 December 2026 by the owner's decision.

## Why

### A `/revise` at acceptance is undone

At acceptance of `vocab` #74 the owner asked for a longer swipe. The factory built it (80px became 120px), and then its own Review called that a blocker and sent the tasks back to 80px.

Nobody was wrong by their own instructions:
- **No role may change the specs at this stage.** Triage runs the reviewer, which only reads, and the build roles can't write the change's folder. So the spec still said 80px.
- **Review never sees the owner's comment.** It gets the diff, the plan and the issue, which all said 80px.

Any `/revise` that contradicts the approved specs ends this way. The only way out today is a commit by hand on the target's branch.

### A task that breaks other tests fails its red gate

Task 1.1 of #74 renamed the practice page's buttons, which three tests outside the task press: one of task 1.2, one of task 1.3 and one of the `navigation` spec, which the change leaves alone. The planner wrote that these tests "must change now too", and the test author did so. The red gate refused them, since only tests of the task's own scenarios may fail.

The second attempt made the three tests accept the old and the new names, and passed. So there is a way through, but no role was told of it. It cost one attempt of about 17 minutes. An author that doesn't find it uses up its 3 attempts, and the work item escalates.

## What Changes

**For `/revise` at acceptance:**

- **A `/revise` at acceptance first revises the specs.** Triage starts with a session of the proposal author, which changes what the comment contradicts: the delta specs, `proposal.md`, `design.md` and the notes in `tasks.md`. One bot commit holds it, and the issue comment says what changed.
- **Documents the target names can be corrected too.** For `vocab` that is `docs/design-system.md`, which states the swipe distances.
- **Then the reviewer maps the comment onto the tasks,** as today, but against the revised specs. It also gets the findings of tasks that are still open, and keeps only those that still hold.
- **Review sees the owner's revisions** and may not ask to undo one.
- **`/resume` finishes a revision that never reached the specs.** A work item stopped after such a `/revise`, as #74 is, goes through Triage first, so no commit on the target is needed.

**For tests that a task breaks:**

- **The planner looks for them** in the whole repository and lists their files among that task's tests. The task gets such a test's scenario if it can make it pass in full. For any other, the plan says that the test must pass before and after the task.
- **The test author keeps them passing** on the old and on the new code, and weakens nothing else in them. The task's own tests accept only the new form.
- **A test of behaviour that the change removes goes** in the task that removes the behaviour.
- **The old form is cleaned up** by a later task that the plan names, when there is one.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: Triage's new first step, its comment and limits, and where `/resume` enters
- `roles`: the proposal author's revision at acceptance, what the reviewer gets and is told, and the target's documents; what the planner and the test author are told about tests that a task breaks

## Out of scope

- **New, removed or renamed scenarios.** The revised change keeps its scenarios' titles, since the plan and the tests are tied to them. What does not fit is named in the issue comment, and is still built and protected from Review (`design.md`, decision 3).
- **Changes to the contracts or a new design.** A revision that needs one takes the existing route for a design flaw.
- **A new approval of the revised specs.** The owner sees what changed, can `/abort`, and accepts the result anyway.
- **The issue's text.** The factory does not edit what the owner wrote.
- **`/revise` on a proposal or a design,** which already works.
- **The red gate.** It still refuses every failing test that is not the task's own (`design.md`, decision 9).
- **A check in code of which tests a plan will break.** The runner can't tell that from a plan.

## Impact

- **Code:** `factory/orchestrator/src/triage.ts`, `intake.ts`, `entries.ts`, `resume.ts`, `review.ts`, `state-machine.ts` and `commands/`; `factory/roles` (a mode of the proposal author with its overlay, `reviewer.md`, `overlays/revise.md`, `planner.md`, `test-author.md`); a result schema in `factory/artifacts`; `factory/target` and `targets/vocab/target.yaml`.
- **Security:** the proposal author can write one more file of the target, only in this mode and only if `target.yaml` names it (`design.md`, decision 2).
- **Infrastructure:** the state machine gets one more entry for a resume. No new task, secret, right or migration.
- **Cost:** one more session per `/revise`, at most $3.00 per attempt.
- **Documents:** amendments to ADR 0017 and ADR 0020, and `CLAUDE.md`.
- **Deploy:** new images and the state machine, with no execution running or paused.
