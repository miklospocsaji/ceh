## MODIFIED Requirements

### Requirement: Each task is built tests-first
For each task, in order, the build loop SHALL run the test author in the build container until the red gate passes, then the implementer until the green gate passes. The test author's patch SHALL be committed before the implementer starts, and the implementer SHALL start from that commit. A failed red gate SHALL retry the test author with the gate's result, up to 3 attempts, and then escalate.

A task with no source files is a contract task: the architect's contracts already satisfy its scenarios. For a contract task the build loop SHALL run only the test author, whose gates SHALL be green, covering the scenarios of the tasks done so far and its own. A failed attempt SHALL retry the test author with the gates' result, up to 3 attempts, and then escalate. No implementer SHALL run for a contract task, including when a review or a QA report reopens it.

A task an earlier task built is done with its tests too: when the test author's gates find every test of the task passing and ran the green checks (see the gates' "A task built already passes on the green gates"), its passed attempt SHALL finish the task, and no implementer SHALL run for it. Every build's input SHALL name the scenarios of the tasks done so far, the test author's included.

#### Scenario: Tests are committed before code
- **WHEN** a task's test author passes the red gate
- **THEN** its tests are committed and pushed, and the implementer's input names that commit as its base

#### Scenario: Red gate failure retries the test author
- **WHEN** the test author's tests fail to load
- **THEN** the next test author attempt has the red gate's result in its prompt

#### Scenario: Contract task is built by the test author alone
- **WHEN** a task with no source files is built and its test author's tests pass
- **THEN** its gates ran in green mode, no implementer attempt is opened for it, and the task is done

#### Scenario: Failed contract task retries the test author
- **WHEN** a contract task's test author fails its green gates
- **THEN** the next attempt is the test author's, with the gates' result in its input, and the third failed attempt escalates the work item

#### Scenario: Task built already is done with its tests
- **WHEN** a task's test author passes with gates that ran green, because an earlier task built its code
- **THEN** no implementer attempt is opened for it, one commit holds its tests and its tick, and the task is done

#### Scenario: Reopened contract task is rebuilt by the test author
- **WHEN** a review reopens a contract task
- **THEN** its next build is the test author's, with the review's findings, and no implementer runs for it

### Requirement: Passed tasks are ticked and committed
When a task's green gate passes, the worker SHALL tick that task's line in `tasks.md` and commit it with the implementer's patch, as the App's bot, and push. For a contract task, or a task an earlier task built, the worker SHALL commit the tick with the test author's patch. A task that is already ticked SHALL be skipped by the build loop.

#### Scenario: Task is ticked with its code
- **WHEN** task 1.2's green gate passes
- **THEN** one new commit on the branch holds the implementer's changes and `- [x] 1.2`, and the ledger marks task 1.2 done with that commit

#### Scenario: Contract task is ticked with its tests
- **WHEN** a contract task 1.1's test author passes its green gates
- **THEN** one new commit on the branch holds its tests and `- [x] 1.1`, and the ledger marks task 1.1 done with that commit

#### Scenario: Ticked task is not rebuilt
- **WHEN** the build loop reaches a task that is already ticked
- **THEN** no role runs for it, and the loop moves on
