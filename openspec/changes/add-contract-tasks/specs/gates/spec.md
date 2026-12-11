## ADDED Requirements

### Requirement: A contract task's test author runs the green gates
After a test author's session, the build container SHALL run the red gates, unless the task has no source files, in which case it SHALL run the green gates, with the scenarios of the tasks done so far when the input names them.

#### Scenario: Contract task's tests run the green gates
- **WHEN** the build container runs a test author for a task with no source files, and its new tests pass
- **THEN** the gates ran in green mode and passed, and the outcome is passed
