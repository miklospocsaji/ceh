## ADDED Requirements

### Requirement: A proposal is checked as it will be archived
Proposal SHALL accept an attempt only if the change can be archived and the specs it changes then pass OpenSpec's strict check. It SHALL find this out on a temporary copy and leave the work item's worktree unchanged. A failure SHALL count as a failed attempt with the reason `invalid-change`, and its evidence SHALL name each too long requirement with its length and the limit.

#### Scenario: Overlong modified requirement is retried
- **WHEN** an attempt's MODIFIED requirement "Web app lists and creates trajectories" has 512 characters, and `openspec validate <id> --strict` passes
- **THEN** nothing is committed, the attempt is recorded as failed with `invalid-change`, and the next attempt's evidence names the capability, that requirement, 512 and 500

#### Scenario: Delta that the archive would refuse is retried
- **WHEN** an attempt modifies a requirement that the current spec does not have
- **THEN** the attempt fails with `invalid-change`, and the next attempt's evidence quotes OpenSpec's message with that header

#### Scenario: Problem in another spec does not fail the proposal
- **WHEN** a spec that the change has no delta for has a too long requirement
- **THEN** the attempt is accepted

#### Scenario: Change without delta specs passes the archived check
- **WHEN** an attempt sets `skip_specs: true` and writes no delta spec
- **THEN** the attempt is accepted

#### Scenario: Archived check leaves no trace
- **WHEN** an attempt passes the check
- **THEN** the proposal commit holds the active change folder and no change under `openspec/specs/` or `openspec/changes/archive/`

### Requirement: Release checks the archived specs before it pushes
After `openspec archive`, and before it commits or pushes, Release SHALL run OpenSpec's strict check on all specs, also for a follow-up pull request. If it fails, Release SHALL push nothing and escalate the work item, naming each failing spec and requirement, and free `test`.

#### Scenario: Archived specs that fail the strict check are not pushed
- **WHEN** an accepted change's requirement has 512 characters once archived
- **THEN** the change branch keeps its accepted head and its active change folder, the work item escalates with `stopped_in` `releasing`, `test` is free, and the comment names the requirement and its length

#### Scenario: Follow-up archive that fails the strict check opens no pull request
- **WHEN** a change was merged by hand, and its archived specs fail the strict check
- **THEN** no branch `archive-<change-id>` is pushed, no pull request is opened, and the work item escalates naming the requirement

### Requirement: A merge stopped after the archive says how to go on
When Release stops after the archive, because a check failed or did not succeed in time, GitHub refused the merge, or the head is not the archive commit, its comment SHALL say how to make a fix:
- on the change branch: the filled-in commands that reset it to the accepted commit, then `/resume`
- on a follow-up: fix the default branch, close the follow-up, then `/resume`

For a check or a refused merge, it SHALL also say that `/resume` is enough once the cause is gone, if no commit has to change.

#### Scenario: Failed check names both ways on
- **WHEN** the archive commit's `check` fails
- **THEN** the comment says to run the check again and reply `/resume` if nothing has to change, and otherwise gives the commands that reset the branch to the accepted commit

#### Scenario: Push on the archive commit gets the reset commands
- **WHEN** Release stops because the owner pushed a commit on top of the archive commit
- **THEN** the comment gives the commands that reset the branch to the accepted commit, and does not say that `/resume` alone reviews the new head

#### Scenario: Refused merge gets the reset commands
- **WHEN** the checks succeeded and GitHub refuses the merge because of a conflict
- **THEN** the comment quotes GitHub's message, says to reply `/resume` if nothing on the branch has to change, and otherwise gives the commands that reset the branch to the accepted commit and merge the default branch into it

#### Scenario: Stopped follow-up is fixed on the default branch
- **WHEN** a change was merged by hand, the follow-up pull request's `check` fails, and the owner fixes the default branch, closes the follow-up as its comment says and comments `/resume`
- **THEN** a new follow-up pull request archives the change from the default branch's new head

#### Scenario: Resume after a repeated check goes on with the release
- **WHEN** the archive commit's `check` failed, passes when run again, and the owner comments `/resume`
- **THEN** the pull request is merged with no new review, deploy to `test` or acceptance

#### Scenario: Fix without the archive commit is reviewed
- **WHEN** the owner resets the branch to the accepted commit, commits a fix, pushes it and comments `/resume`
- **THEN** the new execution enters Review with the new head

## MODIFIED Requirements

### Requirement: `/resume` that cannot continue is answered
A `/resume` that does not start an execution SHALL be answered and change nothing:
- "running" while the execution runs
- refused on a closed issue whose pull request is not merged
- "the PR is open"
- "no work item; label the issue `factory`"
- "done; open a new issue" for a `released` or `rejected` work item
- refused in `releasing` when the unmerged branch was changed after its archive commit, with the commands that reset it

#### Scenario: Resume while running is answered
- **WHEN** the owner comments `/resume` while the work item's execution is running
- **THEN** no execution starts, and the issue gets a reply saying the work item is running

#### Scenario: Resume on a closed issue is refused
- **WHEN** the owner comments `/resume` on a closed issue whose work item is `aborted` and whose pull request is not merged
- **THEN** no execution starts, and the reply says to reopen the issue first

#### Scenario: Resume with the pull request open is answered
- **WHEN** the owner comments `/resume` on an issue whose work item is `pr-open`
- **THEN** no execution starts, and the reply says the pull request is open

#### Scenario: Resume with no work item is answered
- **WHEN** the owner comments `/resume` on an issue of the target with no work item
- **THEN** no execution starts, and the reply says there is no work item and that labelling the issue `factory` starts one

#### Scenario: Resume after release is answered
- **WHEN** the owner comments `/resume` on an issue whose work item is `released`
- **THEN** no execution starts, and the reply says the work item is released and a new issue starts new work

#### Scenario: Resume of an archived and changed branch is refused
- **WHEN** the owner pushes a commit on top of the archive commit of a work item escalated in `releasing`, whose pull request is not merged, and comments `/resume`
- **THEN** no execution starts, the work item stays `escalated`, and the reply gives the commands that reset the branch to the accepted commit

### Requirement: A release resumes where it stopped
A resumed work item in `releasing`, or in any state with its pull request merged, SHALL enter Release, after waiting for `test`. The exception is one stopped in `releasing` with an unmerged pull request whose head is neither the accepted commit nor its archive commit and still holds the active change folder: Adopt SHALL enter Review. Each Release step SHALL skip what is done already. A `released` or `rejected` work item SHALL have no entry.

#### Scenario: Resume in release skips what is done
- **WHEN** a work item escalated after its merge, at the production smoke check, is resumed
- **THEN** the new execution waits for `test`, adds no archive commit and merges nothing, and deploys production again
