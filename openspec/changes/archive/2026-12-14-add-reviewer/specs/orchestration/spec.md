## RENAMED Requirements

- FROM: `### Requirement: A pull request opens when every task is done`
- TO: `### Requirement: A pull request opens when Review approves`

## ADDED Requirements

### Requirement: Review checks the built change
Once every task of the plan is done, the work item SHALL become `reviewing` and the reviewer SHALL run once on the change as built. Its result SHALL be recorded as an attempt in state `review`, with the review as its result and its input folder in the artifact store under `work-items/<change-id>/review/<n>/`. An approving review SHALL go on to OpenPullRequest.

#### Scenario: Review runs after the last task
- **WHEN** the last task of a plan of three is done
- **THEN** the work item is `reviewing`, one reviewer attempt in state `review` is recorded with its review as its result, and the artifact store holds that review's input folder

#### Scenario: Approving review goes on to the pull request
- **WHEN** the reviewer approves
- **THEN** no task is reopened, the classifier does not run, and the pull request opens

### Requirement: A review counts only for the head it read
Each reviewer attempt SHALL record the branch head it read, as `commit.txt` beside its `review.json`. A repeated or resumed Review SHALL reuse a finished review only when its commit is the branch head, or when its tasks are reopened already. Any other finished review is stale, one with no `commit.txt` included, and the reviewer SHALL run again on the head. A stale review SHALL NOT count as a failed reviewer attempt, nor as a review round unless it was routed.

#### Scenario: Review of an older head is not reused
- **WHEN** a review approved, then the owner pushes a commit to the change branch and the work item is resumed in `reviewing`
- **THEN** the reviewer runs again on the new head, and the pull request opens only on that review's approval

### Requirement: A pull request opens only on an approval of the head
OpenPullRequest SHALL refuse an approving review whose `commit.txt` is missing or is not the branch head, and open no pull request.

#### Scenario: Pull request refuses an approval of another head
- **WHEN** the open-PR state runs for a work item whose latest review approved, but the branch head is not the commit that review read
- **THEN** it is refused, and no pull request is opened

### Requirement: Review attempts are retried with evidence
A reviewer attempt that fails with an invalid result or an error SHALL be retried with its failure as evidence, up to 3 attempts per review, and the work item SHALL escalate after the third. A reviewer attempt stopped on its turn cap or budget SHALL escalate at once, with no retry.

#### Scenario: Invalid review is retried
- **WHEN** the reviewer's first attempt returns a finding naming task 9.9, which is not in the plan
- **THEN** a second attempt runs with evidence naming the unknown task, and the work item stays `reviewing`

#### Scenario: Reviewer stopped on a limit escalates at once
- **WHEN** the reviewer's attempt stops on its turn cap
- **THEN** no second attempt runs, and the work item is `escalated` with `stopped_in` `reviewing`

### Requirement: Changes requested start a fix round
On `changes-requested`, the failure classifier SHALL label the review. On `bug`, the tasks the findings name SHALL be reopened, and a finding with no task SHALL reopen the plan's last task. Each reopened task's line SHALL be unticked in `tasks.md`, in one commit by the App's bot for the round, and pushed. In the ledger the task SHALL become pending, naming the review attempt that reopened it. The issue SHALL get one comment for the round with its findings, its label and the reopened tasks.

#### Scenario: Finding without a task reopens the last task
- **WHEN** a `bug` review's only blocker finding has the task `null`, in a plan whose last task is 2.1
- **THEN** task 2.1 is reopened, and no other task is

#### Scenario: Fix round is announced on the issue
- **WHEN** a review requests changes and is labelled `bug`
- **THEN** the issue gets one comment listing the findings with their severity, task and kind, the label `bug`, and the reopened tasks

### Requirement: Reopened tasks are rebuilt with the findings
The build loop SHALL rebuild the reopened tasks in plan order, with the findings as evidence. A reopened task SHALL start with the test author if a finding for it is `kind: test`, and with the implementer otherwise, and its retry limits SHALL count from the reopening. No task SHALL be added to the plan. Once the reopened tasks are done, Review SHALL run again.

#### Scenario: Bug finding reopens its task
- **WHEN** a review of a plan with tasks 1.1, 1.2 and 2.1 requests changes with one major `code` finding for task 1.2, and the classifier labels it `bug`
- **THEN** one commit unticks task 1.2 in `tasks.md`, task 1.2 is pending in the ledger, the implementer runs for it with the finding in its input, tasks 1.1 and 2.1 are not rebuilt, and Review runs again once task 1.2 is done

#### Scenario: Test finding sends the test author first
- **WHEN** a `bug` review has one `test` finding and one `code` finding for task 1.1
- **THEN** the test author runs for task 1.1 before the implementer, and both get the findings in their input

#### Scenario: Fix round adds no task
- **WHEN** a fix round reopens tasks 1.2 and 2.1
- **THEN** the plan in the ledger and in `tasks.md` holds the same task ids as before the review

### Requirement: A review's design flaw sends the change back to Design
On a `changes-requested` review labelled `design-flaw`, the named tasks SHALL be reopened as in a fix round, and the work item SHALL go back to Design, with the findings as the architect's evidence. It SHALL then go through its design route and Plan, which re-plans the unfinished tasks. A re-planned task that was reopened SHALL start with the test author. The flaw SHALL count toward the work item's design-flaw limit.

#### Scenario: Review design flaw re-plans the reopened tasks
- **WHEN** a `medium` change's review requests changes for task 1.2, labelled `design-flaw`, while tasks 1.1 and 1.2 are done
- **THEN** task 1.2 is unticked, the architect runs with the findings as evidence, the design reviewer and the planner run, task 1.1 stays done and is not rebuilt, the re-planned task 1.2 starts with the test author, and Review runs once it is done

#### Scenario: Review design flaw counts toward the design-flaw limit
- **WHEN** a work item that has gone back to Design twice gets a review labelled `design-flaw`
- **THEN** the work item escalates, and it does not go back to Design

### Requirement: A review's spec ambiguity escalates
A `changes-requested` review labelled `spec-ambiguity` SHALL escalate the work item, with `stopped_in` `reviewing`. The escalation comment SHALL hold the findings and the classifier's evidence. No task SHALL be reopened.

#### Scenario: Spec ambiguity from review escalates
- **WHEN** a review requests changes and the classifier labels it `spec-ambiguity`
- **THEN** the work item is `escalated` with `stopped_in` `reviewing`, no task is reopened, and the issue has one comment with the findings and the classifier's evidence

### Requirement: Review rounds are limited
A work item SHALL have at most 2 review rounds, counted as `changes-requested` reviews since its start or since the last `/resume` that met it escalated, whatever their label. The count SHALL be stored as `work_items.review_rounds`. A third `changes-requested` SHALL escalate the work item with the findings, and no task SHALL be reopened.

#### Scenario: Third changes-requested escalates
- **WHEN** the reviewer requests changes a third time in one work item
- **THEN** the work item is `escalated` with `stopped_in` `reviewing`, its `review_rounds` is 3, no task is reopened, and the escalation comment holds the third review's findings and says the round limit was reached

### Requirement: The pull request carries the review
When the pull request is opened after Review approved, the approving review SHALL be posted on it once, as one pull request review with the event `COMMENT`, whose body holds the verdict and every finding with its severity, location, task and kind, or says there are none. The pull request's body SHALL hold a review section that names the round in which Review approved, and the verdict and number of findings of each round.

#### Scenario: Review is posted as a comment review
- **WHEN** the pull request opens after an approving review with two minor findings, and OpenPullRequest runs a second time
- **THEN** the pull request has exactly one review by the App's bot, with the event `COMMENT`, listing both findings

#### Scenario: Approving review with no findings is posted
- **WHEN** the pull request opens after an approving review with no findings
- **THEN** the pull request has one `COMMENT` review that says the reviewer approved with no findings

#### Scenario: Pull request body summarises the review rounds
- **WHEN** the pull request opens after a first review that requested changes with three findings and a second that approved
- **THEN** its body's review section says Review approved in round 2, and lists round 1 as `changes-requested` with 3 findings and round 2 as `approve`

### Requirement: Sessions stopped on a limit name the limit
When an escalation follows a role attempt that stopped on its turn cap or its budget, the escalation comment SHALL name the role, the limit (`maxTurns` or `maxBudgetUsd`), its value and the role's YAML file. Values SHALL be read from the loaded role. `/status` SHALL say the same for the work item's last failed attempt when it stopped on a limit.

#### Scenario: Escalation names the reviewer's turn cap
- **WHEN** the reviewer stops on its turn cap, with `maxTurns` set in `factory/roles/reviewer.yaml`
- **THEN** the escalation comment names the role `reviewer`, the limit `maxTurns`, the value from that file and the path `factory/roles/reviewer.yaml`

#### Scenario: Build escalation names the implementer's budget
- **WHEN** a task escalates after its third implementer attempt, which stopped on its budget
- **THEN** the escalation comment names the role `implementer`, the limit `maxBudgetUsd`, its value from `factory/roles/implementer.yaml` and the file

#### Scenario: Status names the limit of the last failure
- **WHEN** the owner comments `/status` on a work item escalated after the reviewer stopped on its budget
- **THEN** the reply names the role `reviewer`, the limit `maxBudgetUsd` and its value

## MODIFIED Requirements

### Requirement: Run stops at the requested state
A local run SHALL stop at the requested point:
- `--until proposal` after a valid proposal is pushed
- `--until design` after the design is accepted
- `--until plan` after the plan is stored
- `--until pr` after the build loop, Review and its fix rounds, once Review approved and the pull request opened

A local run SHALL never go past that point. It SHALL stop at any open approval, which `pnpm factory approve --issue <n>` closes. After Proposal, it SHALL post a summary comment (why, what changes, affected capabilities, complexity, open questions) and leave the work item `awaiting-proposal-approval`.

#### Scenario: Summary comment is posted
- **WHEN** a run with `--until proposal` completes
- **THEN** the issue has a comment listing the change id, affected capabilities, complexity and open questions, and the work item state is `awaiting-proposal-approval`

#### Scenario: Local run reaches the pull request
- **WHEN** the owner runs `pnpm factory approve --issue 12` for a `small` work item awaiting proposal approval, then `pnpm factory run --issue 12 --until pr`
- **THEN** the plan's tasks are built in order, each is ticked in `tasks.md`, the reviewer runs, a pull request is open from the change branch with the review posted on it, and the work item is `pr-open`

#### Scenario: Local run fixes what the review sends back
- **WHEN** a local run with `--until pr` gets a first review that requests changes for task 1.1, labelled `bug`, and a second that approves
- **THEN** task 1.1 is rebuilt once, the reviewer runs twice, and the run ends with the pull request open

### Requirement: A pull request opens when Review approves
When Review has approved the change as it stands, the worker SHALL open one pull request from the change branch to the target's default branch, or reuse the open one. A work item whose latest review did not approve SHALL be refused. The pull request's body SHALL list the tasks, the review rounds, each role's tokens and estimated cost, and the issue. The issue SHALL get a comment linking it, and the work item SHALL become `pr-open`.

#### Scenario: Pull request is opened once
- **WHEN** the open-PR state runs twice for a work item whose review approved
- **THEN** exactly one pull request exists for the branch, its body lists the tasks, the review rounds and the cost, and the issue has one comment linking it

#### Scenario: Pull request targets the default branch
- **WHEN** the open-PR state runs for a target whose default branch is `main`
- **THEN** the pull request's base is `main`

#### Scenario: No pull request before Review approves
- **WHEN** the open-PR state runs for a work item whose tasks are all done but whose latest review requested changes
- **THEN** it is refused, and no pull request is opened

### Requirement: Commands that arrive while a role runs are not kept
An `/approve`, `/revise` or `/question` that arrives while the work item is in `intake`, `proposal`, `proposal-approved`, `design`, `design-review`, `plan` or `reviewing` SHALL get the busy reply: "`<state>` is running, so your `/<verb>` was not applied and is not kept. Send it again when the factory asks for your approval.", quoting the command's first line. It SHALL NOT be applied later.

#### Scenario: Command while a role runs gets the busy reply
- **WHEN** the owner comments `/approve` while the work item is in `proposal`, and the proposal later comes to await approval
- **THEN** the issue gets one comment saying `proposal` is running and the `/approve` was not applied and is not kept, quoting `/approve`, and the work item stays `awaiting-proposal-approval` with its approval open

#### Scenario: Command while reviewing gets the busy reply
- **WHEN** the owner comments `/revise use a cookie` while the work item is `reviewing`
- **THEN** the issue gets one comment saying `reviewing` is running and the `/revise` was not applied and is not kept, and the review goes on unchanged

### Requirement: `/status` says where the work item stands
`/status` SHALL reply with:
- the work item's change id and state
- its current step (for `build`, the task being built)
- the tasks done out of the plan's
- the review rounds so far, out of the limit
- the number of attempts and the estimated cost so far
- what the factory waits for

With no work item, it SHALL say so and that labelling the issue `factory` starts one. It SHALL change nothing but the ledger's record of the command.

#### Scenario: Status while awaiting approval
- **WHEN** the owner comments `/status` while the work item awaits proposal approval after one proposal attempt that cost $0.80
- **THEN** the reply names the change id, the state `awaiting-proposal-approval`, 1 attempt, about $0.80, and that the factory waits for the owner's approval of the proposal

#### Scenario: Status during the build
- **WHEN** the owner comments `/status` while task 1.3 of a plan of five tasks is being built, with tasks 1.1 and 1.2 done
- **THEN** the reply names the state `build`, task 1.3 as the current step, 2 of 5 tasks done, the attempts so far and the cost so far, and that nothing waits for the owner

#### Scenario: Status with no work item
- **WHEN** the owner comments `/status` on an issue of the target that has no work item
- **THEN** the reply says the issue has no work item and that labelling it `factory` starts one

#### Scenario: Status during review
- **WHEN** the owner comments `/status` while the second review of a work item runs, after one fix round
- **THEN** the reply names the state `reviewing`, 1 of 2 review rounds, and that nothing waits for the owner

### Requirement: `/resume` continues a stopped work item
An owner's `/resume [guidance]` SHALL start a new execution named `issue-<n>-resume-<comment id>` with input `{ issueNumber, resume: true }`, when the work item's execution has ended, its issue is open and its pull request is not open. Otherwise it SHALL be answered and change nothing:
- "running" while the execution runs
- refused on a closed issue
- "the PR is open"
- "no work item; label the issue `factory`"
- for a work item escalated after a `changes-requested` review, a `/resume` with no text SHALL be refused with a reply that asks what the builders should change

#### Scenario: Resume starts a new execution
- **WHEN** the owner comments `/resume` on an open issue whose work item is `aborted`
- **THEN** one execution named `issue-<n>-resume-<comment id>` starts with input `{ issueNumber, resume: true }`, and the issue gets one reply saying the work item resumes

#### Scenario: Resume while running is answered
- **WHEN** the owner comments `/resume` while the work item's execution is running
- **THEN** no execution starts, and the issue gets a reply saying the work item is running

#### Scenario: Resume on a closed issue is refused
- **WHEN** the owner comments `/resume` on a closed issue whose work item is `aborted`
- **THEN** no execution starts, and the reply says to reopen the issue first

#### Scenario: Resume with the pull request open is answered
- **WHEN** the owner comments `/resume` on an issue whose work item is `pr-open`
- **THEN** no execution starts, and the reply says the pull request is open

#### Scenario: Resume with no work item is answered
- **WHEN** the owner comments `/resume` on an issue of the target with no work item
- **THEN** no execution starts, and the reply says there is no work item and that labelling the issue `factory` starts one

#### Scenario: Resume after a review escalation needs guidance
- **WHEN** the owner comments `/resume` with no text on a work item escalated after its review was labelled `spec-ambiguity`
- **THEN** no execution starts, and the reply asks for the guidance the builders should get, after `/resume` on the same comment

### Requirement: A resumed execution enters where the work item stopped
On resume, Intake SHALL adopt the work item, storing the new execution's ARN. The execution SHALL enter the state for the work item's state, or `stopped_in`:

| State | Entry |
| --- | --- |
| `intake`, `proposal` | Proposal |
| `awaiting-proposal-approval` | AwaitApproval |
| `proposal-approved` | Approved |
| `design`, `design-review` | Design |
| `awaiting-design-approval` | AwaitDesignApproval |
| `plan` | Plan |
| `build` | BuildTasks, with the unfinished tasks |
| `reviewing` | Review |

There is one exception for `reviewing`: when the work item escalated after a `changes-requested` review, Adopt SHALL start a fix round on that review's findings, reopening its tasks, and enter BuildTasks with them. The `/resume` text then goes to the first build role. Every entry state SHALL accept a work item in its own state.

#### Scenario: Resume during the build skips finished tasks
- **WHEN** a work item aborted in `build` with tasks 1.1 and 1.2 done is resumed
- **THEN** the new execution enters BuildTasks, no role runs for tasks 1.1 and 1.2, the build goes on with task 1.3, and the work item reaches `pr-open`

#### Scenario: Resume at an approval asks again
- **WHEN** a work item aborted while awaiting proposal approval is resumed
- **THEN** the new execution enters AwaitApproval, a new approval is open with a new token, and the summary is posted again

#### Scenario: Resume after approval asks for no second approval
- **WHEN** a work item aborted in `design` after its proposal was approved is resumed
- **THEN** the new execution enters Design, the architect runs, and no proposal approval is asked for

#### Scenario: Resume after an execution failed outside the factory
- **WHEN** a work item is in `plan` and its execution was stopped in the AWS console, and the owner comments `/resume`
- **THEN** a new execution starts and enters Plan, and the planner runs

#### Scenario: Resume during review runs the reviewer again
- **WHEN** a work item aborted while `reviewing` is resumed
- **THEN** the new execution enters Review, the open reviewer attempt is closed `aborted`, a new reviewer attempt runs, and no task is rebuilt

#### Scenario: Resume after a review escalation starts a fix round
- **WHEN** a work item escalated on its third `changes-requested` review, with findings for task 2.1, is resumed with `/resume keep the old error message`
- **THEN** the new execution enters BuildTasks with task 2.1 reopened, the first build role for task 2.1 gets "keep the old error message" as the owner's guidance, its `review_rounds` starts again from 0, and Review runs once task 2.1 is done
