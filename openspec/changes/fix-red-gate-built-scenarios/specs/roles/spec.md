## MODIFIED Requirements

### Requirement: Writes are checked after the session
After every session of a role that can write, the runner SHALL list every path that differs from the session's starting commit, given by the runner and not read from the clone, whether committed, staged, unstaged or untracked and git-ignored files excluded, and SHALL fail the attempt with reason `diff-check` if any path falls outside the role's writable globs. The failure SHALL name the paths. The build container's clone SHALL ignore untracked files under `.vitest/` at its root, where Vitest writes its reports, whatever the target's own ignore rules say.

#### Scenario: Bash write outside the role's paths fails the attempt
- **WHEN** the implementer changes a test file through an allowlisted Bash command
- **THEN** the attempt fails with reason `diff-check`, the failure names the test file, and no patch is offered for commit

#### Scenario: Commit made during the session is still checked
- **WHEN** code run by the implementer's tests commits a change to a test file in the clone
- **THEN** the attempt fails with reason `diff-check`, and the failure names the test file

#### Scenario: Ignored caches pass the diff check
- **WHEN** a session's `pnpm exec vitest run` writes Vitest's cache under `node_modules/`
- **THEN** the diff check passes

#### Scenario: Vitest's report folder passes the diff check
- **WHEN** a build session leaves `.vitest/json/output.json` in a clone whose repository has no ignore rule for it
- **THEN** the diff check passes, and the attempt's patch does not hold the file

### Requirement: Implementers build only their task's scenarios
The implementer's prompt SHALL say to build only the task's scenarios: a scenario of a later task is that task's, even in a file this task also writes, and its test author needs tests that still fail.

#### Scenario: Implementer is told to leave later tasks' scenarios alone
- **WHEN** the implementer's system prompt is rendered for a target
- **THEN** it says to build only this task's scenarios, leaving a later task's alone even in a file this task also writes

## ADDED Requirements

### Requirement: Test author declares tests that pass already
The test author's result SHALL hold a list of the task's tests that rightly pass before the task is built, each with its file, its scenario and a reason, and a result without the list SHALL read as an empty one.

#### Scenario: Stored test results stay readable
- **WHEN** a test author's result stored before this change, with no such list, is read
- **THEN** it is valid, and its list is empty

### Requirement: Test author is told what it may declare
The test author's prompt SHALL say to look for existing tests of the task's scenarios in the whole repository, and to declare a passing test only when the behaviour is there already and the test proves its scenario. It SHALL say not to bend, rename or delete such a test to make it fail, that at least one test of the task must fail, and how a test with several cases is named.

#### Scenario: Test author is told to declare what passes already
- **WHEN** the test author is loaded for the `vocab` target
- **THEN** its prompt names the list and says when a test belongs in it, that at least one test must fail, and that a case goes in brackets after the scenario's title

### Requirement: Returned test author sees the accepted tests
When a task goes back to its test author, its prompt SHALL list the tests that the red gate had accepted as passing already, each with its file and name, or say that there were none. It SHALL say that only these may be declared again, unless the implementer's patch is empty or the task finishes an interim form.

#### Scenario: Returned prompt lists the accepted tests
- **WHEN** a test author gets a task back whose input names one accepted test
- **THEN** its prompt names that test's file and name, and says that every other corrected test must fail again

### Requirement: Retried build roles see their earlier failures
When a build role's input holds earlier failures beside the last one, its prompt SHALL show them after the last one, oldest first, each with its reason and fenced as untrusted data. It SHALL say that the checkout holds none of those attempts' files, and that the next result must avoid all of the causes.

#### Scenario: Prompt shows every earlier failure
- **WHEN** the test author's third attempt starts after a `red` and then a `diff-check` failure
- **THEN** its prompt holds the diff check's evidence as the last failure and the red gate's as an earlier one, each inside an untrusted-data fence

#### Scenario: First retry shows one failure
- **WHEN** a build role runs again after its first failure
- **THEN** its prompt holds that failure, and no section on earlier ones

### Requirement: Reviewer checks the tests that passed already
The reviewer's input folder SHALL hold, for each task, the tests its red gate accepted as passing already, with their files, names and reasons, or say that there are none. Its prompt SHALL say to check that each one proves its scenario on the change as built, and to report one that does not as a `test` finding for its task. The reasons SHALL be labelled as untrusted data.

#### Scenario: Reviewer sees the tests that passed already
- **WHEN** the reviewer runs for a change with two done tasks, and the first one's red gate accepted a test as passing already
- **THEN** its input folder names that test, its file and its reason under the first task, and no test under the second

#### Scenario: Reviewer is told to check declared tests
- **WHEN** the reviewer is loaded for the `vocab` target
- **THEN** its prompt names the file with the accepted tests, and says that one which does not prove its scenario is a `test` finding

### Requirement: Accepted tests outlast fix rounds
The reviewer's list of accepted tests SHALL come from each task's last passed red gate under its current plan that ran outside a fix round, since a fix round accepts no declarations.

#### Scenario: Accepted tests outlast a fix round
- **WHEN** a task's red gate accepted a test as passing already, and its test author then passed again in a fix round
- **THEN** the next review's input folder still names that test under the task
