## ADDED Requirements

### Requirement: QA runs after a good deploy
Once the smoke check of a test deploy passes, the work item SHALL become `qa` and keep `test`, and a QA run SHALL start on the deployed commit in a QA task. The QA run SHALL get the issue, `proposal.md` and the delta specs at the reviewed head, the target's web URL, its allowed origins and its viewports. It SHALL get no diff and no code.

#### Scenario: Deployed change goes to QA
- **WHEN** the smoke check of issue #40's deploy passes
- **THEN** the work item is `qa` and holds `test`, a QA task starts for the deployed commit, and its input holds the change's scenarios and the web URL and no diff

### Requirement: QA runs in its own task with no factory credential
The QA task SHALL hold only the model credential of the deployment's auth mode and the target's QA login. It SHALL have no GitHub token, no ledger access and no deploy credentials, and SHALL refuse to start with any of them in its environment. Its AWS access SHALL be limited to reading its QA input and writing its QA output, and the ledger SHALL NOT admit its security group.

#### Scenario: QA task holds only the model credential and the QA login
- **WHEN** the factory stack is synthesised
- **THEN** the QA task definition's secrets are exactly the auth mode's model credential and the target's QA login, its role can only read QA inputs and write QA outputs in the artifact bucket and can assume no role, and the ledger does not admit its security group

#### Scenario: QA task refuses a factory credential
- **WHEN** the QA entry point starts with `FACTORY_GITHUB_APP_PRIVATE_KEY` or `FACTORY_DATABASE_URL` in its environment
- **THEN** it exits with invalid input before any browser or session starts, and its output names the variable and not its value

### Requirement: QA files cannot be forged by other tasks
A QA run's input and output SHALL live under a prefix of the artifact bucket that build, synth and deployer tasks cannot write. The QA task SHALL NOT be able to write build or deploy files.

#### Scenario: Build task cannot forge a QA report
- **WHEN** the factory stack is synthesised
- **THEN** no policy of the build, synth or deployer task allows writing under the QA prefix, and the QA task's policies allow writing only under it

### Requirement: QA reports are checked before they count
The worker SHALL accept a QA report only if it names every scenario of the change's delta specs on every viewport of the target exactly once, every screenshot it names was uploaded and is a PNG image, and its verdict matches its statuses and findings. Any other report SHALL be a failed attempt with the reason `invalid-result`.

#### Scenario: Report missing a viewport is refused
- **WHEN** a QA report lists every scenario on `desktop` and none on `mobile`
- **THEN** the QA attempt fails with `invalid-result`, and the evidence names the missing scenarios and viewport

#### Scenario: Screenshot that is not an image is refused
- **WHEN** a QA report names a screenshot whose uploaded file is not a PNG image
- **THEN** the QA attempt fails with `invalid-result`, and nothing of that run is published

### Requirement: QA attempts are retried with evidence
A QA attempt that fails, including one whose task left no output after the state machine's crash retries, SHALL be retried with its evidence, up to 3 attempts per QA run. A third failure, or an attempt stopped on its turn cap or budget, SHALL escalate the work item and free `test`.

#### Scenario: Third failed QA attempt escalates
- **WHEN** three QA attempts of one QA run end with an invalid report
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the escalation comment names the last failure

#### Scenario: QA stopped on its turn cap escalates at once
- **WHEN** the QA explorer stops on its turn cap
- **THEN** the work item escalates without another QA attempt, and the comment names the role `qa-explorer`, the limit `maxTurns`, its value and `factory/roles/qa-explorer.yaml`

### Requirement: A failed sign-in runs no session
When the QA task's scripted sign-in fails, no QA explorer session SHALL start. The outcome SHALL be `login-failed`, naming the step that failed, with a screenshot of the page kept in the artifact store and not published. It SHALL count toward no QA attempt. It SHALL be retried once, and a second failed sign-in in the same QA run SHALL escalate the work item, naming the step, and free `test`.

#### Scenario: Failed sign-in names its step
- **WHEN** the sign-in step that fills `{password}` finds no field labelled `Password`
- **THEN** no session starts and no model cost is recorded, and the QA outcome is `login-failed` naming that step

#### Scenario: Second failed sign-in escalates
- **WHEN** the retried sign-in fails at the same step
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the escalation comment names the step and says to check the QA login and the target's sign-in steps

### Requirement: QA issues are classified once per report
On a report with the verdict `issues`, the failure classifier SHALL run once, with the failed and blocked scenarios and the findings as untrusted data, and SHALL return one label for the report. `flaky` SHALL count as `infra`, and a classifier attempt that fails SHALL count as `bug`.

#### Scenario: QA report is classified with one label
- **WHEN** the classifier runs on a QA report with two failed scenarios
- **THEN** one classifier attempt is recorded in state `qa`, and the QA attempt carries its one label and evidence

### Requirement: A QA bug starts a fix round
On a report labelled `bug`, the tasks whose scenarios failed SHALL be reopened, and a failed scenario or finding no task names SHALL reopen the plan's last task. Their lines SHALL be unticked in `tasks.md` in one bot commit, and the tasks SHALL become pending, naming the QA attempt. The work item SHALL keep `test`, then rebuild them, and go through Review, the test deploy and QA again.

#### Scenario: Failed scenario reopens its task
- **WHEN** a plan's task 1.2 names the scenario "Upload button imports the file", QA fails that scenario on `mobile`, and the classifier labels the report `bug`
- **THEN** one commit unticks task 1.2, task 1.2 is pending in the ledger naming the QA attempt, no other task is reopened, and the issue gets one comment with the failed scenarios, the label and the reopened task

#### Scenario: QA fix round keeps test
- **WHEN** a QA fix round of issue #40 rebuilds task 1.2 while #41 waits for `test`
- **THEN** #40 holds `test` throughout the build and Review, its next deploy starts without waiting, and #41 still waits

#### Scenario: QA fix round is reviewed and deployed again
- **WHEN** the reopened task 1.2 is done again
- **THEN** Review runs on the new head, the open pull request is reused, the new head is deployed to `test`, and QA runs again

### Requirement: An infrastructure failure in QA deploys once more
On a report labelled `infra`, the change SHALL be deployed to `test` again from the start after a wait, and QA SHALL run again, once per QA round. A second `infra` label in the same round SHALL escalate. No task SHALL be reopened.

#### Scenario: QA infra failure deploys again
- **WHEN** QA reports every scenario `blocked` because the web URL did not answer, and the classifier labels it `infra`
- **THEN** the change is deployed again after a wait, QA runs again, the work item keeps `test`, and no task is reopened

#### Scenario: Second QA infra failure escalates
- **WHEN** the QA run after that redeploy is labelled `infra` again
- **THEN** the work item escalates, `test` is free, and no third deploy starts

### Requirement: A QA design flaw or spec ambiguity escalates
A report labelled `design-flaw` or `spec-ambiguity` SHALL escalate the work item with `stopped_in` `qa`, the failed scenarios, the findings and the classifier's evidence, and free `test`. No task SHALL be reopened.

#### Scenario: QA spec ambiguity escalates
- **WHEN** the classifier labels a QA report `spec-ambiguity`
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, no task is reopened, and the issue has one comment with the failed scenarios and the classifier's evidence

### Requirement: QA rounds are limited
A work item SHALL have at most 2 QA fix rounds, counted as QA reports labelled `bug` since its start or since the last `/resume` that met it escalated. The count SHALL be stored as `work_items.qa_rounds`. A third such report SHALL escalate the work item, free `test` and reopen no task.

#### Scenario: Third QA bug escalates
- **WHEN** QA reports issues labelled `bug` a third time in one work item
- **THEN** the work item is `escalated` with `stopped_in` `qa`, its `qa_rounds` is 3, `test` is free, no task is reopened, and the comment says the QA round limit was reached

### Requirement: Each QA report is posted on the pull request
Every accepted QA report SHALL be posted once on the pull request, as one comment with a table of scenarios by viewport and their statuses, the findings with their severity, and the report's screenshots as images. Findings and notes SHALL be fenced as untrusted data.

#### Scenario: QA report is posted on the pull request
- **WHEN** QA reports two scenarios that pass on both viewports and one that fails on `mobile`, with three screenshots
- **THEN** the pull request has one comment with a row per scenario, a column per viewport, the failed cell marked as failed, the findings, and three images

#### Scenario: Repeated QA check posts the report once
- **WHEN** the worker task that records a QA report runs twice for the same report
- **THEN** the pull request has one comment for that report

### Requirement: Screenshots are published only from the QA evidence prefix
The worker SHALL publish only the screenshots an accepted report names, as PNG files under the artifact bucket's QA evidence prefix, at a path holding at least 128 random bits. A CloudFront distribution SHALL serve that prefix and nothing else of the bucket, and the bucket SHALL keep blocking public access.

#### Scenario: Distribution serves only QA evidence
- **WHEN** the factory stack is synthesised
- **THEN** the distribution's origin is the artifact bucket through origin access control, it can read only objects under the QA evidence prefix, and the bucket blocks all public access

#### Scenario: Only the report's screenshots are published
- **WHEN** the QA task uploaded four PNG files and the accepted report names three of them
- **THEN** exactly those three are copied under the QA evidence prefix, at a path not derived from the change id, the issue or the commit

### Requirement: QA runs are recorded
Each QA attempt SHALL be recorded in state `qa`, role `qa-explorer`, with its report as its result, its messages with tokens and estimated cost, and its files in the artifact store. The execution's history SHALL hold no report, finding or screenshot.

#### Scenario: QA attempt is recorded with its cost
- **WHEN** a QA attempt ends with a clean report
- **THEN** the ledger has one `qa-explorer` attempt in state `qa` with the report as its result and the session's tokens and estimated cost, and the execution's history holds only the issue number, the change id, exit codes and task tokens

## MODIFIED Requirements

### Requirement: A deployed work item keeps test until its issue closes
After the smoke check passes, the work item SHALL keep `test` and go to QA. After a clean QA report, the work item SHALL become `pr-open` and keep `test`, and its execution SHALL end. The issue SHALL get one comment with the web URL, the deployed commit and the QA verdict, and the pull request SHALL get the QA report. The comment SHALL say that closing the issue, as a merge does, or `/abort` frees `test`.

#### Scenario: Clean QA run is announced
- **WHEN** QA of issue #40's deployed commit reports `clean`
- **THEN** the execution succeeds, the work item is `pr-open` and holds `test`, the issue has one comment with the web URL, the commit, the clean verdict and how `test` is freed, and the pull request has the QA report

### Requirement: Test is freed without a deploy
`test` SHALL be freed when its holder's issue closes, when its holder is aborted, and when its holder escalates, in any state, a QA fix round's Build and Review included. A work item that stops while it waits SHALL leave the queue. Freeing `test` SHALL push and deploy nothing: the environment keeps running the last deployed change until the next deploy.

#### Scenario: Merged pull request frees test
- **WHEN** the owner merges the pull request of issue #40, whose work item is `pr-open` and holds `test`, and the merge closes the issue
- **THEN** `test` is free, the work item stays `pr-open`, the issue gets one comment saying `test` is free, and nothing is pushed or deployed

#### Scenario: Escalation frees test
- **WHEN** the work item that holds `test` escalates after a failed deploy or a crashed task
- **THEN** `test` is free

#### Scenario: Escalation in a QA fix round frees test
- **WHEN** a task reopened by QA escalates after its third failed build while its work item holds `test`, and #41 waits
- **THEN** the work item is `escalated` with `stopped_in` `build`, and #41 holds `test`

#### Scenario: Aborted waiting work item leaves the queue
- **WHEN** the owner aborts #41 while it waits for `test`, and `test` is freed later
- **THEN** #41 does not get `test`, and the next work item in the queue does

### Requirement: Commands that arrive while a role runs are not kept
An `/approve`, `/revise` or `/question` that arrives while the work item is in `intake`, `proposal`, `proposal-approved`, `design`, `design-review`, `plan`, `reviewing`, `deploying-test` or `qa` SHALL get the busy reply: "`<state>` is running, so your `/<verb>` was not applied and is not kept. Send it again when the factory asks for your approval.", quoting the command's first line. It SHALL NOT be applied later.

#### Scenario: Command while a role runs gets the busy reply
- **WHEN** the owner comments `/approve` while the work item is in `proposal`, and the proposal later comes to await approval
- **THEN** the issue gets one comment saying `proposal` is running and the `/approve` was not applied and is not kept, quoting `/approve`, and the work item stays `awaiting-proposal-approval` with its approval open

#### Scenario: Command while reviewing gets the busy reply
- **WHEN** the owner comments `/revise use a cookie` while the work item is `reviewing`
- **THEN** the issue gets one comment saying `reviewing` is running and the `/revise` was not applied and is not kept, and the review goes on unchanged

#### Scenario: Command while deploying gets the busy reply
- **WHEN** the owner comments `/approve` while the work item is `deploying-test`
- **THEN** the issue gets one comment saying `deploying-test` is running and the `/approve` was not applied and is not kept, and the deploy goes on unchanged

#### Scenario: Command during QA gets the busy reply
- **WHEN** the owner comments `/question does it work on mobile?` while the work item is `qa`
- **THEN** the issue gets one comment saying `qa` is running and the `/question` was not applied and is not kept, and the QA run goes on unchanged

### Requirement: `/status` says where the work item stands
`/status` SHALL reply with:
- the work item's change id and state
- its current step (for `build`, the task being built)
- the tasks done out of the plan's
- the review rounds and the QA rounds so far, each out of its limit
- the verdict of the last QA report, if there is one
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

#### Scenario: Status during QA
- **WHEN** the owner comments `/status` while the second QA run of a work item runs, after one QA fix round
- **THEN** the reply names the state `qa`, 1 of 2 QA rounds, the last QA verdict `issues`, that the work item holds `test` with the web URL, and that nothing waits for the owner

### Requirement: `/abort` stops a running work item
An owner's `/abort` while the work item is between `intake` and `qa` SHALL stop its execution and the ECS task it runs, close its open attempts with the outcome `aborted` and its open approval with the outcome `aborted`, record the state it was in as `stopped_in`, and make it `aborted`. If the execution had already ended, the work item SHALL become `aborted` the same way, and so SHALL a work item in any state that holds `test`. Aborting SHALL free `test`, or take the work item out of its queue. The reply SHALL say how to resume.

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

#### Scenario: Abort during QA stops the QA task
- **WHEN** the owner comments `/abort` while the QA task of issue #40 runs and #41 waits for `test`
- **THEN** the execution and the QA task are stopped, the QA attempt is closed `aborted`, work item #40 is `aborted` with `stopped_in` = `qa`, and #41 holds `test`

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
| `awaiting-test`, `deploying-test`, `qa` | Review |
| `pr-open`, as `stopped_in` only | Review |

There are two exceptions. When the work item escalated after a `changes-requested` review, or on a QA report labelled `design-flaw` or `spec-ambiguity` or over the QA round limit, Adopt SHALL start a fix round on that review's or report's findings, reopening its tasks, and enter BuildTasks with them. The `/resume` text then goes to the first build role. Every entry state SHALL accept a work item in its own state. A work item that stopped at or after its test deploy SHALL go through Review, reuse its open pull request, and queue for `test` like any other.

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

#### Scenario: Resume after an abort in QA deploys again
- **WHEN** a work item aborted while `qa` is resumed, with its branch head unchanged and `test` free
- **THEN** the new execution enters Review, which reuses the approval of that head, the change is deployed to `test` again, and QA runs

#### Scenario: Resume after a QA escalation starts a fix round
- **WHEN** a work item escalated on its third QA report labelled `bug`, whose failed scenario belongs to task 1.2, is resumed with `/resume the button must also work by keyboard`
- **THEN** the new execution enters BuildTasks with task 1.2 reopened, the first build role for task 1.2 gets the guidance and the report's findings for it, and its `qa_rounds` starts again from 0

### Requirement: `/resume` continues a stopped work item
An owner's `/resume [guidance]` SHALL start a new execution named `issue-<n>-resume-<comment id>` with input `{ issueNumber, resume: true }`, when the work item's execution has ended, its issue is open and its pull request is not open. Otherwise it SHALL be answered and change nothing:
- "running" while the execution runs
- refused on a closed issue
- "the PR is open"
- "no work item; label the issue `factory`"
- for a work item escalated after a `changes-requested` review, or after a QA report that starts a fix round on resume, a `/resume` with no text SHALL be refused with a reply that asks what the builders should change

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

#### Scenario: Resume after a QA escalation needs guidance
- **WHEN** the owner comments `/resume` with no text on a work item escalated after its QA report was labelled `spec-ambiguity`
- **THEN** no execution starts, and the reply asks for the guidance the builders should get
