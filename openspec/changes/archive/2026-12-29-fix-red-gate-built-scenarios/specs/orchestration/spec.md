## ADDED Requirements

### Requirement: Build retries carry the earlier failures
The input of a retried test author or implementer session SHALL hold the evidence of the role's last failed attempt in full, and beside it the evidence of up to 3 failed attempts before that one, oldest first, each cut to its first 4 KB. A `/resume` SHALL keep them. An escalation comment SHALL still quote only the last failure.

#### Scenario: Third attempt sees both failures
- **WHEN** a task's test author fails its red gate, and then its diff check
- **THEN** its third attempt's input holds the diff check's evidence as the last failure and the red gate's as an earlier one

#### Scenario: Resumed test author sees every failure
- **WHEN** a work item escalated on its test author's third attempt is resumed
- **THEN** the next test author's input holds all three failures and the owner's guidance

#### Scenario: Escalation quotes only the last failure
- **WHEN** a task's test author fails its red gate, its diff check and its red gate again
- **THEN** the escalation comment holds the last red gate's output, and not the diff check's evidence

### Requirement: Settled failures are not passed on
The earlier failures in a build input SHALL be the role's own, since its last success, since the task last went back to its test author, and since the task was last planned or reopened. An `infra` failure, and a `flaky` one whose gates run again, SHALL NOT be among them.

#### Scenario: Settled failures are left out
- **WHEN** a task's test author fails once and then passes, and its implementer then fails for the first time
- **THEN** the implementer's next input holds its own failure, and no earlier one

### Requirement: A returned task names the tests that passed already
When a task goes back to its test author, the input SHALL hold the tests that the red gate had accepted as passing already in the test author's last passed attempt, by file, scenario and name, and an empty list when there were none.

#### Scenario: Returned test author's input names the accepted tests
- **WHEN** a task whose red gate accepted one test as passing already is sent back with `test-defect`
- **THEN** the test author's input names that test's file, scenario and name
