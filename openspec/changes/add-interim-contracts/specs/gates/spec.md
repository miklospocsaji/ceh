# Spec Delta

## ADDED Requirements

### Requirement: Base gates check a commit with no task
In `base` mode the gates SHALL run the target's typecheck, lint and unit commands on a commit as it is, with no task. They SHALL pass only if typecheck and lint pass, every test file loads and no test fails. They SHALL NOT run the coverage or spec checks, since no scenario of the change is built yet.

#### Scenario: Sound commit passes the base gates
- **WHEN** the `base` gates run in a worktree where typecheck, lint and every test pass
- **THEN** the overall result is passed, and it lists the checks `typecheck`, `lint` and `unit`

#### Scenario: Required contract field fails the base gates
- **WHEN** the `base` gates run on a commit whose contract requires a field that existing code and tests do not supply
- **THEN** the overall result is failed, with `typecheck` output naming the file and `unit` naming the failing tests

## MODIFIED Requirements

### Requirement: Gates report a typed result
The gates runner SHALL run for one task of a change in `red` or `green` mode, or for a commit with no task in `base` mode, and SHALL return a result that passes the `gates-result` schema: the mode, the change id, the task id unless the mode is `base`, whether all checks passed, and for each check its name, whether it passed, its exit code, its duration and either its output or the scenarios it found missing. The runner SHALL run every check of the mode even after one fails, so the result holds all the evidence.

#### Scenario: Green gates pass on a finished task
- **WHEN** the green gates run for a task whose tests pass, in a worktree where typecheck, lint, strict validation and coverage also pass
- **THEN** the result passes the `gates-result` schema, its overall result is passed, and it lists the checks `typecheck`, `lint`, `unit`, `spec` and `coverage`, each passed

#### Scenario: Every failing check is reported
- **WHEN** the green gates run in a worktree with both a lint error and a failing test
- **THEN** the overall result is failed, and both `lint` and `unit` are reported failed with output naming the file or test, while the other checks still ran
