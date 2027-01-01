# Spec Delta

## ADDED Requirements

### Requirement: Proposal author revises the specs at acceptance
For an acceptance `/revise`, the proposal author SHALL run in a mode of its own, with its model, and a turn cap and budget set in the mode's own file. It SHALL write only the change's `proposal.md`, delta specs, `design.md` and `tasks.md`, and the documents the target names, and SHALL have no `WebFetch` and no Bash. Its result SHALL say whether it changed anything, what changed, what the specs do not hold, and which documents still say otherwise.

#### Scenario: Revision mode has its own paths
- **WHEN** the proposal author's acceptance mode is loaded for `vocab`
- **THEN** it may write the four kinds of change documents and `docs/design-system.md`, not `.openspec.yaml`, a contract, source or a test, and its tools are Read, Grep, Glob, Edit and Write

#### Scenario: First proposal cannot write the target's documents
- **WHEN** the proposal author is loaded for a proposal
- **THEN** its writable paths are those it had before, without `docs/design-system.md`

#### Scenario: Revision mode has its own limits
- **WHEN** the proposal author's acceptance mode is loaded, and its session stops on the turn cap
- **THEN** it ran with 60 turns and $3, a proposal still has 30 turns, and the escalation and `/status` name `factory/roles/overlays/revise-specs.yaml` as the file to change

### Requirement: Proposal author is told how to revise at acceptance
The mode's prompt SHALL say that the owner's words are decisions, that the specs are changed only where they contradict them, and that every example of a changed value changes with it. It SHALL say that scenario titles, capabilities and the plan's tasks stay. Where the owner names no value, it SHALL take the one the change was already built with for this revision, or else choose one, and say so in its result.

#### Scenario: Revision prompt keeps examples consistent
- **WHEN** the mode's prompt is rendered
- **THEN** it says that when a limit changes, the values just below and beyond it in other scenarios change too, and that scenario titles stay as they are

#### Scenario: Revision prompt settles a missing value
- **WHEN** the mode's prompt is rendered for the comment "the swipe is too short"
- **THEN** it holds the comment in the owner's-feedback fence, and says how to choose a value the owner did not name and to report it

### Requirement: Reviewer respects the owner's revisions
Review's input folder SHALL hold every applied acceptance `/revise` of the work item, oldest first, with the `/resume` text given to its Triage, fenced as the owner's feedback. The reviewer's prompt SHALL say that they are the owner's decisions, that a later one wins, and that they win over the issue, the change's documents and the repository's. It SHALL say never to ask for an undo of one, and to check that the change does what they ask.

#### Scenario: Review gets the owner's revisions
- **WHEN** Review runs on a change that was revised twice at acceptance
- **THEN** its input folder holds both comments in order inside the owner's-feedback fence, and its `README.md` names the file

#### Scenario: Review without a revision has no such file
- **WHEN** Review runs on a change that was never revised at acceptance
- **THEN** its input folder holds no file of revisions

#### Scenario: Reviewer is told not to undo a revision
- **WHEN** the reviewer is loaded
- **THEN** its prompt says that code which follows an owner revision is right where an older document says otherwise, and that such a document is at most a `minor` finding

### Requirement: Reviewer accepts tests that take two forms
The reviewer's prompt SHALL say that a task may change an existing test it would break so that it accepts the old and the new form, also in a file that `tasks.md` does not name. It SHALL say that this alone is no finding, that an old form left when no later task can remove it is at most `minor`, and that the task's own tests must accept only the new form.

#### Scenario: Reviewer is told about tests that accept two forms
- **WHEN** the reviewer is loaded for the `vocab` target
- **THEN** its prompt says that such a test is allowed, that a leftover old form is at most a `minor` finding, and that anything else weakened in the test is still a finding

### Requirement: Targets name the documents a revision may correct
A target config MAY list, under `writable.proposal-author`, documents outside the change's folder that a revision at acceptance may correct. Each SHALL be a literal path of a Markdown file, with no wildcard, and none SHALL be under `docs/adr/`. The reviewer SHALL be told that a change to one of them is no change outside the tasks. A target that lists none SHALL load, and its revisions change only the change's folder.

#### Scenario: vocab's design system can be corrected
- **WHEN** the target `vocab` is loaded
- **THEN** the documents a revision may correct are exactly `docs/design-system.md`

#### Scenario: Wildcard document is refused
- **WHEN** a target lists `docs/**` or `docs/adr/0001-stack.md` there
- **THEN** loading the target fails, and the error names the path

### Requirement: Planner is told about tests a task breaks
The planner's prompt SHALL say to look in the whole repository for existing tests that a task's change will break, and to list their files among that task's tests. It SHALL say to give the task the scenario of such a test when the task makes it pass in full, and otherwise to write in `tasks.md` that the test must pass before and after the task, and which later task, if any, removes the old form from it.

#### Scenario: Planner is told to look for broken tests
- **WHEN** the planner is loaded for the `vocab` target
- **THEN** its prompt says to search the whole repository for existing tests that a task breaks, to list their files among the task's tests, and when the task gets such a test's scenario

#### Scenario: Planner is told never to plan a failing test of another task
- **WHEN** the planner is loaded for the `vocab` target
- **THEN** its prompt says that a test which is not the task's own must pass before and after the task, that the red gate refuses it otherwise, and that a later task removes the old form when there is one

### Requirement: Test author is told to keep other tests passing
The test author's prompt SHALL say to change an existing test that is not the task's own, and that the task will break, so that it passes on the code before and after the task, and to weaken nothing else in it. It SHALL say that the task's own tests accept only the new form, that this holds also when `tasks.md` expects such a test to fail, and that a test of behaviour the change removes is taken out in the task that removes it.

#### Scenario: Test author is told to keep other tests passing
- **WHEN** the test author is loaded for the `vocab` target
- **THEN** its prompt says that a broken test of another task or spec must accept the old and the new form, that the task's own tests accept only the new one, and that this goes before what `tasks.md` says

#### Scenario: Test author is told to take out tests of removed behaviour
- **WHEN** the test author is loaded for the `vocab` target
- **THEN** its prompt says that a test whose scenario the change removes, with no successor, is taken out in the task that removes the behaviour, and that no other test may be taken out

## MODIFIED Requirements

### Requirement: The reviewer turns an owner revision into findings
For a `/revise` at acceptance, the reviewer SHALL run read-only, as for a review, on the revised specs, with the overlay `overlays/revise.md` and the owner's comment in its input folder, fenced as the owner's feedback. It SHALL answer `changes-requested`, with findings naming the task whose code or tests must change, or none, and their kind. Its prompt SHALL say the comment is what must change, not something to judge, and to repeat an open finding only if it still holds.

#### Scenario: Owner revision reaches the reviewer as feedback
- **WHEN** the reviewer runs for the acceptance `/revise make the empty list say "No books yet"`
- **THEN** its prompt holds the overlay for an owner revision, its input folder holds the comment inside the owner's-feedback fence, and its tools are exactly `Read`, `Grep` and `Glob`

#### Scenario: Open findings reach the mapping
- **WHEN** the reviewer maps a revision while task 1.5 is pending with an earlier review's finding
- **THEN** its input folder holds that finding, and its prompt says to repeat it only if it still holds under the revised specs and the owner's comment
