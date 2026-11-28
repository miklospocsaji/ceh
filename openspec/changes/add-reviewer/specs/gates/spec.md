## ADDED Requirements

### Requirement: Fix-round tests may already pass
In a fix round, the red gate SHALL run in its fix-round form, and its result SHALL say so. The form SHALL pass only if:
- typecheck and lint pass
- at least one test names each of the task's scenarios
- no test file fails to load
- every test that names none of the task's scenarios passes

A test that names one of the task's scenarios MAY pass or fail.

#### Scenario: Fix-round test that passes already passes the red gate
- **WHEN** the red gate runs in its fix-round form for a reopened task whose rewritten test names its scenario and passes against the existing code
- **THEN** the red gate passes, and its result says it ran in the fix-round form

#### Scenario: Fix-round red gate still refuses a test that cannot load
- **WHEN** the red gate runs in its fix-round form and a test file of the task imports a module that does not exist
- **THEN** the red gate fails, and its output names the test file

## MODIFIED Requirements

### Requirement: Every scenario has a test
The coverage check SHALL read the scenario titles from the change's delta specs. It SHALL report every title, from all of them or from a given subset, that no test name contains verbatim as `Scenario: <title>`. Test names come from the unit run's Vitest report, or, when there is none, from the test files under every one of the target's coverage test directories. Coverage SHALL fail when any title is missing.

#### Scenario: Scenario without a test fails coverage
- **WHEN** a change's delta spec has a scenario "Re-import adds only new lookups" and no test under the target's coverage test directories names it
- **THEN** coverage fails, and its result lists "Re-import adds only new lookups" as missing

#### Scenario: Coverage checks only the given scenarios
- **WHEN** coverage runs with a subset of the change's scenario titles, all of which have tests, while other scenarios of the change have none yet
- **THEN** coverage passes

#### Scenario: Coverage finds tests in every test directory
- **WHEN** coverage runs with no Vitest report for a target whose coverage test directories are `app` and `infra`, and one scenario's test is under `app/domain/test/` and another's under `infra/test/`
- **THEN** coverage passes

### Requirement: Gates run the target's commands
The gates SHALL run the typecheck, lint, unit and spec-validation commands of the target they are given, in the worktree and without a shell, and no script named by the factory. The unit check SHALL run the target's unit command once, with each of the target's unit test paths as an argument, in the order given, after the reporters. The spec check SHALL run the target's spec-validation command with `{changeId}` replaced by the change id.

#### Scenario: Gates run the target's commands
- **WHEN** the green gates run for a target whose typecheck, lint and unit commands are stand-ins that record their arguments, and whose unit test paths are `app/` and `infra/`
- **THEN** each of the `typecheck`, `lint` and `unit` checks ran its stand-in exactly once, the unit one with `app/` and `infra/` as its last two arguments, and no `typecheck:app` or `lint:app` script ran

#### Scenario: Spec check names the change
- **WHEN** the green gates run for the change `add-demo` and a target whose spec-validation command is `pnpm exec openspec validate {changeId} --strict --no-interactive`
- **THEN** the `spec` check ran `pnpm exec openspec validate add-demo --strict --no-interactive`
