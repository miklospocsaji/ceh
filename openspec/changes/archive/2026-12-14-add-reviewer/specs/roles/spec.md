## ADDED Requirements

### Requirement: Reviewer only reads
The `reviewer` role SHALL run in the worker with the tools `Read`, `Grep` and `Glob` only, no writable paths, and the result schema `code-review-result`. Its prompt SHALL take the target's contracts path and the build roles' writable globs from `{target.…}` placeholders.

#### Scenario: Reviewer has only read tools
- **WHEN** the reviewer is loaded for the `vocab` target
- **THEN** its tools are exactly `Read`, `Grep` and `Glob`, it has no writable paths, it runs in the worker, its result schema is `code-review-result`, and its prompt names the target's contracts path and the implementer's and test author's globs and holds no `{target.` placeholder

### Requirement: Reviewer sees the whole repository and what changed
The reviewer SHALL run in the change branch's worktree at its head. A read-only folder beside the clone, named in its prompt, SHALL hold what the worktree cannot show:
- the diff from the merge base with the default branch to the head
- `tasks.json`, the live plan
- each task's last `gates.json`
- the issue, labelled as untrusted data

#### Scenario: Reviewer sees the whole repository and what changed
- **WHEN** the reviewer runs for a change with two done tasks, on a branch with a commit the default branch does not have
- **THEN** its working directory is the worktree at the branch head, and its input folder holds a diff from the merge base to the branch head, `tasks.json`, both tasks' last `gates.json` and the issue, and none of the folder's files is writable

### Requirement: Review findings name their task and kind
Each finding of a `code-review-result` SHALL have a `severity` (`blocker`, `major` or `minor`), a `location`, a `summary`, a `task` (a task id of the plan, or `null`) and a `kind` (`code` or `test`). A finding whose task is not in the plan SHALL fail the attempt as an invalid result. The design reviewer's `review-result` SHALL stay as it is, with no task or kind.

#### Scenario: Finding with an unknown task is refused
- **WHEN** the reviewer returns a finding with the task `9.9` for a plan with tasks 1.1 and 1.2
- **THEN** the attempt fails as an invalid result, and the evidence names `9.9`

#### Scenario: Design review findings need no task
- **WHEN** the design reviewer returns findings with a severity, location and summary and no task or kind
- **THEN** its result is accepted

### Requirement: Review verdicts match their findings
A `code-review-result`'s `verdict` SHALL be `approve` or `changes-requested`. `changes-requested` SHALL need at least one blocker or major finding, and `approve` SHALL allow minor findings only.

#### Scenario: Approve with a major finding is refused
- **WHEN** the reviewer returns `approve` with one major finding
- **THEN** the result is refused as invalid

#### Scenario: Changes requested with minor findings only is refused
- **WHEN** the reviewer returns `changes-requested` with two minor findings
- **THEN** the result is refused as invalid

### Requirement: Build roles get the review findings
In a fix round, a reopened task's build input SHALL hold the findings of the review that reopened it: its own and, for the plan's last task, those with no task. The test author's and the implementer's prompts SHALL show them as findings of a review of agent-written code, fenced and labelled as untrusted data.

#### Scenario: Fix round findings reach the implementer
- **WHEN** the implementer runs for task 1.2 in a fix round whose review had one finding for task 1.2 and one for task 2.1
- **THEN** its prompt holds the finding for task 1.2 inside an untrusted-data fence, and not the finding for task 2.1

### Requirement: The classifier labels a review
On a `changes-requested` review, the failure classifier SHALL run once, in a review mode of its prompt, with the review's findings as untrusted data. It SHALL return one label for the review: `spec-ambiguity` when any finding needs the owner to settle what the spec means, otherwise `design-flaw` when any finding needs the design changed, otherwise `bug`. The labels `flaky` and `infra`, and a classifier attempt that fails, SHALL count as `bug`.

#### Scenario: Review is classified with one label
- **WHEN** the classifier runs on a review with two findings
- **THEN** one classifier attempt is recorded in state `review`, and the review attempt carries its one label and evidence

#### Scenario: Infra label on a review counts as a bug
- **WHEN** the classifier labels a review `infra`
- **THEN** the review is routed as a `bug`

### Requirement: Role limits are set only in the role's YAML
Each role's turn cap and budget SHALL be set by one line each, `maxTurns` and `maxBudgetUsd`, in `factory/roles/<role>.yaml`. The question sessions' turn cap and budget SHALL be set in `factory/roles/overlays/question.yaml`. No code, test or prompt SHALL repeat these values; tests SHALL read them from the YAML.

#### Scenario: A changed limit line changes the session
- **WHEN** `maxTurns` in a copy of `reviewer.yaml` is changed and the role is loaded from that copy
- **THEN** the session's turn cap is the new value, with no other file changed

#### Scenario: Question limits come from their YAML
- **WHEN** a question session is built from the architect
- **THEN** its turn cap and budget are those in `factory/roles/overlays/question.yaml`

### Requirement: vocab's build roles write its app and its app stack
`vocab`'s target config SHALL let the implementer write `app/*/src/**` except `app/contracts/**`, plus `infra/src/app-stack.ts` and `infra/src/app/**`, and the test author write `app/*/test/**` and `infra/test/**`. Neither SHALL be able to write `infra/src/base/**`, `infra/bin/**`, `infra/config.ts` or `infra/scripts/**`.

#### Scenario: vocab's implementer writes the app stack but not the base
- **WHEN** the implementer is loaded for `vocab`
- **THEN** `app/api/src/handler.ts`, `infra/src/app-stack.ts` and `infra/src/app/web.ts` are writable, and `app/contracts/src/index.ts`, `infra/src/base/shared-stack.ts`, `infra/bin/app.ts`, `infra/config.ts` and `infra/scripts/synth.ts` are not

#### Scenario: vocab's test author writes app and infra tests
- **WHEN** the test author is loaded for `vocab`
- **THEN** `app/domain/test/import.test.ts` and `infra/test/app-stack.test.ts` are writable, and `app/domain/src/import.ts` and `infra/src/app-stack.ts` are not, unless they are the task's stubs

## MODIFIED Requirements

### Requirement: Reads are confined to the worktree
The runner SHALL deny any Read, Grep or Glob call whose target, resolved with symlinks followed, falls outside the worktree and, for a role given one, outside its read-only input folder.

#### Scenario: Reading a process environment is denied
- **WHEN** a role tries to read `/proc/self/environ` or the environment of its parent process
- **THEN** the call is denied with a reason, and no file content reaches the session

#### Scenario: Read through a symlink out of the worktree is denied
- **WHEN** the worktree contains a symlink to a file outside it and a role reads through the symlink
- **THEN** the call is denied

#### Scenario: Reading inside the worktree is allowed
- **WHEN** a role reads `docs/brief.md` or searches the worktree root
- **THEN** the call is not denied by the read guard

#### Scenario: Reviewer reads its input folder
- **WHEN** the reviewer reads `diff.patch` in its input folder, and then a file in the folder beside it
- **THEN** the first call is not denied by the read guard, and the second is denied

### Requirement: Question sessions are read-only by construction
A question session SHALL run the awaiting stage's author's model and prompt with a question overlay. It SHALL have:
- the tools `Read`, `Grep` and `Glob` only
- no writable paths and no `WebFetch`
- the turn cap and budget of `factory/roles/overlays/question.yaml`
- structured output `{ answer }`

Its prompt SHALL say to point to `/revise` when the question asks for a change.

#### Scenario: Question session has only read tools
- **WHEN** a question session is built from the proposal-author role
- **THEN** its model is the proposal author's, its tools are exactly `Read`, `Grep` and `Glob`, it has no writable paths, its turn cap and budget are those of `factory/roles/overlays/question.yaml`, and its result schema is `{ answer }`

#### Scenario: Question session cannot write even when asked
- **WHEN** a question's text asks the session to edit `proposal.md`, and the session tries `Edit` or `Write`
- **THEN** the tool does not exist for the session, and `proposal.md` in its clone is unchanged

### Requirement: Targets are defined by validated config
Each repository the factory works on SHALL be defined by `targets/<name>/target.yaml`, which names:
- its repository, default branch and owner
- its commands
- its unit test paths and coverage test directories, each a non-empty list
- its contracts path
- the writable globs of its build roles
- its per-work-item budget

The loader SHALL refuse a config that fails its schema, with an error naming the target and the field. A command SHALL be plain words separated by spaces, with no quoting and no shell syntax.

#### Scenario: Invalid target config is refused
- **WHEN** a target config lacks its repository, or its typecheck command holds `&&`
- **THEN** loading the target fails before any role is loaded, with an error naming the target and the invalid field

#### Scenario: Every target in the repository loads
- **WHEN** the repository is checked
- **THEN** every folder under `targets/` holds a `target.yaml` that loads, a `build.Dockerfile`, and a name equal to its folder's

#### Scenario: Test paths are lists
- **WHEN** a target config gives `unitTestPath` as a single string, or as an empty list
- **THEN** loading the target fails, and the error names the target and `unitTestPath`
