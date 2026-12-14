## ADDED Requirements

### Requirement: Targets name their production environment
A target config SHALL name its `prod` environment: the synth command, the stacks that may be deployed, the smoke URL and the web URL. `prod` SHALL have no branch, since it is always deployed from the default branch. The loader SHALL refuse a config that lacks one of them.

#### Scenario: vocab's production environment loads
- **WHEN** the target `vocab` is loaded
- **THEN** its production environment synthesises with `pnpm infra:synth --env prod --out {out}`, the only stack it may deploy is `VocabApp-prod`, its smoke URL is `https://api.vocab.logtion.app/health` and its web URL is `https://vocab.logtion.app`

#### Scenario: Target without a production environment is refused
- **WHEN** a target config's `environments` has no `prod`, or its `prod` lists no stack
- **THEN** loading the target fails, and the error names the target and the field

### Requirement: Production settings cannot reach the test environment
The `prod` synth command SHALL follow the rules of every target command and hold the placeholder `{out}` once, and no other placeholder. The `prod` smoke and web URLs SHALL be literal `https` URLs. No stack SHALL be listed for both `test` and `prod`. The loader SHALL refuse a target that breaks a rule.

#### Scenario: Stack in both environments is refused
- **WHEN** a target lists `VocabApp-test` for both `test` and `prod`
- **THEN** loading the target fails, and the error names `VocabApp-test`

#### Scenario: Production smoke URL that is not literal is refused
- **WHEN** a target's `prod` smoke URL is `{ApiUrl}/health`
- **THEN** loading the target fails, and the error names the smoke URL

### Requirement: Targets name the checks a merge waits for
A target config SHALL list under `merge.checks` the names of the check runs or commit statuses that must succeed on a pull request's head before the factory merges it. The list SHALL hold at least one name and no name twice.

#### Scenario: vocab's merge checks load
- **WHEN** the target `vocab` is loaded
- **THEN** a merge waits for the check `check`

#### Scenario: Target without merge checks is refused
- **WHEN** a target config has no `merge`, or its `merge.checks` is empty
- **THEN** loading the target fails, and the error names the field

### Requirement: The reviewer turns an owner revision into findings
For a `/revise` at acceptance, the reviewer SHALL run read-only, as for a review, with the overlay `overlays/revise.md` and the owner's comment in its input folder, fenced as the owner's feedback. It SHALL answer `changes-requested`, with findings naming the task whose code or tests must change, or none, and their kind. Its prompt SHALL say the comment is what must change, not something to judge.

#### Scenario: Owner revision reaches the reviewer as feedback
- **WHEN** the reviewer runs for the acceptance `/revise make the empty list say "No books yet"`
- **THEN** its prompt holds the overlay for an owner revision, its input folder holds the comment inside the owner's-feedback fence, and its tools are exactly `Read`, `Grep` and `Glob`

### Requirement: Questions at acceptance go to the reviewer
A `/question` at acceptance SHALL run a question session of the reviewer, with the reviewer's model and prompt and the question overlay, in the change branch's worktree at its head, with Review's input folder and the last QA report as a second read root. It SHALL have the tools `Read`, `Grep` and `Glob` only, no writable paths, and the turn cap and budget of `factory/roles/overlays/question.yaml`.

#### Scenario: Acceptance question session reads the change as built
- **WHEN** a question session is built for a work item awaiting acceptance
- **THEN** its model is the reviewer's, its tools are exactly `Read`, `Grep` and `Glob`, its working directory is the worktree at the branch head, its input folder holds the diff and the last QA report, and its limits are those of `factory/roles/overlays/question.yaml`

## MODIFIED Requirements

### Requirement: Review findings name their task and kind
Each finding of a `code-review-result` SHALL have a `severity` (`blocker`, `major` or `minor`), a `location`, a `summary`, a `task` (a task id of the plan, or `null`) and a `kind` (`code` or `test`). A finding that asks for a test to be added or changed SHALL be `kind: test`, even when code must change too; the reviewer's prompt and the schema's description of `kind` SHALL say so. A finding whose task is not in the plan SHALL fail the attempt as an invalid result. The design reviewer's `review-result` SHALL stay as it is, with no task or kind.

#### Scenario: Finding with an unknown task is refused
- **WHEN** the reviewer returns a finding with the task `9.9` for a plan with tasks 1.1 and 1.2
- **THEN** the attempt fails as an invalid result, and the evidence names `9.9`

#### Scenario: Design review findings need no task
- **WHEN** the design reviewer returns findings with a severity, location and summary and no task or kind
- **THEN** its result is accepted

#### Scenario: Finding that asks for a regression test is a test finding
- **WHEN** the reviewer's prompt and the `code-review-result` schema are rendered for the `vocab` target
- **THEN** both say that a finding asking for a test to be added or changed is `kind: test`, and a fix round for a task with such a finding starts with the test author
