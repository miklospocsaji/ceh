## ADDED Requirements

### Requirement: Contract tasks are planned only for satisfied scenarios
The planner's prompt SHALL say that a task may have no source files only when the contracts, as Design wrote them, already satisfy every scenario of the task, and that such a task is built by the test author alone, whose tests must pass at once. The test author's prompt for a task with no source files SHALL say that the contracts already satisfy its scenarios, that its tests must pass now, and that it writes no stub.

#### Scenario: Planner is told when a task has no source files
- **WHEN** the planner's system prompt is rendered for a target
- **THEN** it says that a task with no source files is allowed only when the contracts already satisfy all of its scenarios, and that its tests must then pass at once

#### Scenario: Test author is told its contract tests must pass
- **WHEN** the task prompt is rendered for a task with no source files
- **THEN** it says the contracts already satisfy the task's scenarios, that the tests must pass now and not fail first, and that no stub is written

### Requirement: Implementers build only their task's scenarios
The implementer's prompt SHALL say to build only the task's scenarios: a scenario of a later task is that task's, even in a file this task also writes, and its tests must fail before it is built.

#### Scenario: Implementer is told to leave later tasks' scenarios alone
- **WHEN** the implementer's system prompt is rendered for a target
- **THEN** it says to build only this task's scenarios, leaving a later task's alone even in a file this task also writes
