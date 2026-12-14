## ADDED Requirements

### Requirement: One work item holds the test environment at a time
Once its pull request is open, a cloud work item SHALL become `awaiting-test` and take the target's `test` environment if it is free. Otherwise it SHALL wait in a queue, in the order work items arrived, with its execution paused and no task running. At most one work item SHALL hold `test`. Work items in every earlier state SHALL go on in parallel.

#### Scenario: Free test environment is taken at once
- **WHEN** the pull request of issue #40 opens while no work item holds `test`
- **THEN** work item #40 holds `test`, and its test deploy starts

#### Scenario: Second work item waits for test
- **WHEN** the pull request of issue #41 opens while work item #40 holds `test`
- **THEN** work item #41 is `awaiting-test`, its execution is paused with no task running, and nothing is pushed or deployed for it

#### Scenario: Two work items that arrive together do not both get test
- **WHEN** two work items ask for the free `test` environment at the same time
- **THEN** exactly one of them holds it, and the other is in the queue

### Requirement: Waiting for test is announced
A work item that has to wait for `test` SHALL get one comment on its issue, naming the issue that holds `test` and how it is freed.

#### Scenario: Waiting work item names the holder
- **WHEN** work item #41 starts to wait while #40 holds `test`
- **THEN** issue #41 gets one comment that names #40 and says `test` is freed when issue #40 closes or is aborted

### Requirement: The test branch is the default branch plus the change
Before each test deploy, the worker SHALL set the target's `test` branch to the head of the default branch, merge the change branch's reviewed head into it with a merge commit by the App's bot, and force-push it. Only a work item that holds `test` SHALL push it.

#### Scenario: Test branch holds only the change
- **WHEN** work item #41 is deployed after `test` held #40's change, which was never merged
- **THEN** the head of `test` is a merge commit whose parents are the default branch's head and #41's reviewed head, and it contains no commit of #40's change

#### Scenario: Work item without test pushes nothing
- **WHEN** the deploy preparation runs for a work item that does not hold `test`
- **THEN** it is refused, and the `test` branch is unchanged

### Requirement: Only a reviewed head is deployed
A test deploy SHALL use the commit that the work item's approving review read. If the change branch has another head, the work item SHALL escalate, and nothing SHALL be pushed or deployed. The comment SHALL say that `/resume` has the new head reviewed.

#### Scenario: Head pushed while waiting is not deployed
- **WHEN** the owner pushes a commit to #41's change branch while #41 waits for `test`, and #41 then gets `test`
- **THEN** the work item escalates with a comment saying the head is not reviewed, the `test` branch is unchanged, and `test` is free

### Requirement: A merge conflict escalates
When the change does not merge into the default branch, the work item SHALL escalate with the conflicting paths, and `test` SHALL stay as it was. The comment SHALL ask the owner to resolve the conflict on the change branch and reply `/resume`.

#### Scenario: Conflicting paths are named
- **WHEN** the change and the default branch both changed the same lines of `infra/src/app-stack.ts`
- **THEN** the work item escalates with a comment that names `infra/src/app-stack.ts`, and the `test` branch is unchanged

### Requirement: Synth runs with no secrets
The target's synth command SHALL run in the target's build image, on the exact commit pushed to `test`, in a task with no model key, no GitHub token, no ledger access and no deploy credentials. The task SHALL refuse to start if its environment holds any of these. Its AWS access SHALL be limited to the files of test deploys.

#### Scenario: Synth task holds no secrets
- **WHEN** the factory stack is synthesised
- **THEN** the synth task definition has no secret, its role can only read deploy inputs and write synth outputs in the artifact bucket and can assume no role, and the ledger does not admit its security group

#### Scenario: Synth refuses a credential in its environment
- **WHEN** the synth task starts with `ANTHROPIC_API_KEY` in its environment
- **THEN** it exits with invalid input before it clones anything, and its error names the variable and not its value

#### Scenario: Assembly comes from the pushed commit
- **WHEN** the `test` branch moves on after a deploy was prepared for commit A
- **THEN** the synth task synthesises commit A

### Requirement: The deployer runs no repository code
A separate task SHALL deploy the assembly with ceh's pinned CDK CLI. It SHALL have no clone, no GitHub token, no ledger access and no model key. Besides the files of test deploys, its role SHALL only be able to assume the CDK deploy role and the CDK file-publishing role of the target's account and region.

#### Scenario: Deployer holds only the deploy roles
- **WHEN** the factory stack is synthesised
- **THEN** the deployer task definition has no secret, its role can assume exactly the two CDK roles of the target's account and region, and the ledger does not admit its security group

#### Scenario: Deployer image has the pinned CDK CLI
- **WHEN** the deployer image is built
- **THEN** its `cdk` is the version that `infra` pins, and it holds no secret

### Requirement: The deployer checks the assembly first
Before it runs the CDK CLI, the deployer SHALL refuse an assembly with an asset made by a command, a Docker image asset, a path that leaves the assembly, a link, missing context, a nested assembly or an artifact of an unknown type. A refused assembly SHALL deploy nothing, and the deploy fails with the rule it broke.

#### Scenario: Asset command is refused
- **WHEN** an assembly's asset manifest has a file asset whose source is an `executable` command
- **THEN** the command is not run, the CDK CLI is not started, and the deploy fails naming the asset

#### Scenario: Asset outside the assembly is refused
- **WHEN** an asset's path is `../../proc/self/environ`, or is a symbolic link to a file outside the assembly
- **THEN** the CDK CLI is not started, and the deploy fails naming the path

#### Scenario: Docker image asset is refused
- **WHEN** an assembly's asset manifest lists a Docker image
- **THEN** the CDK CLI is not started, and the deploy fails naming the asset

#### Scenario: Assembly with missing context is refused
- **WHEN** an assembly reports missing context
- **THEN** the CDK CLI is not started, and the deploy fails naming the missing key

### Requirement: Only the target's test stacks are deployed
The assembly's stacks SHALL be exactly those the target lists for its `test` environment, all in the target's account and region. The deployer SHALL refuse any other assembly.

#### Scenario: Extra stack is refused
- **WHEN** vocab's assembly holds `VocabApp-test` and a stack named `VocabApp-prod`
- **THEN** nothing is deployed, and the deploy fails naming `VocabApp-prod`

#### Scenario: Stack for another region is refused
- **WHEN** vocab's assembly holds `VocabApp-test` in `us-east-1`
- **THEN** nothing is deployed, and the deploy fails naming the region

### Requirement: A deploy waits for one still running
Before it deploys, the deployer SHALL wait until none of the target's test stacks has an operation in progress, since an aborted deploy goes on in CloudFormation. If one is still in progress after 30 minutes, the deploy SHALL fail naming the stack.

#### Scenario: Deploy after an abort waits for the stack
- **WHEN** a deploy starts while `VocabApp-test` is `UPDATE_IN_PROGRESS` from an aborted one, and the stack then settles
- **THEN** the CDK CLI starts only after the stack has settled

### Requirement: The smoke check proves the deployed commit
After a deploy, the target's smoke URL SHALL answer 200 with a JSON body whose `commit` is the commit pushed to `test`, within 2 minutes. Until then the worker SHALL keep asking. It SHALL follow no redirect, and the answer's body SHALL NOT reach a comment.

#### Scenario: Smoke check passes once the new commit answers
- **WHEN** the smoke URL answers 500 while the database wakes, then 200 with the deployed commit
- **THEN** the smoke check passes

#### Scenario: Old commit fails the smoke check
- **WHEN** the smoke URL answers 200 with an older commit for 2 minutes
- **THEN** the deploy fails at the smoke check, naming the expected commit

### Requirement: A deployed work item keeps test until its issue closes
After the smoke check passes, the work item SHALL become `pr-open` and keep `test`, and its execution SHALL end. The issue and the pull request SHALL each get one comment with the web URL and the deployed commit. It SHALL say that closing the issue, as a merge does, or `/abort` frees `test`.

#### Scenario: Successful deploy is announced
- **WHEN** the smoke check of issue #40's deploy passes
- **THEN** the execution succeeds, the work item is `pr-open` and holds `test`, and the issue and the pull request each have one comment with the web URL, the commit and how `test` is freed

### Requirement: An infrastructure failure is deployed once more
When the synth, the deploy or the smoke check fails, the failure classifier SHALL label the failure. On `infra`, or when a task left no outcome after its crash retries, the deploy SHALL run once more from the start after a wait, and the work item keeps `test`. A second such failure SHALL escalate.

#### Scenario: Infra failure deploys again after a wait
- **WHEN** a deploy fails, the classifier labels it `infra`, and the second deploy passes
- **THEN** the work item kept `test` throughout, it is `pr-open`, and nothing was escalated

#### Scenario: Second infra failure escalates
- **WHEN** the deploy after the wait fails again, labelled `infra`
- **THEN** the work item escalates, and no third deploy starts

### Requirement: Any other failed deploy escalates
A failed test deploy with any other label, and a refused assembly, which is not classified, SHALL escalate the work item and reopen no task. The comment SHALL name the step that failed, the commit, the label if there is one and the end of the log, fenced. It SHALL say to push a fix to the change branch and reply `/resume`.

#### Scenario: Failed deploy goes to the owner
- **WHEN** CloudFormation refuses a change of issue #40 and the classifier labels the failure `bug`
- **THEN** the work item is `escalated` with `stopped_in` `deploying-test`, no task is reopened, and the issue has one comment with the failed step `deploy`, the commit and the end of the log

#### Scenario: Refused assembly is not deployed again
- **WHEN** the deployer refuses an assembly
- **THEN** the classifier does not run, the work item escalates, and the comment names the rule the assembly broke

### Requirement: Test is freed without a deploy
`test` SHALL be freed when its holder's issue closes, when its holder is aborted, and when its holder escalates. A work item that stops while it waits SHALL leave the queue. Freeing `test` SHALL push and deploy nothing: the environment keeps running the last deployed change until the next deploy.

#### Scenario: Merged pull request frees test
- **WHEN** the owner merges the pull request of issue #40, whose work item is `pr-open` and holds `test`, and the merge closes the issue
- **THEN** `test` is free, the work item stays `pr-open`, the issue gets one comment saying `test` is free, and nothing is pushed or deployed

#### Scenario: Escalation frees test
- **WHEN** the work item that holds `test` escalates after a failed deploy or a crashed task
- **THEN** `test` is free

#### Scenario: Aborted waiting work item leaves the queue
- **WHEN** the owner aborts #41 while it waits for `test`, and `test` is freed later
- **THEN** #41 does not get `test`, and the next work item in the queue does

### Requirement: Freed test goes to the next in the queue
When `test` is freed, the first waiting work item SHALL get it and its execution SHALL go on. A waiting work item whose execution has ended SHALL be dropped from the queue, and the next one SHALL get `test`.

#### Scenario: Next work item deploys
- **WHEN** #41 and then #42 wait for `test`, and #40 frees it
- **THEN** #41 holds `test` and its deploy starts, and #42 still waits

#### Scenario: Dead waiting execution is skipped
- **WHEN** #41 and then #42 wait for `test`, #41's execution was stopped in the AWS console, and #40 frees `test`
- **THEN** #42 holds `test`, and #41 is no longer in the queue

### Requirement: Test deploys are recorded
Each test deploy SHALL be recorded as one attempt in state `deploying-test`, with its files in the artifact store, the commit it deployed if it succeeded, and the step that failed if it did not. The execution's history SHALL hold no log and no assembly.

#### Scenario: Failed and retried deploys are both recorded
- **WHEN** a work item's first deploy fails at the smoke check and its second passes
- **THEN** the ledger has two attempts in state `deploying-test`, one failed at the smoke check and one succeeded with its commit, each with its own files in the artifact store

### Requirement: Commands while waiting for test are answered
While a work item is `awaiting-test`, `/approve`, `/revise` and `/question` SHALL be answered that nothing awaits the owner and that the work item waits for `test`, naming the issue that holds it. They SHALL change nothing.

#### Scenario: Approve while waiting for test is answered
- **WHEN** the owner comments `/approve` on issue #41 while it waits for `test`, which #40 holds
- **THEN** nothing changes, and the issue gets one reply saying nothing awaits approval and that the work item waits for `test`, held by #40

## MODIFIED Requirements

### Requirement: Commands that arrive while a role runs are not kept
An `/approve`, `/revise` or `/question` that arrives while the work item is in `intake`, `proposal`, `proposal-approved`, `design`, `design-review`, `plan`, `reviewing` or `deploying-test` SHALL get the busy reply: "`<state>` is running, so your `/<verb>` was not applied and is not kept. Send it again when the factory asks for your approval.", quoting the command's first line. It SHALL NOT be applied later.

#### Scenario: Command while a role runs gets the busy reply
- **WHEN** the owner comments `/approve` while the work item is in `proposal`, and the proposal later comes to await approval
- **THEN** the issue gets one comment saying `proposal` is running and the `/approve` was not applied and is not kept, quoting `/approve`, and the work item stays `awaiting-proposal-approval` with its approval open

#### Scenario: Command while reviewing gets the busy reply
- **WHEN** the owner comments `/revise use a cookie` while the work item is `reviewing`
- **THEN** the issue gets one comment saying `reviewing` is running and the `/revise` was not applied and is not kept, and the review goes on unchanged

#### Scenario: Command while deploying gets the busy reply
- **WHEN** the owner comments `/approve` while the work item is `deploying-test`
- **THEN** the issue gets one comment saying `deploying-test` is running and the `/approve` was not applied and is not kept, and the deploy goes on unchanged

### Requirement: `/status` says where the work item stands
`/status` SHALL reply with:
- the work item's change id and state
- its current step (for `build`, the task being built)
- the tasks done out of the plan's
- the review rounds so far, out of the limit
- whether it holds `test`, with the web URL, or waits for it, with the issue that holds it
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

#### Scenario: Status while waiting for test
- **WHEN** the owner comments `/status` on issue #41 while it waits for `test`, which #40 holds
- **THEN** the reply names the state `awaiting-test` and that #40 holds `test`

#### Scenario: Status while holding test
- **WHEN** the owner comments `/status` on an issue whose work item is `pr-open` and holds `test`
- **THEN** the reply names the state `pr-open`, that the work item holds `test`, the web URL, and how `test` is freed

### Requirement: `/abort` stops a running work item
An owner's `/abort` while the work item is between `intake` and `deploying-test` SHALL stop its execution and the ECS task it runs, close its open attempts with the outcome `aborted` and its open approval with the outcome `aborted`, record the state it was in as `stopped_in`, and make it `aborted`. If the execution had already ended, the work item SHALL become `aborted` the same way, and so SHALL a work item in any state that holds `test`. Aborting SHALL free `test`, or take the work item out of its queue. The reply SHALL say how to resume.

#### Scenario: Abort during the build stops the execution
- **WHEN** the owner comments `/abort` while task 1.2 is being built
- **THEN** the execution is stopped, the open implementer attempt is closed `aborted`, the work item is `aborted` with `stopped_in` = `build`, and the issue gets one reply saying the work item is aborted and `/resume` continues it

#### Scenario: Abort while awaiting approval closes the approval
- **WHEN** the owner comments `/abort` while the proposal awaits approval
- **THEN** the execution is stopped, the approval is closed with the outcome `aborted`, and the work item is `aborted` with `stopped_in` = `awaiting-proposal-approval`

#### Scenario: Abort during Plan stops its task
- **WHEN** the owner comments `/abort` while Plan's planner session runs
- **THEN** the execution is stopped, Plan's ECS task is stopped, the planner attempt is closed `aborted`, and the work item is `aborted` with `stopped_in` = `plan`

#### Scenario: Abort with nothing running is answered
- **WHEN** the owner comments `/abort` on an issue whose work item is `aborted`, `escalated` or `pr-open` and does not hold `test`, or that has no work item
- **THEN** nothing changes, and the issue gets one reply saying nothing runs

#### Scenario: Abort during a deploy frees test
- **WHEN** the owner comments `/abort` while the deployer task of issue #40 runs and #41 waits for `test`
- **THEN** the execution and the deployer task are stopped, the deploy attempt is closed `aborted`, work item #40 is `aborted` with `stopped_in` = `deploying-test`, and #41 holds `test`

#### Scenario: Abort with the pull request open frees test
- **WHEN** the owner comments `/abort` on an issue whose work item is `pr-open` and holds `test`
- **THEN** `test` is free, the work item is `aborted` with `stopped_in` = `pr-open`, the pull request stays as it is, and the reply says `test` is free and `/resume` deploys the change again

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
| `awaiting-test`, `deploying-test` | Review |
| `pr-open`, as `stopped_in` only | Review |

There is one exception for `reviewing`: when the work item escalated after a `changes-requested` review, Adopt SHALL start a fix round on that review's findings, reopening its tasks, and enter BuildTasks with them. The `/resume` text then goes to the first build role. Every entry state SHALL accept a work item in its own state. A work item that stopped at or after its test deploy SHALL go through Review, reuse its open pull request, and queue for `test` like any other.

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

#### Scenario: Resume after a failed deploy reviews the fix
- **WHEN** a work item escalated in `deploying-test`, the owner pushes a fix to the change branch and comments `/resume`, and #42 holds `test` by then
- **THEN** the new execution enters Review, the reviewer reads the new head, the open pull request is reused, and the work item waits for `test`

### Requirement: Closing the issue is the final stop
When a work item's issue is closed, the factory SHALL stop a running execution as `/abort` does and comment once that the work item stopped. If the work item is `pr-open` and holds `test`, closing the issue SHALL only free `test`, with one comment. `/resume` SHALL be refused while the issue is closed, and SHALL work again once the issue is reopened.

#### Scenario: Closing the issue stops the work item
- **WHEN** the owner closes an issue whose work item's execution is in Design
- **THEN** the webhook starts one `command --issue <n> --closed` task, the execution is stopped, the work item is `aborted` with `stopped_in` = `design`, and the issue gets one comment saying so

#### Scenario: Reopened issue can be resumed
- **WHEN** the owner reopens that issue and comments `/resume`
- **THEN** a new execution starts and enters Design

#### Scenario: Closing the issue while waiting for test leaves the queue
- **WHEN** the owner closes issue #41 while its work item waits for `test`
- **THEN** its execution is stopped, the work item is `aborted` with `stopped_in` = `awaiting-test`, and it is no longer in the queue
