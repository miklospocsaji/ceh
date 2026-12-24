# Spec Delta

## ADDED Requirements

### Requirement: A design's contracts are checked before they are used
When an accepted design's session changed contract files, its pushed commit SHALL be checked with the `base` gates in the build container, with no role session, before a design reviewer runs or an approval opens. A design that changed no contract file SHALL need no check. The check SHALL be recorded in the ledger as an attempt of its own, with the commit it checked and its gates result.

#### Scenario: Contract change is checked before the owner is asked
- **WHEN** a `large` change's architect changes a contract file, and the design is pushed
- **THEN** the `base` gates run on that commit, and the design approval opens only once they passed

#### Scenario: Contract change is checked before the design reviewer
- **WHEN** a `medium` change's architect changes a contract file, and the `base` gates pass on the design's commit
- **THEN** the design reviewer runs after them, and no second architect attempt is opened

#### Scenario: Design without contract changes is not checked
- **WHEN** the architect changes only `design.md`
- **THEN** no build container runs, and the design goes on to its reviewer or approval

### Requirement: A failed design check goes back to the architect
When the design's check fails, the architect's next attempt SHALL have the failed checks in its prompt, as untrusted evidence, and the failure SHALL count as one of Design's 3 architect attempts. The third SHALL escalate with the failed checks. No reviewer SHALL run and no approval SHALL open for a design that failed.

#### Scenario: Architect gets the failed check
- **WHEN** a design makes a new contract field required, and typecheck fails on its commit
- **THEN** the architect's next attempt has the typecheck error in its prompt, and no approval was opened

#### Scenario: Third failed design check escalates
- **WHEN** the check fails on the third architect attempt's design
- **THEN** the work item is `escalated`, and the comment names the failed checks and quotes their output

### Requirement: A design check without an outcome runs once more
A design check that ended without an outcome SHALL run once more on the same commit, and SHALL NOT count as an architect attempt. The second in a row SHALL escalate the work item, naming the design check.

#### Scenario: Crashed design check runs again
- **WHEN** a design's check ends without writing its outcome
- **THEN** the check runs again on the same commit, and no architect attempt is opened

#### Scenario: Second crashed design check escalates
- **WHEN** the check of the same commit ends without an outcome twice
- **THEN** the work item is `escalated`, and the comment names the design check

### Requirement: The plan decides who may write a contract
The worker SHALL take the contract files an implementer may write from the accepted plan and design in the ledger, and SHALL refuse a patch that touches any other contract file, whatever the build's input or outcome says.

#### Scenario: Forged contract permission is refused
- **WHEN** a build's outcome reports a passed diff check, its patch changes `app/contracts/src/browse.ts`, and its task finishes no interim form
- **THEN** nothing is committed, and the attempt is recorded as failed with reason `diff-check`, naming that file

#### Scenario: Finished form is committed with its task
- **WHEN** the implementer of a task that finishes `I1` passes its green gates
- **THEN** one commit holds the contract's final form, the task's code and its tick

### Requirement: Test-author escalations quote its notes
When a task escalates because its test author failed its attempts, the comment SHALL quote the notes of its last session, fenced and named as the test author's, before the gate output, when it left any.

#### Scenario: Escalation quotes the test author's notes
- **WHEN** a task's test author fails its third red gate, and its notes say that the branch does not compile without its tests
- **THEN** the escalation comment holds those notes in a fence, named as the test author's, above the gate output

#### Scenario: Escalation without test author notes
- **WHEN** a task's test author fails its third attempt and leaves no result
- **THEN** the escalation comment holds the evidence and no notes section

### Requirement: Resume checks a design that never was
When a work item stopped in `build` is resumed with no task done, and its latest accepted design changed contract files and has no passed check, the execution SHALL enter Design and check that design first. The `/resume` text SHALL go to the next architect attempt. If the check passes, the work item SHALL go on without a new approval of that design.

#### Scenario: Resume sends an unchecked broken design to the architect
- **WHEN** a work item escalated in `build` with no task done is resumed, and its design's commit fails the `base` gates
- **THEN** the execution enters Design, no test author runs, and the architect's next attempt has the failed checks and the `/resume` text in its prompt

#### Scenario: Resume with a sound unchecked design goes on
- **WHEN** the same work item's design passes the `base` gates
- **THEN** no architect runs and no approval opens, and the work item goes on to Plan

#### Scenario: Revised design asks for approval again
- **WHEN** a resumed `large` change's architect revises a design that failed its check, and the revised one passes
- **THEN** a new design approval opens, and Plan runs only after it is approved

#### Scenario: Resume with a finished task keeps building
- **WHEN** a work item escalated in `build` with task 1.1 done is resumed
- **THEN** the execution enters BuildTasks, and no design check runs

## MODIFIED Requirements

### Requirement: Complexity decides the design route
After Proposal approval, the work item's route SHALL follow the change's `x-complexity`: `small` goes to Plan, `medium` to Design followed by the design reviewer, and `large` to Design followed by the owner's approval. A missing or unknown value SHALL escalate the work item.

#### Scenario: Small change skips Design
- **WHEN** a `small` change's proposal is approved
- **THEN** no architect or design reviewer runs, and the work item is in Plan

#### Scenario: Medium change gets the agent review
- **WHEN** a `medium` change's design passes strict validation, and its check if it changed contracts
- **THEN** the design reviewer runs in a fresh session, and the work item goes to Plan once it returns `approve`

#### Scenario: Large design waits for the owner
- **WHEN** a `large` change's design passes strict validation, and its check if it changed contracts
- **THEN** no design reviewer runs, the execution pauses with an open design approval, and the issue gets a comment with the design summary ending with the `/approve`, `/revise` and `/question` commands

### Requirement: A task an earlier task built is done with its tests
When the test author's gates find every test of the task passing and ran the green checks (see the gates' "A task built already passes on the green gates"), its passed attempt SHALL finish the task, and no implementer SHALL run for it, unless the task finishes an interim form of a contract. Then the tests SHALL be committed and the implementer SHALL run. Every build's input SHALL name the scenarios of the tasks done so far, the test author's included.

#### Scenario: Task built already is done with its tests
- **WHEN** a task's test author passes with gates that ran green, because an earlier task built its code
- **THEN** no implementer attempt is opened for it, one commit holds its tests and its tick, and the task is done

#### Scenario: Built task that finishes a contract still gets its implementer
- **WHEN** the test author of a task that finishes `I1` passes with gates that ran green
- **THEN** its tests are committed without the tick, and the next build is the implementer's

### Requirement: A resumed execution enters where the work item stopped
On resume, Intake SHALL adopt the work item, storing the new execution's ARN. The execution SHALL enter the state for the work item's state, or `stopped_in`. Up to the build, that is:

| State | Entry |
| --- | --- |
| `intake`, `proposal` | Proposal |
| `awaiting-proposal-approval` | AwaitApproval |
| `proposal-approved` | Approved |
| `design`, `design-review` | Design |
| `awaiting-design-approval` | AwaitDesignApproval |
| `plan` | Plan |
| `build` | BuildTasks, with the unfinished tasks; or Design, when the design was never checked (see "Resume checks a design that never was") |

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
