# Spec Delta

## ADDED Requirements

### Requirement: A sign-in that worked starts the count again
Failed sign-ins SHALL be counted in a row within one QA run. A QA task that got past its sign-in SHALL start the count again, whatever came of its session. One that left no readable outcome SHALL neither add to the count nor start it again. Every QA run SHALL start with a count of 0.

#### Scenario: Session between two failed sign-ins starts the count again
- **WHEN** a QA run's sign-in fails, the next session settles its batch, and the sign-in after that fails
- **THEN** the work item does not escalate, and the next QA attempt is given the same batch as the sign-in that failed last

#### Scenario: Failed session shows that the login works
- **WHEN** a sign-in fails, the next session stops on its turn cap, and the sign-in after that fails
- **THEN** the work item does not escalate, and another QA attempt starts

#### Scenario: Task without an outcome says nothing of the login
- **WHEN** a sign-in fails, the next QA task ends without an outcome, and the sign-in after that fails
- **THEN** the work item is `escalated`, and the comment says that the sign-in failed 2 times in a row

#### Scenario: New QA run forgets the last run's failed sign-in
- **WHEN** a QA run whose last sign-in failed is stopped, the change is deployed again, and the first sign-in of the new run fails
- **THEN** the work item does not escalate, and the sign-in is tried again

## MODIFIED Requirements

### Requirement: A failed sign-in runs no session
When the QA task's scripted sign-in fails, no QA explorer session SHALL start. The outcome SHALL be `login-failed`, naming the step that failed, with a screenshot of the page kept in the artifact store and not published. It SHALL count toward no QA attempt. The sign-in SHALL be tried again, and a second failed sign-in in a row SHALL escalate the work item, naming the step, and free `test`.

#### Scenario: Failed sign-in names its step
- **WHEN** the sign-in step that fills `{password}` finds no field labelled `Password`
- **THEN** no session starts and no model cost is recorded, and the QA outcome is `login-failed` naming that step

#### Scenario: Second failed sign-in escalates
- **WHEN** the retried sign-in fails at the same step
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the escalation comment names the step, says that the sign-in failed 2 times in a row, and says to check the QA login and the target's sign-in steps
