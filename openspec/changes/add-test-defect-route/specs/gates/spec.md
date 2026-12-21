# Spec Delta

## MODIFIED Requirements

### Requirement: New tests fail for the right reason
In `red` mode, the gates SHALL pass only if typecheck and lint pass, at least one test names each of the task's scenarios, every such test fails while it runs (not while its file loads) and by more than a timeout, and every other test passes. A test file that fails to load, for example on a missing module or a syntax error, SHALL fail the red gate.

#### Scenario: Assertion failures pass the red gate
- **WHEN** the red gate runs for a task whose new tests import an existing stub and fail on an assertion or on the stub's "not implemented" error
- **THEN** the red gate passes

#### Scenario: A test that cannot load fails the red gate
- **WHEN** a new test imports a module that does not exist
- **THEN** the red gate fails, and its output names the test file and the missing module

#### Scenario: A passing new test fails the red gate
- **WHEN** a test naming one of the task's scenarios already passes
- **THEN** the red gate fails, and its output names that test

#### Scenario: A broken existing test fails the red gate
- **WHEN** the new tests fail as required, but a test of another task now fails
- **THEN** the red gate fails, and its output names that test

#### Scenario: A test that only times out fails the red gate
- **WHEN** a test naming one of the task's scenarios fails only because it ran past its timeout
- **THEN** the red gate fails, and its output names that test and says that a timeout is not a failure of what the test checks

#### Scenario: A hook that times out fails the red gate
- **WHEN** a test naming one of the task's scenarios fails only because its `beforeEach` hook ran past its timeout
- **THEN** the red gate fails, and its output names that test and the timeout

#### Scenario: A timeout beside a real failure passes the red gate
- **WHEN** a test naming one of the task's scenarios fails on an assertion, and its `afterEach` hook then times out
- **THEN** the red gate passes

### Requirement: Fix-round tests may already pass
In a fix round, the red gate SHALL run in its fix-round form, and its result SHALL say so. The form SHALL pass only if:
- typecheck and lint pass
- at least one test names each of the task's scenarios
- no test file fails to load
- every test that names none of the task's scenarios passes

A test that names one of the task's scenarios MAY pass, or fail by more than a timeout.

#### Scenario: Fix-round test that passes already passes the red gate
- **WHEN** the red gate runs in its fix-round form for a reopened task whose rewritten test names its scenario and passes against the existing code
- **THEN** the red gate passes, and its result says it ran in the fix-round form

#### Scenario: Fix-round red gate still refuses a test that cannot load
- **WHEN** the red gate runs in its fix-round form and a test file of the task imports a module that does not exist
- **THEN** the red gate fails, and its output names the test file

#### Scenario: Fix-round test that only times out fails the red gate
- **WHEN** the red gate runs in its fix-round form and a test naming one of the task's scenarios fails only by its timeout
- **THEN** the red gate fails, and its output names that test and the timeout

### Requirement: A task built already passes on the green gates
After a test author's session outside a fix round, when typecheck and lint pass, every scenario of the task has a test, every test of the task passes and no other test fails, the task was built by an earlier task. Unless "Corrected tests must fail again" refuses it, the gates SHALL run the green checks on the same unit run, and their result, in green mode, SHALL be the gates' result, with a red check that says the task was built already. In every other case the red gate's verdict SHALL stand.

#### Scenario: Task built by an earlier task passes on the green gates
- **WHEN** the red gates run for a test author outside a fix round, and every test of the task passes with no other test failing
- **THEN** the result is in green mode, its typecheck, lint, unit, red, spec and coverage checks passed, and the red check says the task was built already

## ADDED Requirements

### Requirement: Corrected tests must fail again
Outside a fix round, when a task went back to its test author because its tests were wrong, and the implementer's patch had changed something, tests that all pass without that patch SHALL fail the red gate. They SHALL NOT count as a task built already. With an empty implementer's patch, they SHALL count as one.

#### Scenario: Weakened test is refused
- **WHEN** a test author gets a task back with an implementer's patch that writes its source file, and its corrected tests all pass against the stubs
- **THEN** the red gate fails, and its output names the tests that pass

#### Scenario: Returned task with an empty patch may be built already
- **WHEN** a test author gets a task back with an empty implementer's patch, and its corrected tests all pass
- **THEN** the gates' result is in green mode and passed
