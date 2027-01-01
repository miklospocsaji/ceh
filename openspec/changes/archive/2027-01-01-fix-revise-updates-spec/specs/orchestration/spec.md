# Spec Delta

## ADDED Requirements

### Requirement: An acceptance revision reaches the specs first
Before the reviewer maps an acceptance `/revise`, a session of the proposal author SHALL revise what the comment contradicts in the change's documents and in the documents the target names. The worker SHALL commit and push its changes in one commit before the mapping. When nothing contradicts the comment, no commit SHALL be made. A repeated Triage SHALL NOT revise twice.

#### Scenario: Owner's new limit reaches the spec
- **WHEN** the owner comments `/revise I want to swipe 120px` at acceptance of a change whose delta spec says 80px
- **THEN** one bot commit makes the delta spec say 120px, and the reviewer then maps the comment on a branch head that holds it

#### Scenario: Revision within the specs changes no document
- **WHEN** the owner comments `/revise the card flickers when I let go`, and the specs already ask for a card that springs back
- **THEN** no document is committed, and the reviewer maps the comment

#### Scenario: Triage that died after its commit goes on
- **WHEN** Triage's task dies after the revised specs were pushed, and Triage runs again
- **THEN** no second revision session runs, the branch has one such commit, and the mapping runs

### Requirement: Revised specs keep the plan's scenarios
The worker SHALL accept a revision of the specs only if the change passes strict validation, also as archived, has the same capabilities and scenario titles as before, and keeps every task's line, dependencies, scenarios, files and tests in `tasks.md`. Anything else SHALL be a failed attempt, retried with its evidence up to 3 attempts. The third failure SHALL escalate the work item and free `test`.

#### Scenario: Renamed scenario is refused
- **WHEN** the revision session renames "Swipe right says I know" in the delta spec
- **THEN** the attempt fails as `invalid-change`, nothing is committed, and the next attempt's evidence names the scenario

#### Scenario: Ticked task cannot be changed
- **WHEN** the revision session ticks task 1.4 or changes its files in `tasks.md`
- **THEN** the attempt fails as `invalid-change`, and the evidence names the task

#### Scenario: Third failed spec revision escalates
- **WHEN** three revision sessions in a row leave a change that fails strict validation
- **THEN** the work item is `escalated` with `stopped_in` `reviewing`, `test` is free, no task is reopened, and the comment says that `/resume` tries the revision again

### Requirement: The owner is told what a revision changed
After an acceptance `/revise`, the issue comment that names the findings and the reopened tasks SHALL also say what changed in the specs and documents, or that nothing had to. It SHALL name each part of the comment that the specs do not hold, and each document that still says otherwise.

#### Scenario: Comment says what the specs now say
- **WHEN** a revision changed the swipe limit in the delta spec and in `docs/design-system.md`
- **THEN** the issue's one comment on it says so, with the session's words fenced as untrusted data, beside the findings and the reopened tasks

#### Scenario: Comment names what has no scenario
- **WHEN** the owner's comment also asks for a new sound, which no scenario of the change covers
- **THEN** the comment says that the specs do not hold the sound, and the mapping still names a task for it

### Requirement: An unfinished revision resumes at Triage
A resumed work item SHALL enter Triage when its latest acceptance `/revise` has no successful revision of the specs followed by a mapping, it was not asked for acceptance since, and its pull request is not merged. This SHALL come before every other entry after the build began, a fix round on an escalated review included. The `/resume` text SHALL reach both sessions of Triage as the owner's words, beside the `/revise`.

#### Scenario: Revision from before the specs could change is finished
- **WHEN** a work item was revised at acceptance, only mapped, sent back by Review for departing from the spec, aborted in `build`, and is resumed with `/resume 120px`
- **THEN** the new execution enters Triage, the specs are revised with both texts, the comment is mapped again, and the tasks are built, reviewed, deployed and tested

#### Scenario: Finished revision resumes in the build
- **WHEN** a work item whose acceptance `/revise` was written into the specs and mapped is aborted in `build` and resumed
- **THEN** the new execution enters BuildTasks with the unfinished tasks, and no revision session runs

#### Scenario: Escalated revision is tried again
- **WHEN** a work item that escalated because its revision failed three times is resumed
- **THEN** the new execution enters Triage, with 3 new attempts

### Requirement: A resume says where a new value goes
When the latest acceptance `/revise` of a work item is mapped already, the reply to a `/resume` with text SHALL say that the text goes to the next role and does not change the specs, and that a value other than the specs' belongs in a `/revise` at the next acceptance. A `/resume` without text, one that enters Release, and one whose text Triage still gets SHALL NOT say so.

#### Scenario: New value after the mapping is pointed to the next revise
- **WHEN** a work item whose `/revise` to 120px is written into the specs and mapped is aborted in `build`, and the owner sends `/resume 130px`
- **THEN** the build resumes as before, and the reply says that the specs stay as they are and that a new value belongs in a `/revise` at the next acceptance

### Requirement: A mapping replaces the open findings
When Triage maps a revision while tasks are still unfinished, the reviewer SHALL get the findings those tasks were reopened with. The mapping SHALL reopen the tasks it names and take over every unfinished task that was reopened before. From then on those tasks' builds SHALL get the mapping's findings and no earlier ones. The review and QA round counts SHALL start again from the mapping.

#### Scenario: Stale finding does not reach the builders
- **WHEN** task 1.5 is pending with a review finding "swipe 80px here", and the owner's 120px is mapped with a finding for task 1.4 only
- **THEN** tasks 1.4 and 1.5 are pending naming the mapping, the build of 1.5 gets no earlier finding, and `review_rounds` counts from 0

## MODIFIED Requirements

### Requirement: `/revise` at acceptance starts a fix round
An owner's `/revise <text>` while the work item is `awaiting-acceptance` SHALL close the acceptance approval `revise` and resume the execution with the decision `revise`. Once the specs are revised, a reviewer session SHALL turn the comment into findings that name plan tasks, which SHALL be reopened as in a review fix round, with the findings and the comment as their build input. No classifier SHALL run. The work item SHALL keep `test`, go through Build to QA, and await acceptance again.

#### Scenario: Owner revision reopens the tasks the reviewer names
- **WHEN** the owner comments `/revise the upload button should say Import` at acceptance, and the reviewer's findings for it name task 1.3
- **THEN** one commit unticks task 1.3, task 1.3 is pending naming the reviewer attempt, its first build role gets the finding and "the upload button should say Import", the work item keeps `test`, and the issue gets one comment with the findings and the reopened task

#### Scenario: Revised change is accepted again
- **WHEN** the reopened task 1.3 is done again
- **THEN** Review runs on the new head, the change is deployed to `test` without waiting, QA runs, and after a clean QA run a new acceptance approval is open and announced

#### Scenario: Owner revision is never classified
- **WHEN** the reviewer's findings for an acceptance `/revise` read like a spec question
- **THEN** no classifier attempt is recorded, and the tasks are reopened

### Requirement: Acceptance revisions start the round counts again
An acceptance `/revise` SHALL set the work item's review and QA round counts to 0 before the reopened tasks are built. The refusals of `/revise` (no text, more than 5 revisions in a stage, over the budget) SHALL apply to the acceptance stage, with the per-attempt budgets of the proposal author and the reviewer together.

#### Scenario: Owner revision resets the round counts
- **WHEN** a work item with 2 review rounds and 1 QA round is revised at acceptance
- **THEN** its `review_rounds` and `qa_rounds` are 0 before the reopened tasks are built

#### Scenario: Sixth acceptance revision is refused
- **WHEN** the owner comments `/revise …` at acceptance after 5 applied acceptance revisions
- **THEN** the issue gets a reply saying the limit of 5 revisions is reached and suggesting a new issue, and the acceptance approval stays open
