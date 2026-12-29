## MODIFIED Requirements

### Requirement: New tests fail for the right reason
In `red` mode, the gates SHALL pass only if typecheck and lint pass, at least one test names each of the task's scenarios, every such test fails while it runs (not while its file loads) and by more than a timeout, and every other test passes. The one exception is a test that the test author declared as passing already (see "Declared tests may pass already"). A test file that fails to load, for example on a missing module or a syntax error, SHALL fail the red gate.

#### Scenario: Assertion failures pass the red gate
- **WHEN** the red gate runs for a task whose new tests import an existing stub and fail on an assertion or on the stub's "not implemented" error
- **THEN** the red gate passes

#### Scenario: A test that cannot load fails the red gate
- **WHEN** a new test imports a module that does not exist
- **THEN** the red gate fails, and its output names the test file and the missing module

#### Scenario: A passing new test fails the red gate
- **WHEN** a test naming one of the task's scenarios already passes, and the test author did not declare it
- **THEN** the red gate fails, and its output names that test and says that a test which rightly passes already must be declared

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

### Requirement: Corrected tests must fail again
Outside a fix round, when a task went back to its test author because its tests were wrong, and the implementer's patch had changed something, tests that all pass without that patch SHALL fail the red gate. They SHALL NOT count as a task built already. In such a task, a declaration SHALL count only for a test that the red gate accepted as passing already before the implementer ran, by its file and scenario. With an empty implementer's patch, or in a task that finishes an interim form of a contract, they SHALL count as one, and every declaration SHALL count: such a task's implementer runs or its patch is checked again either way.

#### Scenario: Weakened test is refused
- **WHEN** a test author gets a task back with an implementer's patch that writes its source file, and its corrected tests all pass against the stubs
- **THEN** the red gate fails, and its output names the tests that pass

#### Scenario: Returned task with an empty patch may be built already
- **WHEN** a test author gets a task back with an empty implementer's patch, and its corrected tests all pass
- **THEN** the gates' result is in green mode and passed

#### Scenario: Corrected tests of a finishing task may pass at once
- **WHEN** a test author gets a task that finishes `I1` back with an implementer's patch, and its corrected tests all pass without that patch
- **THEN** the green checks run and the attempt passes

#### Scenario: Weakened test cannot be declared
- **WHEN** a test author gets a task back with an implementer's patch, and declares a corrected test that passes now but failed before the implementer ran
- **THEN** the red gate fails, and its output names that test

#### Scenario: Test accepted before the return may still pass
- **WHEN** a test author gets a task back with an implementer's patch, and declares a test that the red gate had accepted as passing already before the implementer ran, while the corrected test fails on an assertion
- **THEN** the red gate passes

## ADDED Requirements

### Requirement: Declared tests may pass already
Outside a fix round, the red gate SHALL accept a passing test of the task when the test author's result declares it, by its file and its scenario, with a reason. The red check SHALL list each accepted test with its file, name and reason. A declaration that matches no passing test of the task SHALL change nothing, and the output SHALL name it.

#### Scenario: Partly built task passes the red gate
- **WHEN** the red gate runs for a task with two scenarios, one test fails on an assertion, and the other passes and is declared with a reason
- **THEN** the red gate passes in red mode, and its red check lists the passing test with its file, name and reason

#### Scenario: Older test with the same scenario may be declared
- **WHEN** a new test of a scenario fails on an assertion, and an older test of the same scenario in another file passes and is declared
- **THEN** the red gate passes

#### Scenario: Declaration covers only its own file
- **WHEN** two files each have a passing test of the same scenario, and only one of the two is declared
- **THEN** the red gate fails, and its output names the other test

#### Scenario: Declared test that fails is no harm
- **WHEN** a declared test fails on an assertion, as the task's other tests do
- **THEN** the red gate passes, its red check does not list that test, and its output names the declaration that matched nothing

### Requirement: A red gate needs a failing test
Outside a fix round, the red gate SHALL pass only if at least one test of the task fails while it runs and by more than a timeout, whatever is declared. When none does, only "A task built already passes on the green gates" SHALL pass the task.

#### Scenario: Declaring every test does not pass the red gate
- **WHEN** every test of the task passes and is declared, and the task may not count as built already
- **THEN** the red gate fails, and its output says that no test of the task fails

### Requirement: Tests belong to a scenario by their whole title
In the red check, a test SHALL belong to a scenario only if its own title, without the titles of its `describe` blocks, is `Scenario: <title>`, optionally followed by a space and one case in brackets.

#### Scenario: Longer title is another scenario's test
- **WHEN** the red gate runs for a task with the scenario "Delete asks for confirmation", its test fails on an assertion, and another task's test "Scenario: Delete asks for confirmation in the page" passes
- **THEN** the red gate passes

#### Scenario: Case in brackets belongs to the scenario
- **WHEN** a task's scenario "List fits the screen" has only the tests "Scenario: List fits the screen (phone)" and "Scenario: List fits the screen (desktop)", and both fail on an assertion
- **THEN** the red gate passes
