# Spec Delta

## MODIFIED Requirements

### Requirement: Failed tasks are classified and routed
After a failed green gate, the worker SHALL run the failure classifier and route the task on its label: `bug` and `flaky` retry the task, `test-defect` sends it back to its test author, `design-flaw` returns the change to Design, and `spec-ambiguity` and `infra` escalate as below. An implementer attempt that fails before the gates (turn cap, budget, diff check) SHALL count as `bug` without a classifier call.

#### Scenario: Spec ambiguity goes to the owner
- **WHEN** the classifier returns `spec-ambiguity`
- **THEN** the work item is `escalated`, and the issue gets a comment with the classifier's evidence as a question

#### Scenario: Infrastructure failure waits and retries
- **WHEN** the classifier returns `infra` for the third time in a task
- **THEN** the build ran again after a wait twice before, and now the work item is `escalated` with a comment naming the infrastructure failure

### Requirement: Bugs are retried with evidence
On `bug`, the worker SHALL retry the implementer with the gates' result and the classifier's evidence, up to 3 implementer attempts per task, counted again each time the task goes back to its test author, and then escalate. On the first `flaky` in a task, it SHALL re-run only the gates on the same patch; a later `flaky` SHALL count as `bug`.

#### Scenario: Bug is retried with evidence
- **WHEN** a task's green gate fails and the classifier returns `bug`
- **THEN** the implementer's next attempt has the failing checks' output and the classifier's evidence in its prompt, and the ledger records the failed attempt with its classification

#### Scenario: Three failed implementer attempts escalate
- **WHEN** a task's third implementer attempt fails its green gate with `bug`
- **THEN** the work item is `escalated`, the issue gets a comment with the task and the last gate output, and the execution ends failed

#### Scenario: Flaky failure re-runs the gates only
- **WHEN** the classifier returns `flaky` for the first time in a task
- **THEN** the build container re-runs the green gate on the same patch, and no implementer session runs

## ADDED Requirements

### Requirement: A test defect sends the task back to its test author
On `test-defect`, the next build SHALL be the test author's, from the branch head, which holds the task's tests and nothing of the failed patch. Its input SHALL hold the failed checks, the classifier's evidence, the implementer's notes and its patch, and in a fix round the findings too. A failed red gate SHALL retry it, up to 3 attempts, and then escalate. A passed one SHALL be committed as for any test author.

#### Scenario: Test defect goes to the test author
- **WHEN** a task's first implementer attempt fails its green gate and the classifier returns `test-defect`
- **THEN** the test author runs next, from the commit that holds its earlier tests, with the failed checks, the classifier's evidence, the implementer's notes and its patch in its input, and nothing of the patch is on the branch

#### Scenario: Test defect on the last attempt does not escalate
- **WHEN** a task's third implementer attempt fails its green gate and the classifier returns `test-defect` for the first time
- **THEN** the test author runs next, and the work item does not escalate

#### Scenario: Returned task in a fix round keeps its findings
- **WHEN** a task that a review reopened for a `code` finding gets the label `test-defect`
- **THEN** the test author's input holds the review's findings beside what the task was sent back with, and its red gate runs in the fix-round form

### Requirement: The last patch is checked again on the corrected tests
When a returned test author passes, the worker SHALL run only the green gates on the implementer's last patch, applied to the branch head. If they pass, the patch SHALL be committed with the task's tick. If they fail, the failure SHALL be classified and routed as any failed green gate. A patch that does not apply SHALL go to the implementer, without a classifier call. This run SHALL count toward no attempt limit.

#### Scenario: Corrected test passes with the last patch
- **WHEN** a returned test author passes its red gate, and the implementer's last patch passes the green gates on the corrected tests
- **THEN** no implementer session runs after the return, one commit holds the patch and the task's tick on top of the corrected tests, and the task is done

#### Scenario: Last patch that fails again goes to the implementer
- **WHEN** the last patch fails the green gates on the corrected tests and the classifier returns `bug`
- **THEN** an implementer session runs from the corrected tests, with the failed checks and the classifier's evidence in its input, and it may take 3 attempts

#### Scenario: Patch that no longer applies goes to the implementer
- **WHEN** the returned test author adds a stub for a file that the implementer's last patch creates
- **THEN** no classifier runs, nothing of the patch is committed, the failure does not count as `infra`, and an implementer session runs with evidence that the earlier patch does not apply to the corrected tests

#### Scenario: Unchanged tests are checked again
- **WHEN** a returned test author changes no file and its red gate passes
- **THEN** no commit is made, and the green gates run on the implementer's last patch at the branch head

### Requirement: Test returns are limited
A task SHALL go back to its test author for a test defect at most twice, counted since its plan, its last reopening or the last `/resume` that met the work item escalated. A third `test-defect` SHALL escalate the work item. After each return, the attempts of both build roles SHALL count again from 0; `infra` failures and the one `flaky` re-run SHALL NOT.

#### Scenario: Third test defect escalates
- **WHEN** a task that went back to its test author twice gets the label `test-defect` again
- **THEN** the work item is `escalated` with `stopped_in` `build`, no build runs, and the issue gets one comment with the task, the failed checks and the classifier's evidence, which says that the task went back to its test author twice

#### Scenario: Attempts count again after a return
- **WHEN** a task goes back to its test author after two failed implementer attempts, and its last patch then fails with `bug`
- **THEN** the implementer may make three more attempts before the work item escalates

#### Scenario: Resume after a third test defect starts with the test author
- **WHEN** a work item escalated on a third `test-defect` is resumed with `/resume The word count is per book`
- **THEN** the test author runs first, with that text as the owner's guidance and with what the task was last sent back with, and the task may go back twice more

### Requirement: An interrupted return goes on where it stopped
A return SHALL be derived from the ledger and the stored outcomes alone. A repeated step, or a `/resume` after an abort or an escalation, SHALL continue it: with the test author until its corrected tests are committed, and then with the check of the last patch. A task that is planned again or reopened SHALL start without it.

#### Scenario: Aborted check of the last patch runs again
- **WHEN** a work item is aborted while the last patch is checked on corrected tests, and is resumed
- **THEN** the same patch is checked again on the corrected tests, and neither build role runs before it

#### Scenario: Repeated step sends a task back once
- **WHEN** the step that sends a task back fails after it recorded the label and before it wrote the next build, and runs again
- **THEN** the classifier runs once for that failure, the test author's attempt is opened once, and the task has gone back once

#### Scenario: Re-planned task forgets its return
- **WHEN** a task that went back to its test author is planned again after a design flaw
- **THEN** its first build is the test author's, with nothing of the earlier patch, notes or evidence in its input

### Requirement: Owner guidance waits for a session
A build that runs only the gates SHALL NOT take the text of a `/resume`. The text SHALL go to the first build session after it, of either build role.

#### Scenario: Guidance skips a gates-only run
- **WHEN** a work item is resumed with `/resume keep the old column names` while the last patch waits to be checked on corrected tests, and that check then fails with `bug`
- **THEN** the gates-only build's input holds no guidance, and the implementer session after it gets the text

### Requirement: A failure that repeats on the same patch is not flaky
When a gates-only re-run after `flaky` fails, the worker SHALL compare it with the run it re-checks. The failure repeated if a test, a missing scenario or, for a check that lists neither, the check itself failed in both. The worker SHALL record a repeated failure that the classifier labels `flaky` as `bug`, saying what repeated and that it is not load.

#### Scenario: Repeated timeout is not flaky
- **WHEN** a patch's test times out, the classifier returns `flaky`, the gates-only re-run times out in the same test, and the classifier returns `flaky` again
- **THEN** the re-run's attempt is recorded as `bug`, its evidence names the test and says the failure repeated on the same patch and is not load, and the implementer's next input holds that evidence

#### Scenario: Repeated failure can be a test defect
- **WHEN** the gates-only re-run of a patch fails in the same test, and the classifier returns `test-defect`
- **THEN** the task goes back to its test author, with the patch and the notes of the session that was re-checked

#### Scenario: Different failures do not repeat
- **WHEN** a patch fails in one test, and its gates-only re-run fails in another test only
- **THEN** the classifier is not told that the failure repeated

### Requirement: Build escalations quote the implementer's notes
The comment of an escalation on a task SHALL quote the notes of the task's last implementer session, fenced and named as the implementer's, when it left any. When the task went back to its test author, the comment SHALL say how many times.

#### Scenario: Escalation quotes the implementer's notes
- **WHEN** a task's third implementer attempt fails with `bug`, and its notes say that a test's mock is wrong
- **THEN** the escalation comment holds the notes in a fence, named as the implementer's

#### Scenario: Escalation counts the returns
- **WHEN** a task went back to its test author once, and the test author then fails three attempts
- **THEN** the escalation comment says that the task went back to its test author once, and holds the red gate's last output
