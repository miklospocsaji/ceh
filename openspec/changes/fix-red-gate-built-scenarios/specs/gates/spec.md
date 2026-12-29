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
Outside a fix round, when a task went back to its test author because its tests were wrong, and the implementer's patch had changed something, tests that all pass without that patch SHALL fail the red gate. They SHALL NOT count as a task built already. In such a task, a declaration SHALL count only for a test that the red gate accepted as passing already before the implementer ran, by its file, its scenario and its name. For any other declared test that passes, the output SHALL say that it was declared but not accepted before the task came back, and must fail again. With an empty implementer's patch, or in a task that finishes an interim form of a contract, they SHALL count as one, and every declaration SHALL count: such a task's implementer runs or its patch is checked again either way.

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
- **THEN** the red gate fails, and its output names that test and says that it was not accepted before the task came back

#### Scenario: Accepted case does not cover another case
- **WHEN** the red gate had accepted "Scenario: List fits the screen (desktop)" as passing already, while "Scenario: List fits the screen (phone)" in the same file failed, and the returned test author changes the phone test so that it passes and declares the scenario for that file
- **THEN** the red gate fails, and its output names the phone test and not the desktop one

#### Scenario: Test accepted before the return may still pass
- **WHEN** a test author gets a task back with an implementer's patch, and declares a test that the red gate had accepted as passing already before the implementer ran, while the corrected test fails on an assertion
- **THEN** the red gate passes

### Requirement: Base gates check a commit with no task
In `base` mode the gates SHALL run the target's typecheck, lint and unit commands on a commit as it is, with no task. They SHALL be given the scenario titles of unfinished tasks whose tests are committed. They SHALL pass only if typecheck and lint pass, every test file loads, and no test fails except tests that belong to one of those titles by their own title, as in the red check (see "Tests belong to a scenario by their whole title"). The tolerated failures SHALL be named in the `unit` output. They SHALL NOT run the coverage or spec checks.

#### Scenario: Sound commit passes the base gates
- **WHEN** the `base` gates run in a worktree where typecheck, lint and every test pass
- **THEN** the overall result is passed, and it lists the checks `typecheck`, `lint` and `unit`

#### Scenario: Required contract field fails the base gates
- **WHEN** the `base` gates run on a commit whose contract requires a field that existing code and tests do not supply
- **THEN** the overall result is failed, with `typecheck` output naming the file and `unit` naming the failing tests

#### Scenario: Committed tests of an unbuilt task do not fail the base gates
- **WHEN** the `base` gates run on a commit where the only failing test names a scenario of an unfinished task whose tests are committed
- **THEN** the overall result is passed, and the `unit` output names that test as tolerated

#### Scenario: Title that only begins alike is not tolerated
- **WHEN** the `base` gates may tolerate "Words are listed", and the failing test names "Words are listed by book"
- **THEN** the overall result is failed, and `unit` names that test

#### Scenario: Failing test of a finished task fails the base gates
- **WHEN** the `base` gates run on a commit where a test naming a finished task's scenario fails
- **THEN** the overall result is failed, and `unit` names that test

#### Scenario: Case in brackets of an unbuilt task does not fail the base gates
- **WHEN** the `base` gates may tolerate "Words are listed", and the only failing test is "Scenario: Words are listed (phone)"
- **THEN** the overall result is passed, and the `unit` output names that test as tolerated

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
Outside a fix round, for a task with scenarios, the red gate SHALL pass only if at least one test of the task fails while it runs and by more than a timeout, whatever is declared. When none does, only "A task built already passes on the green gates" SHALL pass the task.

#### Scenario: Declaring every test does not pass the red gate
- **WHEN** every test of the task passes and is declared, and the task may not count as built already
- **THEN** the red gate fails, and its output says that no test of the task fails

### Requirement: Task without scenarios goes to its implementer
A task with source files and no scenarios has no test of its own that could fail. Its red gate SHALL need no failing test, and the task SHALL NOT count as built already.

#### Scenario: Task without scenarios passes the red gate
- **WHEN** the red gate runs for a task with no scenarios that may count as built already, and every test passes
- **THEN** the gates' result is in red mode and passed

### Requirement: Tests belong to a scenario by their whole title
In the red check, a test SHALL belong to a scenario only if its own title, without the titles of its `describe` blocks, is `Scenario: <title>`, optionally followed by a space and one case in brackets.

#### Scenario: Longer title is another scenario's test
- **WHEN** the red gate runs for a task with the scenario "Delete asks for confirmation", its test fails on an assertion, and another task's test "Scenario: Delete asks for confirmation in the page" passes
- **THEN** the red gate passes

#### Scenario: Case in brackets belongs to the scenario
- **WHEN** a task's scenario "List fits the screen" has only the tests "Scenario: List fits the screen (phone)" and "Scenario: List fits the screen (desktop)", and both fail on an assertion
- **THEN** the red gate passes
