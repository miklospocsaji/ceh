# Spec Delta

## ADDED Requirements

### Requirement: Base gates check a commit with no task
In `base` mode the gates SHALL run the target's typecheck, lint and unit commands on a commit as it is, with no task. They SHALL be given the scenario titles of unfinished tasks whose tests are committed. They SHALL pass only if typecheck and lint pass, every test file loads, and no test fails except tests named with exactly one of those titles. The tolerated failures SHALL be named in the `unit` output. They SHALL NOT run the coverage or spec checks.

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

## MODIFIED Requirements

### Requirement: Corrected tests must fail again
Outside a fix round, when a task went back to its test author because its tests were wrong, and the implementer's patch had changed something, tests that all pass without that patch SHALL fail the red gate. They SHALL NOT count as a task built already. With an empty implementer's patch, or in a task that finishes an interim form of a contract, they SHALL count as one: such a task's implementer runs or its patch is checked again either way.

#### Scenario: Weakened test is refused
- **WHEN** a test author gets a task back with an implementer's patch that writes its source file, and its corrected tests all pass against the stubs
- **THEN** the red gate fails, and its output names the tests that pass

#### Scenario: Returned task with an empty patch may be built already
- **WHEN** a test author gets a task back with an empty implementer's patch, and its corrected tests all pass
- **THEN** the gates' result is in green mode and passed

#### Scenario: Corrected tests of a finishing task may pass at once
- **WHEN** a test author gets a task that finishes `I1` back with an implementer's patch, and its corrected tests all pass without that patch
- **THEN** the green checks run and the attempt passes

### Requirement: Gates report a typed result
The gates runner SHALL run for one task of a change in `red` or `green` mode, or for a commit with no task in `base` mode, and SHALL return a result that passes the `gates-result` schema: the mode, the change id, the task id unless the mode is `base`, whether all checks passed, and for each check its name, whether it passed, its exit code, its duration and either its output or the scenarios it found missing. The runner SHALL run every check of the mode even after one fails, so the result holds all the evidence.

#### Scenario: Green gates pass on a finished task
- **WHEN** the green gates run for a task whose tests pass, in a worktree where typecheck, lint, strict validation and coverage also pass
- **THEN** the result passes the `gates-result` schema, its overall result is passed, and it lists the checks `typecheck`, `lint`, `unit`, `spec` and `coverage`, each passed

#### Scenario: Every failing check is reported
- **WHEN** the green gates run in a worktree with both a lint error and a failing test
- **THEN** the overall result is failed, and both `lint` and `unit` are reported failed with output naming the file or test, while the other checks still ran
