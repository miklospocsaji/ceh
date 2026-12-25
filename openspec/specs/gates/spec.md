# gates Specification

## Purpose
The deterministic checks that decide whether a change may progress (typecheck, lint, tests, OpenSpec validation and, later, scenario coverage, e2e and QA), and where they run: locally through `pnpm check` and in CI on every pull request.

## Requirements

### Requirement: Single check command
The repository SHALL provide `pnpm check`, which runs typecheck, lint, unit tests and strict OpenSpec validation of all changes and specs, in that order. It SHALL exit non-zero as soon as any of them fails.

#### Scenario: All gates pass
- **WHEN** a developer runs `pnpm check` on a tree where typecheck, lint, tests and OpenSpec validation all pass
- **THEN** the command exits with code 0

#### Scenario: A type error fails the check
- **WHEN** a tracked TypeScript file contains a type error and `pnpm check` runs
- **THEN** the command exits non-zero and its output names the file with the error

#### Scenario: An invalid OpenSpec change fails the check
- **WHEN** a change under `openspec/changes/` fails `openspec validate --strict` and `pnpm check` runs
- **THEN** the command exits non-zero and its output names the invalid change

### Requirement: Enforced toolchain versions
The repository SHALL pin the Node major version and the package manager version, and SHALL refuse to install dependencies with any other Node major version.

#### Scenario: Wrong Node version is refused
- **WHEN** a developer runs `pnpm install` with a Node major version other than 24
- **THEN** the install fails with a message naming the required Node version

### Requirement: Gates run in CI
Every pull request and every push to `master` SHALL run `pnpm check` in GitHub Actions, using the Node version from `.nvmrc` and the committed lockfile without modification. The run's result SHALL be reported as a status check on the commit.

#### Scenario: Pull request gets a status check
- **WHEN** a pull request is opened or updated
- **THEN** a CI run executes `pnpm check` and reports success or failure as a status check on the head commit

#### Scenario: Out-of-date lockfile fails CI
- **WHEN** a pushed commit changes a `package.json` dependency without updating `pnpm-lock.yaml`
- **THEN** the CI run fails at dependency installation

### Requirement: Gates report a typed result
The gates runner SHALL run for one task of a change in `red` or `green` mode, or a commit with no task in `base` mode, and SHALL return a result that passes the `gates-result` schema: the mode, the change id, the task id unless the mode is `base`, whether all checks passed, and for each check its name, whether it passed, its exit code, its duration and either its output or the scenarios it found missing. The runner SHALL run every check of the mode even after one fails, to hold all the evidence.

#### Scenario: Green gates pass on a finished task
- **WHEN** the green gates run for a task whose tests pass, in a worktree where typecheck, lint, strict validation and coverage also pass
- **THEN** the result passes the `gates-result` schema, its overall result is passed, and it lists the checks `typecheck`, `lint`, `unit`, `spec` and `coverage`, each passed

#### Scenario: Every failing check is reported
- **WHEN** the green gates run in a worktree with both a lint error and a failing test
- **THEN** the overall result is failed, and both `lint` and `unit` are reported failed with output naming the file or test, while the other checks still ran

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

### Requirement: Gate output is bounded and redacted
Each check's output in the result SHALL be at most 16 KB, keeping its end, and SHALL have every secret value the runner was given replaced with `[redacted]`.

#### Scenario: Gate output never holds the API key
- **WHEN** a failing test prints the value of the API key the runner was given
- **THEN** the `unit` check's output contains `[redacted]` in its place, and no field of the result contains the key

#### Scenario: Long output is cut
- **WHEN** a check prints 1 MB of output
- **THEN** that check's output in the result is at most 16 KB and ends with the check's last line

### Requirement: Gates run without the factory's services
The gates SHALL run the target's tests only, and SHALL need no ledger, network access or factory credentials.

#### Scenario: Gates run without a ledger
- **WHEN** the green gates run with no `FACTORY_DATABASE_URL` and no credentials in the environment
- **THEN** the `unit` check runs the target's tests only, and no factory test is reported

### Requirement: Gates run the target's commands
The gates SHALL run the typecheck, lint, unit and spec-validation commands of the target they are given, in the worktree and without a shell, and no script named by the factory. The unit check SHALL run the target's unit command once, with each of the target's unit test paths as an argument, in the order given, after the reporters. The spec check SHALL run the target's spec-validation command with `{changeId}` replaced by the change id.

#### Scenario: Gates run the target's commands
- **WHEN** the green gates run for a target whose typecheck, lint and unit commands are stand-ins that record their arguments, and whose unit test paths are `app/` and `infra/`
- **THEN** each of the `typecheck`, `lint` and `unit` checks ran its stand-in exactly once, the unit one with `app/` and `infra/` as its last two arguments, and no `typecheck:app` or `lint:app` script ran

#### Scenario: Spec check names the change
- **WHEN** the green gates run for the change `add-demo` and a target whose spec-validation command is `pnpm exec openspec validate {changeId} --strict --no-interactive`
- **THEN** the `spec` check ran `pnpm exec openspec validate add-demo --strict --no-interactive`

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

### Requirement: A contract task's test author runs the green gates
After a test author's session, the build container SHALL run the red gates, unless the task has no source files, in which case it SHALL run the green gates, with the scenarios of the tasks done so far when the input names them.

#### Scenario: Contract task's tests run the green gates
- **WHEN** the build container runs a test author for a task with no source files, and its new tests pass
- **THEN** the gates ran in green mode and passed, and the outcome is passed

### Requirement: A task built already passes on the green gates
After a test author's session outside a fix round, when typecheck and lint pass, every scenario of the task has a test, every test of the task passes and no other test fails, the task was built by an earlier task. Unless "Corrected tests must fail again" refuses it, the gates SHALL run the green checks on the same unit run, and their result, in green mode, SHALL be the gates' result, with a red check that says the task was built already. In every other case the red gate's verdict SHALL stand.

#### Scenario: Task built by an earlier task passes on the green gates
- **WHEN** the red gates run for a test author outside a fix round, and every test of the task passes with no other test failing
- **THEN** the result is in green mode, its typecheck, lint, unit, red, spec and coverage checks passed, and the red check says the task was built already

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
