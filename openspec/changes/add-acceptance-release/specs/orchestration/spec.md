## RENAMED Requirements

- FROM: `### Requirement: A deployed work item keeps test until its issue closes`
- TO: `### Requirement: A deployed work item keeps test until it is released or stops`

- FROM: `### Requirement: Only the target's test stacks are deployed`
- TO: `### Requirement: Only the environment's listed stacks are deployed`

## ADDED Requirements

### Requirement: A clean QA run awaits the owner's acceptance
After a clean QA report, the execution SHALL pause in AwaitAcceptance with a task token, which the worker SHALL store in the ledger as an open approval of kind `acceptance` before it comments. The work item SHALL be `awaiting-acceptance` and keep `test`. The issue and the pull request SHALL each get one acceptance comment per acceptance round.

#### Scenario: Clean QA run asks for acceptance
- **WHEN** QA of issue #40's deployed commit reports `clean`
- **THEN** the execution is paused in AwaitAcceptance, the work item is `awaiting-acceptance` and holds `test`, the ledger holds an open `acceptance` approval stored before the comments, and the issue and the pull request each have one comment with the web URL, the commit, the review and QA rounds, the QA verdict, the cost and the commands

### Requirement: The acceptance comment says what to try and how to answer
The acceptance comment SHALL hold:
- the web URL and the deployed commit
- the review rounds and the last review's verdict
- the QA rounds, the last QA verdict and a link to the QA report
- the cost so far, with the auth mode
- "Try it on `<web URL>`. Reply `/approve` to release it, `/revise` with what to change, `/question` to ask about it, or close the pull request to reject it."

#### Scenario: Repeated acceptance comment is posted once
- **WHEN** the worker task that opens the acceptance runs twice for the same approval
- **THEN** the issue and the pull request each have one acceptance comment for it

### Requirement: `/approve` at acceptance releases the change
An owner's `/approve` while the work item is `awaiting-acceptance` SHALL close the acceptance approval with the outcome `approved` and resume the execution with the decision `approve`, which SHALL go on to Release. The work item SHALL be `releasing`, and the reply SHALL say the change is being released.

#### Scenario: Owner accepts the change
- **WHEN** the owner comments `/approve` on issue #40 while it awaits acceptance
- **THEN** the acceptance approval is closed `approved` by the owner's login, the execution enters Release, the work item is `releasing` and still holds `test`, and the issue gets one reply saying the change is being released

### Requirement: `/revise` at acceptance starts a fix round
An owner's `/revise <text>` while the work item is `awaiting-acceptance` SHALL close the acceptance approval `revise` and resume the execution with the decision `revise`. A reviewer session SHALL turn the comment into findings that name plan tasks, which SHALL be reopened as in a review fix round, with the findings and the comment's text as their build input. No classifier SHALL run. The work item SHALL keep `test`, go through Build, Review, the test deploy and QA, and await acceptance again.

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
An acceptance `/revise` SHALL set the work item's review and QA round counts to 0 before the reopened tasks are built. The refusals of `/revise` (no text, more than 5 revisions in a stage, over the budget) SHALL apply to the acceptance stage, with the reviewer's per-attempt budget.

#### Scenario: Owner revision resets the round counts
- **WHEN** a work item with 2 review rounds and 1 QA round is revised at acceptance
- **THEN** its `review_rounds` and `qa_rounds` are 0 before the reopened tasks are built

#### Scenario: Sixth acceptance revision is refused
- **WHEN** the owner comments `/revise …` at acceptance after 5 applied acceptance revisions
- **THEN** the issue gets a reply saying the limit of 5 revisions is reached and suggesting a new issue, and the acceptance approval stays open

### Requirement: An owner revision that maps to no task is retried, then escalated
The reviewer's answer to an acceptance `/revise` SHALL be `changes-requested`, with findings that name plan tasks or none. A finding with no task SHALL reopen the plan's last task. An `approve`, or a result that fails the review schema, SHALL be a failed attempt, retried with its evidence up to 3 attempts. A third failure SHALL escalate the work item and free `test`.

#### Scenario: Reviewer approving an owner revision is refused
- **WHEN** the reviewer answers an acceptance `/revise` three times with `approve`
- **THEN** three reviewer attempts are failed as invalid results, the work item is `escalated` with `stopped_in` `reviewing`, `test` is free, and no task is reopened

### Requirement: `/question` at acceptance is answered by the reviewer
An owner's `/question <text>` while the work item is `awaiting-acceptance` SHALL be answered by a read-only reviewer session in the `command` task. The session SHALL see the change branch's head, Review's input folder and the last QA report. The acceptance approval SHALL stay open, and the limits of `/question` SHALL apply to the acceptance stage.

#### Scenario: Reviewer answers a question at acceptance
- **WHEN** the owner comments `/question what happens to an empty file?` while the work item awaits acceptance
- **THEN** a question session of the reviewer runs with Read, Grep and Glob only, the issue gets its answer, and the acceptance approval stays open

### Requirement: Closing the pull request unmerged rejects the work item
When a factory pull request is closed without a merge, the factory SHALL stop the work item's execution and its running task if one runs, as `/abort` does. It SHALL close its open approval with the outcome `rejected`, free `test` or take the work item out of the queue, and make the work item `rejected`. The issue SHALL get one comment and stay open. Nothing SHALL be pushed, merged or deployed.

#### Scenario: Pull request closed at acceptance rejects
- **WHEN** the owner closes the pull request of issue #40 unmerged while it awaits acceptance, and #41 waits for `test`
- **THEN** the execution is stopped, the acceptance approval is closed `rejected`, work item #40 is `rejected`, #41 holds `test`, and issue #40 is open with one comment saying the change was rejected

#### Scenario: Pull request closed during QA rejects
- **WHEN** the owner closes the pull request unmerged while the QA task runs
- **THEN** the execution and the QA task are stopped, the QA attempt is closed `aborted`, the work item is `rejected`, and `test` is free

### Requirement: A merged pull request is released
When a factory pull request is merged by hand, the change SHALL be released, whatever state its work item is in, unless it is `released` or `rejected`. At acceptance, the approval SHALL be closed `merged-by-hand` and the execution SHALL go on to Release. Otherwise a running execution and its task SHALL be stopped as `/abort` stops them, and a new execution SHALL enter Release. A work item that does not hold `test` SHALL wait for it first, and deploy nothing to `test`.

#### Scenario: Hand merge at acceptance releases
- **WHEN** the owner merges the pull request of issue #40 while it awaits acceptance
- **THEN** the acceptance approval is closed `merged-by-hand`, the work item is `releasing`, and the execution enters Release

#### Scenario: Hand merge while a role runs releases
- **WHEN** the owner merges the pull request of issue #40 while its QA task runs
- **THEN** the execution and the QA task are stopped, the QA attempt is closed `aborted`, and a new execution enters Release for #40

#### Scenario: Hand merge without test waits for it
- **WHEN** the owner merges the pull request of escalated issue #42 while #40 holds `test`
- **THEN** a new execution starts for #42, #42 waits for `test` as `releasing`, and its release starts only once #40 frees `test`

### Requirement: Release archives the change on the branch
Release SHALL first check that the change branch's head is the commit QA tested, the one the approving review read, and escalate if it is not. It SHALL then run `openspec archive <change-id> --yes` on that head with the factory's pinned OpenSpec, commit `chore(<change-id>): archive the change` as the App's bot, and push it to the change branch. It SHALL refuse to archive when the target pins another OpenSpec version. A branch whose change is archived already SHALL not be archived again.

#### Scenario: Accepted change is archived on its branch
- **WHEN** Release starts for an accepted change whose branch head is the tested commit
- **THEN** the change branch has one new commit, `chore(<change-id>): archive the change`, on top of the tested commit, in which the change folder is under `openspec/changes/archive/` and its deltas are merged into `openspec/specs/`

#### Scenario: Branch moved after acceptance escalates
- **WHEN** the owner pushes a commit to the change branch after `/approve` and before the archive
- **THEN** nothing is archived or merged, the work item escalates with `stopped_in` `releasing`, `test` is free, and the comment says `/resume` reviews the new head

#### Scenario: Repeated archive adds no commit
- **WHEN** the archive step runs twice for the same change
- **THEN** the change branch has one archive commit

### Requirement: Release archives only a change OpenSpec accepts
Release SHALL refuse to archive a change whose `tasks.md` has an unticked task, since `openspec archive --yes` archives it anyway. When `openspec archive` exits non-zero, Release SHALL push nothing and escalate the work item, quoting the end of its error output, and free `test`. The archive folder's date SHALL be the UTC date.

#### Scenario: Unfinished tasks are not archived
- **WHEN** Release starts for a change whose `tasks.md` has an unticked task
- **THEN** nothing is archived or pushed, and the work item escalates naming the unticked tasks, with `test` free

#### Scenario: Archive refused by OpenSpec escalates
- **WHEN** `openspec archive` exits 1 because a delta does not apply
- **THEN** the change branch is unchanged, and the escalation comment quotes OpenSpec's message, with `test` free

### Requirement: The factory merges once the target's checks pass
Release SHALL merge the change's pull request with a merge commit, guarded by the archive commit's SHA, once every check the target names has succeeded on that commit. While a named check is pending or missing, it SHALL check again every 60 seconds, for up to 60 minutes from the archive commit. A failed check, the 60 minutes passing, a pull request head that is not the archive commit, or a merge the forge refuses SHALL escalate the work item, naming the cause, and free `test`.

#### Scenario: Merge waits for the target's checks
- **WHEN** the archive commit's `check` is pending, and succeeds two minutes later
- **THEN** the pull request is not merged while `check` is pending, and is merged with a merge commit once it succeeds

#### Scenario: Failed check after the archive escalates
- **WHEN** the archive commit's `check` fails
- **THEN** nothing is merged, the work item escalates with `stopped_in` `releasing`, `test` is free, and the comment names `check` and links its run

#### Scenario: Owner push after the archive escalates
- **WHEN** the pull request's head is a commit the owner pushed after the archive commit
- **THEN** nothing is merged, and the escalation says that a merge by hand releases the change

### Requirement: A hand-merged change is archived in a follow-up pull request
When the change's pull request was merged by hand, Release SHALL archive the change on a branch `archive-<change-id>` from the default branch's head and open a pull request for it, or reuse the open one. It SHALL merge that pull request as it merges a change's, and deploy production only after that merge. If the default branch holds no active folder for the change, nothing SHALL be archived.

#### Scenario: Hand merge gets an archive pull request
- **WHEN** Release runs for a change whose pull request was merged by hand and whose folder is active on the default branch
- **THEN** a pull request from `archive-<change-id>` holds one archive commit, it is merged once the target's checks pass, and the production deploy starts after that merge

#### Scenario: Change archived by hand needs no follow-up
- **WHEN** Release runs for a hand-merged change whose folder the default branch has already archived
- **THEN** no archive branch or pull request is created, and the production deploy starts

### Requirement: Release deploys production from the default branch
After the merge, Release SHALL deploy the default branch's head, which must contain the merge commit, to the target's `prod` environment: the synth task SHALL synthesise it with the `prod` synth command and no secret, and the deployer SHALL check the assembly against the `prod` stacks, wait for a stack still busy, and deploy it. The worker SHALL then poll the `prod` smoke URL until it answers 200 with that commit. Each production deploy SHALL be recorded as one attempt in state `releasing`.

#### Scenario: Merged change is deployed to production
- **WHEN** the factory merges the pull request of issue #40 and the default branch's head is the merge commit
- **THEN** the synth task synthesises that commit for `prod`, the deployer deploys `VocabApp-prod` only, the smoke check passes on `https://api.vocab.logtion.app/health` with that commit, and the ledger has one deploy attempt in state `releasing` with the commit as its result

#### Scenario: Production deploy carries a later merge
- **WHEN** another pull request was merged after the factory's merge, and before the production deploy started
- **THEN** the default branch's head, which contains both merges, is deployed, and the smoke check expects that head

### Requirement: A failed production deploy escalates at once
A production deploy whose synth, assembly check, deploy or smoke check fails, or whose task left no outcome after the state machine's crash retries, SHALL escalate the work item at once, with no classifier and no second deploy. The escalation comment SHALL name the step, the commit and the end of the log, and say that `/resume` deploys again. `test` SHALL be freed.

#### Scenario: Failed production deploy escalates
- **WHEN** the deployer's `cdk deploy` of `VocabApp-prod` fails
- **THEN** no classifier runs and no second deploy starts, the work item is `escalated` with `stopped_in` `releasing`, `test` is free, and the issue has one comment naming the deploy step, the commit and the end of the log

#### Scenario: Resume after a failed production deploy deploys again
- **WHEN** a work item escalated on a failed production deploy is resumed with `/resume`
- **THEN** the new execution waits for `test`, archives and merges nothing again, and deploys the default branch's head to production

### Requirement: A released work item reports its release
Once the production smoke check passes, the work item SHALL be `released`, `test` SHALL be freed, and the execution SHALL succeed. The issue SHALL get one comment with the production web URL, the deployed commit and the final cost per role, and the pull request's body SHALL show the release.

#### Scenario: Release is reported
- **WHEN** the production smoke check of issue #40's release passes, while #41 waits for `test`
- **THEN** the work item is `released`, #41 holds `test`, the execution succeeds, and issue #40 has one comment with `https://vocab.logtion.app`, the commit and the cost per role

### Requirement: Releases are one at a time
A work item SHALL hold `test` from the time it gets it until it is `released`, `rejected`, aborted or escalated, Release included. So no two releases of one target SHALL run at once.

#### Scenario: Second release waits for the first
- **WHEN** #42's pull request is merged by hand while #40's production deploy runs
- **THEN** #42 waits for `test`, and its production deploy starts only after #40 is `released` or stops

### Requirement: Pull request closes reach the command task
The webhook SHALL route `pull_request.closed` on the target's repository to one `command --pull-request <number>` worker task, whoever closed it, and SHALL start nothing for any other `pull_request` action.

#### Scenario: Closed pull request starts one command task
- **WHEN** the webhook receives a signed `pull_request.closed` for pull request #47 of `miklospocsaji/vocab`
- **THEN** one worker task `command --pull-request 47` starts, and no execution starts

### Requirement: Pull request closes act only on factory branches
The `command` task SHALL read a closed pull request from the forge, not from the delivery. It SHALL act only when the head branch is a work item's change branch or its `archive-` branch, and the work item is neither `released` nor `rejected`. Otherwise it SHALL change nothing and post nothing.

#### Scenario: Pull request of no work item is ignored
- **WHEN** a pull request whose branch is not a work item's is closed
- **THEN** the `command` task changes nothing and posts nothing

### Requirement: Commands on a released or rejected work item are answered
For a work item that is `released` or `rejected`, `/approve` and `/question` SHALL be answered that the work item is done, naming its state. `/revise` and `/resume` SHALL be answered that it is done and that a new issue starts new work. `/abort` SHALL be answered that nothing runs. None of them SHALL change anything.

#### Scenario: Revise after release is answered
- **WHEN** the owner comments `/revise make it blue` on an issue whose work item is `released`
- **THEN** nothing changes, and the issue gets one reply saying the work item is released and a new issue starts new work

### Requirement: The pull request's body follows the work item
The pull request's body SHALL be written from the ledger each time OpenPullRequest runs, when acceptance is asked, and when the work item is released. It SHALL list the tasks, the review rounds, the QA rounds, the acceptance revisions, each role's tokens and estimated cost, and, once released, the production commit.

#### Scenario: Pull request body shows the latest cost
- **WHEN** a QA fix round rebuilds a task, and OpenPullRequest runs again for the open pull request
- **THEN** the pull request's body lists the new commit's task as done, 1 QA round, and the cost including the fix round

## MODIFIED Requirements

### Requirement: A deployed work item keeps test until it is released or stops
After the smoke check passes, the work item SHALL keep `test` and go to QA. After a clean QA report, the work item SHALL await the owner's acceptance and keep `test`. It SHALL keep `test` through Release until it is `released`, and SHALL free it earlier only when it is rejected, aborted or escalated. A work item that is `pr-open` and holds `test`, as one finished before acceptance existed, SHALL keep it until its issue closes or it is aborted.

#### Scenario: Clean QA run keeps test for acceptance
- **WHEN** QA of issue #40's deployed commit reports `clean`
- **THEN** the work item is `awaiting-acceptance` and holds `test`, and the issue has the acceptance comment, with the web URL, the commit and the clean verdict

#### Scenario: Factory merge keeps test until released
- **WHEN** the factory merges the pull request of issue #40, and the merge closes the issue
- **THEN** #40 still holds `test` while its production deploy runs

### Requirement: Test is freed without a deploy
`test` SHALL be freed when its holder is released or rejected, when its holder is aborted, and when its holder escalates, in any state, a QA fix round's Build and Review and Release included. A holder whose issue closes SHALL free it only if its pull request is not merged; a merged one is released. A work item that stops while it waits SHALL leave the queue. Freeing `test` SHALL push and deploy nothing: the environment keeps running the last deployed change until the next deploy.

#### Scenario: Merged pull request frees test
- **WHEN** the owner merges the pull request of issue #40, whose work item is `pr-open` and holds `test`, and the merge closes the issue
- **THEN** the change is released, and `test` is free once the work item is `released`, with nothing pushed to `test` or deployed to it

#### Scenario: Escalation frees test
- **WHEN** the work item that holds `test` escalates after a failed deploy or a crashed task
- **THEN** `test` is free

#### Scenario: Escalation in a QA fix round frees test
- **WHEN** a task reopened by QA escalates after its third failed build while its work item holds `test`, and #41 waits
- **THEN** the work item is `escalated` with `stopped_in` `build`, and #41 holds `test`

#### Scenario: Aborted waiting work item leaves the queue
- **WHEN** the owner aborts #41 while it waits for `test`, and `test` is freed later
- **THEN** #41 does not get `test`, and the next work item in the queue does

### Requirement: Only the environment's listed stacks are deployed
The assembly's stacks SHALL be exactly those the target lists for the environment the deploy's input names, `test` or `prod`, all in the target's account and region. The deployer SHALL refuse any other assembly. Only the worker SHALL write the deploy's input, so no other task can choose the environment.

#### Scenario: Extra stack is refused
- **WHEN** vocab's assembly holds `VocabApp-test` and a stack named `VocabApp-prod`
- **THEN** nothing is deployed, and the deploy fails naming `VocabApp-prod`

#### Scenario: Stack for another region is refused
- **WHEN** vocab's assembly holds `VocabApp-test` in `us-east-1`
- **THEN** nothing is deployed, and the deploy fails naming the region

#### Scenario: Test stack in a production deploy is refused
- **WHEN** a production deploy's assembly holds `VocabApp-test`
- **THEN** nothing is deployed, and the deploy fails naming `VocabApp-test`

### Requirement: A pull request opens when Review approves
When Review has approved the change as it stands, the worker SHALL open one pull request from the change branch to the target's default branch, or reuse the open one, and SHALL write its body as the work item now stands. A work item whose latest review did not approve SHALL be refused. The pull request's body SHALL list the tasks, the review rounds, each role's tokens and estimated cost, and the issue. The issue SHALL get a comment linking it only when the pull request is created, and the work item SHALL become `pr-open`.

#### Scenario: Pull request is opened once
- **WHEN** the open-PR state runs twice for a work item whose review approved
- **THEN** exactly one pull request exists for the branch, its body lists the tasks, the review rounds and the cost, and the issue has one comment linking it

#### Scenario: Reused pull request is not announced again
- **WHEN** a resumed work item, or one after a fix round, passes the open-PR state with its pull request open
- **THEN** no new comment links the pull request on the issue, and the pull request's body is rewritten

#### Scenario: Pull request targets the default branch
- **WHEN** the open-PR state runs for a target whose default branch is `main`
- **THEN** the pull request's base is `main`

#### Scenario: No pull request before Review approves
- **WHEN** the open-PR state runs for a work item whose tasks are all done but whose latest review requested changes
- **THEN** it is refused, and no pull request is opened

### Requirement: Approval waits route on the owner's decision
AwaitApproval, AwaitDesignApproval and AwaitAcceptance SHALL be followed by a Choice on the decision the task token was resumed with. For AwaitApproval (AwaitDesignApproval), `revise` SHALL go back to Proposal (Design), and `approve` SHALL go on to Approved (Plan). For AwaitAcceptance, `revise` SHALL go to the reviewer's mapping of the revision, and `approve`, also sent for a merge by hand, SHALL go on to Release. The execution history SHALL carry only the decision, never the comment's text.

#### Scenario: Approval decision routes the execution
- **WHEN** AwaitApproval is resumed with `{ "decision": "revise" }`, and later with `{ "decision": "approve" }`
- **THEN** the execution enters Proposal the first time and Approved the second, and no event in its history holds the `/revise` comment's text

#### Scenario: Acceptance decision routes the execution
- **WHEN** AwaitAcceptance is resumed with `{ "decision": "revise" }`, and in the next acceptance round with `{ "decision": "approve" }`
- **THEN** the execution enters the reviewer's mapping of the revision the first time and Release the second, and no event in its history holds the `/revise` comment's text

### Requirement: Approvals record how they were closed
A closed approval SHALL record its outcome: `approved` for `/approve`, `revise` for `/revise`, `aborted` for `/abort` or a closed issue, and, for an acceptance, `rejected` for a pull request closed unmerged and `merged-by-hand` for a merge by hand. Approvals closed before outcomes were recorded SHALL read as `approved`.

#### Scenario: Closed approval records its outcome
- **WHEN** a proposal is revised once and then approved
- **THEN** the work item's first approval is closed with the outcome `revise` and the second with `approved`, both by the owner's login

#### Scenario: Acceptance closed by a merge records it
- **WHEN** the owner merges the pull request while its work item awaits acceptance
- **THEN** the acceptance approval is closed with the outcome `merged-by-hand`

### Requirement: Commands that arrive while a role runs are not kept
An `/approve`, `/revise` or `/question` that arrives while the work item is in `intake`, `proposal`, `proposal-approved`, `design`, `design-review`, `plan`, `reviewing`, `deploying-test`, `qa` or `releasing` SHALL get the busy reply: "`<state>` is running, so your `/<verb>` was not applied and is not kept. Send it again when the factory asks for your approval.", quoting the command's first line. It SHALL NOT be applied later.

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

#### Scenario: Command while releasing gets the busy reply
- **WHEN** the owner comments `/revise rename the button` while the work item is `releasing`
- **THEN** the issue gets one comment saying `releasing` is running and the `/revise` was not applied and is not kept, and the release goes on unchanged

### Requirement: `/status` says where the work item stands
`/status` SHALL reply with:
- the work item's change id and state
- its current step (for `build`, the task being built; for `releasing`, the release step)
- the tasks done out of the plan's
- the review rounds and the QA rounds so far, each out of its limit, and the acceptance revisions out of 5
- the verdict of the last QA report, if there is one
- whether it holds `test`, with the web URL, or waits for it, with the issue that holds it
- once released, the production web URL and commit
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

#### Scenario: Status at acceptance
- **WHEN** the owner comments `/status` while the work item awaits acceptance after one acceptance revision
- **THEN** the reply names the state `awaiting-acceptance`, 1 of 5 revisions, the last QA verdict `clean`, the web URL, and that the factory waits for the owner's acceptance

#### Scenario: Status while releasing
- **WHEN** the owner comments `/status` while the release waits for the archive commit's checks
- **THEN** the reply names the state `releasing`, the step waiting for `check`, and that nothing waits for the owner

### Requirement: `/abort` stops a running work item
An owner's `/abort` while the work item is between `intake` and `releasing`, `awaiting-acceptance` included, SHALL stop its execution and the ECS task it runs, close its open attempts with the outcome `aborted` and its open approval with the outcome `aborted`, record the state it was in as `stopped_in`, and make it `aborted`. If the execution had already ended, the work item SHALL become `aborted` the same way, and so SHALL a work item in any state that holds `test`. Aborting SHALL free `test`, or take the work item out of its queue. The reply SHALL say how to resume.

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
- **WHEN** the owner comments `/abort` on an issue whose work item is `aborted`, `escalated`, `released`, `rejected` or `pr-open` and does not hold `test`, or that has no work item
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

#### Scenario: Abort at acceptance frees test
- **WHEN** the owner comments `/abort` while issue #40 awaits acceptance and #41 waits for `test`
- **THEN** the execution is stopped, the acceptance approval is closed `aborted`, work item #40 is `aborted` with `stopped_in` = `awaiting-acceptance`, and #41 holds `test`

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
| `awaiting-acceptance` | Review |
| `releasing` | Release, after waiting for `test` |

There are three exceptions. When the work item escalated after a `changes-requested` review, or on a QA report labelled `design-flaw` or `spec-ambiguity` or over the QA round limit, Adopt SHALL start a fix round on that review's or report's findings, reopening its tasks, and enter BuildTasks with them. The `/resume` text then goes to the first build role. When the work item's pull request is merged, Adopt SHALL enter Release, after waiting for `test`, whatever its state. When a work item stopped in `releasing` has an unmerged pull request whose head is neither the accepted commit nor its archive commit, Adopt SHALL enter Review. Every entry state SHALL accept a work item in its own state. A work item that stopped at or after its test deploy and before Release SHALL go through Review, reuse its open pull request, and queue for `test` like any other. Each Release step SHALL skip what is done already. A `released` or `rejected` work item SHALL have no entry.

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

#### Scenario: Resume after an abort at acceptance deploys and asks again
- **WHEN** a work item aborted while awaiting acceptance is resumed, with its branch head unchanged and `test` free
- **THEN** the new execution enters Review, which reuses the approval of that head, the change is deployed to `test`, QA runs, and a new acceptance approval is open after a clean QA run

#### Scenario: Resume in release skips what is done
- **WHEN** a work item escalated after its merge, at the production smoke check, is resumed
- **THEN** the new execution waits for `test`, adds no archive commit and merges nothing, and deploys production again

### Requirement: `/resume` continues a stopped work item
An owner's `/resume [guidance]` SHALL start a new execution named `issue-<n>-resume-<comment id>` with input `{ issueNumber, resume: true }`, when the work item's execution has ended, its issue is open or its pull request is merged, and its pull request is not open with the work item `pr-open`. Otherwise it SHALL be answered and change nothing:
- "running" while the execution runs
- refused on a closed issue whose pull request is not merged
- "the PR is open"
- "no work item; label the issue `factory`"
- "done; open a new issue" for a `released` or `rejected` work item
- for a work item escalated after a `changes-requested` review, or after a QA report that starts a fix round on resume, a `/resume` with no text SHALL be refused with a reply that asks what the builders should change

#### Scenario: Resume starts a new execution
- **WHEN** the owner comments `/resume` on an open issue whose work item is `aborted`
- **THEN** one execution named `issue-<n>-resume-<comment id>` starts with input `{ issueNumber, resume: true }`, and the issue gets one reply saying the work item resumes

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

#### Scenario: Resume after a review escalation needs guidance
- **WHEN** the owner comments `/resume` with no text on a work item escalated after its review was labelled `spec-ambiguity`
- **THEN** no execution starts, and the reply asks for the guidance the builders should get, after `/resume` on the same comment

#### Scenario: Resume after a QA escalation needs guidance
- **WHEN** the owner comments `/resume` with no text on a work item escalated after its QA report was labelled `spec-ambiguity`
- **THEN** no execution starts, and the reply asks for the guidance the builders should get

#### Scenario: Resume of a merged escalated release starts it
- **WHEN** the owner comments `/resume` on the closed issue of a work item escalated in `releasing` after its merge
- **THEN** one execution starts and enters Release

#### Scenario: Resume after release is answered
- **WHEN** the owner comments `/resume` on an issue whose work item is `released`
- **THEN** no execution starts, and the reply says the work item is released and a new issue starts new work

### Requirement: Closing the issue is the final stop
When a work item's issue is closed, the factory SHALL first read the work item's pull request. If it is merged, closing the issue SHALL do nothing and post nothing, since the merge releases the change. Otherwise the factory SHALL stop a running execution as `/abort` does and comment once that the work item stopped. If the work item is `pr-open` and holds `test`, closing the issue SHALL only free `test`, with one comment. `/resume` SHALL be refused while the issue is closed and its pull request is not merged, and SHALL work again once the issue is reopened.

#### Scenario: Closing the issue stops the work item
- **WHEN** the owner closes an issue whose work item's execution is in Design
- **THEN** the webhook starts one `command --issue <n> --closed` task, the execution is stopped, the work item is `aborted` with `stopped_in` = `design`, and the issue gets one comment saying so

#### Scenario: Reopened issue can be resumed
- **WHEN** the owner reopens that issue and comments `/resume`
- **THEN** a new execution starts and enters Design

#### Scenario: Closing the issue while waiting for test leaves the queue
- **WHEN** the owner closes issue #41 while its work item waits for `test`
- **THEN** its execution is stopped, the work item is `aborted` with `stopped_in` = `awaiting-test`, and it is no longer in the queue

#### Scenario: Issue closed by the factory's merge changes nothing
- **WHEN** the factory's merge of #40's pull request closes issue #40 while the work item is `releasing`
- **THEN** the `command --closed` task stops nothing, frees nothing and posts nothing, and the release goes on
