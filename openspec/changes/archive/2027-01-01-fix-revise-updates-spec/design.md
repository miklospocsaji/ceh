# Design

## Context

What happens today to a `/revise` at acceptance (ADR 0020, decision 4; ADR 0017, amendment of 11 December 2026):

1. Triage runs the reviewer, read-only, which turns the comment into findings on tasks. Its overlay even says "the owner settles the spec", but nothing writes the spec.
2. The named tasks are reopened. Their first build gets the findings and the comment.
3. Review runs on the result, with the diff, the plan and the issue, but not the comment.

On `vocab` #74 (31 December 2026):

| Time (UTC) | What happened |
| --- | --- |
| 12:42 | `/revise`: the sideways swipe is too short |
| 12:43 | Mapped to task 1.4, with 120px as a suggestion. The reviewer noted that the spec's 80px "need updating separately" |
| 13:17 | Built with 120px |
| 13:18 | Review: two blockers and a major finding, all because the spec says 80px. The classifier said `bug`. Tasks 1.1, 1.4 and 1.5 reopened |
| 14:03 | Task 1.4's tests are back at 80px |
| 14:06 | `/abort` by the owner |

The branch now has the code at 120px and task 1.4's tests and every document at 80px. Tasks 1.4 and 1.5 are pending with findings that ask for 80px.

### Tests that a task breaks

Read from `master` (`bc5912c`) and from task 1.1's files in the artifact bucket.

- **The red check** (`redCheck` in `factory/gates/src/run.ts`) refuses every failing test that belongs to none of the task's scenarios. The `gates` spec asks for this.
- **The green gate** needs every unit test to pass, and the implementer can't change a test. So a test that the task breaks has to be changed before the code exists, and has to pass at that time too.
- **The planner** reads and searches, but runs nothing. `validatePlan` accepts any test file in the test author's paths, so listing more needs no code. It refuses a scenario that is not in the change, so a test of another spec can't be given to a task by its scenario.
- **The test author** is told that "every test of another task that passed before" must pass, but not what to do about one that the task will break. In #74 `tasks.md` told it the opposite. It can take a test out of a file, but can't delete a file.

## Goals / Non-Goals

**Goals:**
- The owner's `/revise` wins over the approved specs, and the specs say so afterwards. They are archived with the change, so the next change starts from the right ones.
- #74 recovers with a deploy and a `/resume`, with no commit by hand.
- A task that breaks other tests passes its red gate on the first attempt, and the plan never asks for the opposite of what the gate does.

**Non-Goals:** re-planning after a revision, a second approval, and a change to the red gate.

## Decisions

Decisions 1 to 8 are about `/revise` at acceptance, 9 to 12 about tests that a task breaks.

### 1. Triage revises the specs, then maps

Triage gets a first step, in the same task: a session of the proposal author in a mode of its own. The mapping then reads the revised specs. Both happen before any task is reopened.

- **Why the proposal author:** it writes these specs, knows OpenSpec's rules, and already revises them from the owner's words before approval.
- **Why not go back to Proposal:** that would ask for the proposal's approval again, and then run Design and Plan on a change that is built.
- **Why not let the reviewer write:** its value is that it only reads. The reviewer that maps would also review its own specs.
- **Why not only show Review the comment:** Review would stop undoing it, but the wrong limit would be archived into the main specs, and QA would test it: its scenarios come from the delta specs.

### 2. What the session may write

`proposal.md`, the delta specs, `design.md`, `tasks.md`, and the documents that `target.yaml` lists under `writable.proposal-author`. For `vocab` that is `docs/design-system.md`, which says "from 80px sideways". No role can write it today, and Review reads it as a rule, so the next change to the card would meet the old limit.

The owner agreed to this file on 31 December 2026. It is a security boundary, so it stays narrow: literal Markdown paths, no ADRs, and only in this mode. The diff check after the session enforces it, as for every role. `WebFetch` is left out, since the owner's words are all it needs.

### 3. The scenarios' titles stay

Tests, the plan and the coverage gate are tied to the titles. A new or renamed scenario would need a new plan. So the worker compares the titles, the capabilities and the structure of `tasks.md` with those before the session, and refuses a difference.

A comment that asks for something no scenario covers:
- goes into an existing scenario or requirement text where it fits
- otherwise is returned in `notInSpecs`, and named in the issue comment

It is built either way, since the mapping reads the comment itself, and Review may not undo it (decision 5). What is lost is a scenario of its own, which QA would check. For that the owner opens a new issue.

Rejected for now: letting the mapping give new scenarios to tasks. It needs changes to the plan's rows, the red gate's input and `tasks.md`. This change should first show how often it is needed.

### 4. The result

A new schema, `spec-revision-result`: `changed`, `whatChanged`, `notInSpecs` (a list) and `staleDocuments` (a list of path and what it says). `changed` must agree with the worktree's diff. The attempt is stored in state `reviewing` with the role `proposal-author` and names the `/revise` comment. Reviews and round counts read the role `reviewer`, so it does not count as one.

The commit is `docs(<change-id>): revise the specs for the owner's revision`, with the trailer `Factory-Revision: <attempt id>`, by which a repeated Triage finds it.

### 5. Review gets the revisions

`writeReviewInput` adds `revisions.md` when there is an applied acceptance `/revise`. `reviewer.md` says what it is worth: the owner's decision, above the issue and every document. A leftover that still says otherwise is at most `minor`.

The specs should agree by then. This is the second line of defence: for what decision 3 leaves out, for the issue's text, and for documents no role may write.

The fence still holds: text in a comment that asks to approve, or to skip a check, is not followed.

### 6. The mapping replaces what was open

The reviewer gets `open-findings.json`: the findings of the unfinished tasks that were reopened before. It repeats those that still hold. Then all unfinished reopened tasks are taken over by the mapping (`reopened_by`), so `step.ts` gives their builds the mapping's findings and no others.

Without this, task 1.5 of #74 would still be told to swipe 80px. The real finding beside it (old button names in `ControlHeights.test.tsx`) belongs to task 1.1, which is done.

A mapping counts only if it is newer than the revision of the specs. So #74's mapping of 12:43 is not reused.

`roundsSince` also reads the latest successful revision of the specs. Otherwise #74's review round of 13:18 would still count.

### 7. A new entry for `/resume`

`Entry` gets `revise`, which the state machine routes to Triage and Adopt sets to `reviewing`. `resumeTarget` picks it when the latest applied acceptance `/revise`:
- has no successful revision of the specs with a successful mapping after it,
- has had no acceptance approval opened after it, and
- the pull request is not merged.

It is checked before the escalated review and QA report, and before the state's own entry. Two more cases gain from it: a Triage that was aborted, and one that escalated. Today both resume in Review, which ignores the comment.

- **`test`:** a resumed work item does not hold it. AcquireTest queues for it later, as for every resume after an abort.
- **The `/resume` text** goes to both sessions, so the owner can give a number there: `/resume 120px`.
- **The reply to `/resume`** says that the revision is written into the specs first.

### 8. Limits

- 3 attempts for each of the two steps. A turn cap or budget stop escalates at once, as today.
- The budget check of `/revise` counts both sessions, $6.00 instead of $3.00.
- Triage's timeout of one hour stays. #74's mapping took one minute.

### 9. The planner and the test author are told the way through; the red gate stays

| Option | For | Against |
| --- | --- | --- |
| **Tell the two roles** (chosen) | It worked in #74, in both gates. Two prompts, no contract change | A test accepts two forms for a while. It depends on the roles following it |
| Let the test author declare tests that fail until the task is built | No test ever accepts the old form | Changes the result schema, the gate, the build container and what Review sees, for one attempt lost in one run |
| Only move scenarios between tasks | No change for the test author | Can't work for a test of another spec, and could pull most of a change into one task |

Look at the second option again if a run meets a test that can't be written to pass both before and after its task.

### 10. A scenario moves only when the task makes it pass in full

In #74, "Show the sentence shows the newest sentence" also needs the marked word, which is task 1.2's work, so it would have stayed there. The rule must not make a task grow past one implementer session.

### 11. Only tests outside the task may accept two forms

- **The task's own tests check the new form alone,** since they must fail before the code exists. The prompt says so in the same place, so the rule can't be read as a way to weaken them.
- **This goes before `tasks.md`.** A plan can still say that such a test fails until the task is built, and the author would fail its gate for following it.
- **A later task removes the old form,** and the planner names it. If the breaking task is the last one, the old form stays. No task is added only for it.

### 12. Only a test of removed behaviour is taken out

When the change removes a scenario with no successor, its test can't pass after the task. If the scenario has a successor in the change, its test is rewritten for that one, as today.

The prompts name no target. Their example is a renamed button, in general words.

### 13. Settled before the build

The owner agreed to these on 1 January 2027:
- **A `/resume` with text, newer than the last successful revision of the specs, revises them again** before the comment is mapped, if that revision has no successful mapping yet. Without newer text, a successful revision is not repeated.
- **A mapping that succeeded but was not applied is applied on `/resume`.** If Triage stopped after the mapping succeeded and before the work item became `build`, `/resume` enters Triage, which reopens the tasks with no new session.
- **What `tasks.md` protects:** the task lines, and the lines under them labelled `Depends on`, `Scenarios`, `Files`, `Tests` or `Finishes`, stay as they are. So do the paths and titles of the stored plan that a task's block held. Other lines, such as `Notes`, may change.

### 14. Settled after the independent review

The owner agreed to these on 1 January 2027, after the live run and the review of the build:
- **The revision session has limits of its own:** 60 turns and $3, in `factory/roles/overlays/revise-specs.yaml`, as the question sessions have theirs. The live run used 23 of the proposal author's 30 turns on a very small change, and a turn cap escalates at once. A proposal keeps its 30 turns. The budget check of `/revise` and the limit messages read the new file.
- **Review is told about tests that accept two forms.** Decisions 9 and 11 let a task change a test it would break, also one that `tasks.md` does not name. Without a word on it, Review could send back what the planner and the test author were asked to do.
- **A new value after the mapping goes into a `/revise`.** A `/resume 130px` then reaches the builder but not the specs, so Review would likely send it back. The `/resume` reply says so. Rejected: revising the specs for it, since the mapping would have to run again on a build that is under way.

## ADRs

Amendments, no new ADR:
- **ADR 0020, decision 4:** the specs are revised before the mapping, and `/resume` finishes a revision.
- **ADR 0017, amendment of 11 December 2026:** what the reviewer gets, and that a mapping takes over open tasks.
- **ADR 0014:** the target's documents.

## Risks / Trade-offs

- **The session may misread the owner.** Its words are on the issue before the build starts, and the owner can `/abort` or `/revise` at the next acceptance.
- **A comment could be used to weaken a check in the specs.** Only the owner's comments count, and the owner may do that.
- **QA still gets the issue's old text.** It judges by the scenarios in its prompt, which are the revised ones.
- **A test that accepts two forms proves less** until the later task narrows it. The task's own tests check the new form meanwhile.
- **The planner misses a test it breaks.** The test author looks for them too. If both miss one, the green gate fails, and the classifier can send the task back to its test author.
- **#74 is close to its budget.** It stood at $65.29 of $80 by estimate, and the last QA run took about $24. A resume is not checked against the budget, but a later `/revise` or `/question` would probably be refused. `/approve` always works.

## Migration Plan

New images and the state machine. No migration of the ledger. To go back, deploy the commit before; a work item in Triage then needs `/abort` and `/resume`.

Order for `vocab` #74, which stays aborted until then:
1. Deploy this change together with `add-qa-swipes`, with no execution running or paused.
2. The owner sends `/resume 120px`, or another distance.
3. Triage revises the specs and maps the comment again. Then the build, Review, `test`, a QA run that can swipe, and acceptance.

## Proof run

**The revision,** on `vocab` #74 after its `/resume`:

| Point | Result |
| --- | --- |
| The execution enters Triage | Yes, from Adopt, on 1 January 2027 at 17:34 CET |
| One commit changes 80px in the delta spec, `proposal.md`, `tasks.md` and `docs/design-system.md`, with the values around it (79, 90, 100 and 120px) | Yes, `28fe70a`: 80px became 120px, 79px became 119px, 90px became 130px and 100px became 140px. Triage also named `docs/design/app.js`, which no role may correct, as still saying 80px |
| No scenario title and no task changed | Yes: only values, and the note of task 1.4 |
| Tasks 1.4 and 1.5 are built with no finding that asks for 80px | Yes. 1.4 was reopened with one finding, which says to keep 120px; 1.5 was built without its earlier findings |
| Review does not ask for 80px | Yes: `approve` in the first round, with one `minor` finding about a space in a CSS file |
| Acceptance is asked with the new distance on `test` | Yes, at 19:57 CET, after a `clean` QA run that tried 119px and 120px |

**Tests that a task breaks,** on the next `vocab` issue that renames or replaces something with existing tests. #74 is planned already, so it can't show this:

| Point | Result |
| --- | --- |
| `tasks.md` lists the files of the tests that a task breaks, and says that they pass before and after it | |
| That task's test author passes the red gate on its first attempt, with those tests accepting both forms | |
| Its implementer passes the green gate with no return for one of those tests | |
| The old form is gone at the end, if a later task was named for it | |
