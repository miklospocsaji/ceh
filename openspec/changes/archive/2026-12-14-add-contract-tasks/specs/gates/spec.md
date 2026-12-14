## ADDED Requirements

### Requirement: A contract task's test author runs the green gates
After a test author's session, the build container SHALL run the red gates, unless the task has no source files, in which case it SHALL run the green gates, with the scenarios of the tasks done so far when the input names them.

#### Scenario: Contract task's tests run the green gates
- **WHEN** the build container runs a test author for a task with no source files, and its new tests pass
- **THEN** the gates ran in green mode and passed, and the outcome is passed

### Requirement: A task built already passes on the green gates
After a test author's session outside a fix round, when typecheck and lint pass, every scenario of the task has a test, every test of the task passes and no other test fails, the task was built by an earlier task. The gates SHALL then run the green checks on the same unit run, and their result, in green mode, SHALL be the gates' result, with a red check that says the task was built already. In every other case the red gate's verdict SHALL stand.

#### Scenario: Task built by an earlier task passes on the green gates
- **WHEN** the red gates run for a test author outside a fix round, and every test of the task passes with no other test failing
- **THEN** the result is in green mode, its typecheck, lint, unit, red, spec and coverage checks passed, and the red check says the task was built already
