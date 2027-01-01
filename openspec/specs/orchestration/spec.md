# orchestration Specification

## Purpose
The work-item lifecycle: the states a work item moves through from issue to release, their transitions, retries and stopping points, and what the ledger records for each.

## Requirements

### Requirement: Intake creates a work item
Running the factory for an issue SHALL create one work item in the ledger, linked to the issue, and a branch named after the work item's change id. An issue with an empty body SHALL be rejected.

#### Scenario: Work item and branch are created
- **WHEN** the owner runs `pnpm factory run --issue 12 --until proposal` for an open issue titled "Import Kindle vocab.db"
- **THEN** the ledger holds one work item for issue 12 with change id `add-import-kindle-vocab-db`, and a branch of that name exists on the remote

#### Scenario: Issue without a requirement is rejected
- **WHEN** the issue body is empty
- **THEN** no work item and no branch are created, the issue gets a comment asking for a stated requirement, and the CLI exits non-zero

### Requirement: Change ids are derived deterministically
Intake SHALL derive the change id from the issue title as `<verb>-<slug>`. If the first word of the title is one of `add`, `fix`, `change`, `remove`, `improve`, `refactor`, that word is the verb and the slug is the rest of the title. Otherwise the verb is `add` and the slug is the whole title. The slug SHALL be lower-case kebab-case, and the id at most 40 characters, cut at a word boundary. A taken id SHALL get a numeric suffix.

#### Scenario: Leading verb is kept
- **WHEN** the issue title is "Fix duplicate lookups on re-import"
- **THEN** the change id is `fix-duplicate-lookups-on-re-import`

#### Scenario: Colliding id gets a suffix
- **WHEN** another work item already uses the change id `add-import-kindle-vocab-db`
- **THEN** the new work item uses `add-import-kindle-vocab-db-2`

### Requirement: Proposal produces a valid change
The Proposal state SHALL run the proposal-author role on the work item's branch, and SHALL accept its output only if `openspec validate <id> --strict` passes and the role's result passes its schema. An attempt that fails either check SHALL be retried with the failure evidence in the prompt, up to 3 attempts per run, where an owner's revision starts a new run. After that, the work item SHALL be marked `escalated` and the issue SHALL get a comment with the last failure.

#### Scenario: Valid proposal is committed and pushed
- **WHEN** the proposal-author role produces a change that passes strict validation
- **THEN** the runner commits the change folder on the work item's branch and pushes it

#### Scenario: Invalid proposal is retried with evidence
- **WHEN** an attempt produces a change that fails strict validation
- **THEN** the next attempt's prompt contains the validation errors, and the ledger records the failed attempt with its reason

#### Scenario: Three failed attempts escalate
- **WHEN** three attempts in a row fail validation
- **THEN** the work item is `escalated`, the issue gets a comment with the last validation errors, and the CLI exits non-zero

#### Scenario: Revision gets its own attempts
- **WHEN** a proposal that succeeded at attempt 3 is revised, and the revision's first attempt fails validation
- **THEN** the work item is not escalated, and attempt 5 runs with the validation errors

### Requirement: Run stops at the requested state
A local run SHALL stop at the requested point:
- `--until proposal` after a valid proposal is pushed
- `--until design` after the design is accepted
- `--until plan` after the plan is stored
- `--until pr` after the build loop, Review and its fix rounds, once Review approved and the pull request opened

A local run SHALL never go past that point. It SHALL stop at any open approval, which `pnpm factory approve --issue <n>` closes.

#### Scenario: Local run reaches the pull request
- **WHEN** the owner runs `pnpm factory approve --issue 12` for a `small` work item awaiting proposal approval, then `pnpm factory run --issue 12 --until pr`
- **THEN** the plan's tasks are built in order, each is ticked in `tasks.md`, the reviewer runs, a pull request is open from the change branch with the review posted on it, and the work item is `pr-open`

#### Scenario: Local run fixes what the review sends back
- **WHEN** a local run with `--until pr` gets a first review that requests changes for task 1.1, labelled `bug`, and a second that approves
- **THEN** task 1.1 is rebuilt once, the reviewer runs twice, and the run ends with the pull request open

### Requirement: Proposal posts a summary and awaits approval
After Proposal, a local run SHALL post a summary comment (why, what changes, affected capabilities, complexity, open questions) and leave the work item `awaiting-proposal-approval`.

#### Scenario: Summary comment is posted
- **WHEN** a run with `--until proposal` completes
- **THEN** the issue has a comment listing the change id, affected capabilities, complexity and open questions, and the work item state is `awaiting-proposal-approval`

### Requirement: Runs are resumable
Running the factory again for an issue that already has a work item SHALL continue that work item and SHALL NOT create a second one. If the work item is already at or past the requested state, no agent SHALL run.

#### Scenario: Re-run after completion does nothing
- **WHEN** the owner runs the same command again for an issue whose work item is `awaiting-proposal-approval`
- **THEN** no agent runs, no new attempt is recorded, and the CLI reports the current state

### Requirement: Every run is recorded with its cost
The ledger SHALL record, for every work item:
- each attempt: state, role, start and end time, outcome and failure reason
- each SDK message: token usage
- each attempt's estimated cost in USD and the auth mode used (`api-key` or `subscription`)

The total estimated cost of a work item SHALL be queryable.

#### Scenario: Cost is visible after a run
- **WHEN** a run with `--until proposal` completes
- **THEN** the ledger reports a non-zero token count and an estimated cost for the work item, and the auth mode of each attempt

### Requirement: The factory acts as its GitHub App
Outside local runs, the Forge SHALL authenticate with the factory's GitHub App installation tokens, requested for the target's repository only with `contents: write`, `issues: write`, `pull_requests: write` and `metadata: read`, and refreshed before any call within five minutes of expiry. Tokens SHALL never appear in error messages, logs, command lines, remote URLs or git config. Commits the factory pushes SHALL be authored and committed by the App's bot user.

#### Scenario: Installation token is scoped to the repository
- **WHEN** the token provider requests an installation token
- **THEN** the request is signed with a JWT for the App, names only the target's repository, and asks only for `contents: write`, `issues: write`, `pull_requests: write` and `metadata: read`

#### Scenario: Expiring token is refreshed
- **WHEN** the Forge makes a call less than five minutes before its current token expires
- **THEN** a new installation token is requested first, and the call uses the new token

#### Scenario: Token failures do not leak the token
- **WHEN** a GitHub call or a push fails with an authentication error
- **THEN** the error message and every log line name the failure without containing the token or the App's private key

#### Scenario: Commits are authored by the factory's bot
- **WHEN** the worker commits and pushes a proposal or a task
- **THEN** the pushed commit's author and committer are the App's bot user, not the owner

### Requirement: GitHub App requests are retried after network errors
The installation token request and the bot user's lookup SHALL each be tried up to 3 times, with a backoff, when the request fails with a network error or GitHub answers with a 5xx status, and SHALL not be tried again after any other answer. A network error SHALL be reported with its error code, such as `UND_ERR_CONNECT_TIMEOUT`, when it has one, and with nothing else from the underlying error.

#### Scenario: Token request is retried after a network error
- **WHEN** the first installation token request fails with a network error and the second gets a token
- **THEN** the provider returns that token, after two requests and one backoff wait

#### Scenario: Token request is not retried after a refusal
- **WHEN** GitHub answers the installation token request with 401
- **THEN** the provider rejects with `unauthorized` after one request

#### Scenario: Network failure names its code
- **WHEN** all 3 installation token requests fail with a connect timeout
- **THEN** the error message says the request failed 3 times and names `UND_ERR_CONNECT_TIMEOUT`, and contains neither the JWT nor the App's private key

### Requirement: The worker runs one state per task
The worker SHALL take a state and an issue number (`factory-worker <state> --issue <n>`, plus `--task <id>` for `step`) and SHALL run that state's handler for the issue's work item. It SHALL apply pending ledger migrations before the handler runs. A work item already past the state SHALL be left unchanged, and no role SHALL run.

#### Scenario: Worker runs Intake for an issue
- **WHEN** the worker runs `intake` for an open issue with a stated requirement
- **THEN** the ledger holds the work item in state `proposal`, its branch exists on the remote, and the worker exits 0

#### Scenario: Worker advances a proposal
- **WHEN** the worker runs `proposal` for a work item in state `proposal`, and the role produces a valid change
- **THEN** the change is pushed to the work item's branch from a fresh clone, the work item is `awaiting-proposal-approval`, and the worker exits 0

#### Scenario: Repeated worker task does nothing
- **WHEN** the worker runs `proposal` for a work item that is already `awaiting-proposal-approval`
- **THEN** no role runs, no attempt is recorded, the branch is unchanged, and the worker exits 0

### Requirement: The worker reports by exit code
The worker SHALL exit with 0 when the state advanced or had nothing to do, 3 when the work item escalated, 4 when the run should end without a work item to continue, 2 without running a role for invalid input, and 1 on any other error. It SHALL use these codes for the routes after Proposal: 10 when `Approved` skips Design, 11 when Design waits for the owner, 20 when `step` has prepared a build, 21 when `step` asks for a build after a wait, and 13 when `step` found a design flaw.

#### Scenario: Worker reports an escalation
- **WHEN** the worker runs `proposal` and all three attempts fail validation
- **THEN** the work item is `escalated`, the issue has the escalation comment, and the worker exits 3

#### Scenario: Worker reports a rejected issue
- **WHEN** the worker runs `intake` for an issue with an empty body
- **THEN** no work item or branch is created, the issue has the comment asking for a requirement, and the worker exits 4

#### Scenario: Unknown state is refused
- **WHEN** the worker is started with the state `deploy`, with `proposal` for an issue that has no work item, or with `step` and no `--task`
- **THEN** no role runs, nothing is cloned or recorded, and the worker exits 2 with a message naming the problem

### Requirement: Labelling an issue starts a work item
When the label `factory` is added to an open issue, the factory SHALL start a Step Functions execution for it, whose states run in the factory worker. An issue SHALL never have more than one work item, and a later execution for the same issue SHALL end without changing it, with a comment that `/resume` continues the work item. Other labels SHALL be ignored.

#### Scenario: Labelling an issue starts an execution
- **WHEN** the owner adds the label `factory` to an open issue with a stated requirement
- **THEN** one execution starts for the issue, the ledger holds one work item for it with the execution's ARN, and the work item's branch exists on the remote

#### Scenario: Relabelling does not create a second work item
- **WHEN** the label `factory` is removed from an issue that has a work item and added again, or the same delivery is redelivered
- **THEN** the new execution, if one starts, ends successfully at Intake, no role runs, the ledger still holds one work item with the original execution's ARN, and the issue gets one comment saying `/resume` continues the work item

#### Scenario: Other labels are ignored
- **WHEN** a label other than `factory` is added to an issue
- **THEN** no execution starts and no work item is created

### Requirement: Webhooks are verified
The webhook endpoint SHALL act only on deliveries whose `X-Hub-Signature-256` matches the App's webhook secret. It SHALL NOT read or write the ledger.

#### Scenario: Unsigned webhook is rejected
- **WHEN** a request without a valid signature reaches the webhook endpoint
- **THEN** the endpoint answers 401, and no execution or worker task starts

### Requirement: Proposal approval waits for the owner
After a valid proposal is pushed, the execution SHALL pause in Proposal approval. The worker SHALL store the approval's task token in the ledger before it posts the summary comment. The summary SHALL list what M1's summary lists, plus the attempt's tokens, estimated cost and auth mode, and after a revision what changed, and SHALL end with the commands that apply: `/approve`, `/revise` and `/question`.

#### Scenario: Execution waits for approval
- **WHEN** the Proposal state of an execution succeeds
- **THEN** the execution is paused in Proposal approval, the work item is `awaiting-proposal-approval`, the ledger holds an open approval stored before the summary comment was posted, and no worker task is running

#### Scenario: Summary shows the cost
- **WHEN** the summary comment is posted for a cloud run
- **THEN** it shows the proposal's token count, estimated cost in USD and the auth mode its attempts ran in, and ends with "Reply `/approve`, `/revise` with your answers or the changes you want, or `/question` to ask about it."

### Requirement: `/approve` resumes the execution
An owner's `/approve` command SHALL be applied by the `command` worker task, which resumes the execution with the open approval's token, for a proposal or a design approval; the confirming comment SHALL name the approval it closed. `/approve` from anyone else, or on a pull request, SHALL start nothing. With no open approval, it SHALL be answered with a comment and change nothing. If resuming fails, the approval SHALL be reopened and the issue SHALL get a comment saying so.

#### Scenario: Owner's approval resumes the execution
- **WHEN** the owner comments `/approve` on an issue whose work item is `awaiting-proposal-approval`
- **THEN** the execution resumes, the work item is `proposal-approved`, the approval is closed with the owner's login, and the issue gets a comment confirming the proposal approval

#### Scenario: Approval from another user is ignored
- **WHEN** a user other than the owner comments `/approve` on an issue awaiting approval
- **THEN** no worker task starts, the execution stays paused and the approval stays open

#### Scenario: Approval with nothing awaiting is answered
- **WHEN** the owner comments `/approve` on an issue whose work item has no open approval
- **THEN** no execution changes, and the issue gets a comment saying that nothing awaits approval and naming the work item's state

#### Scenario: Failed resume is reported on the issue
- **WHEN** the `command` task cannot resume the execution for an owner's `/approve`
- **THEN** the approval is open again, and the issue has a comment saying the approval did not go through and can be repeated

### Requirement: Infrastructure failures escalate
A worker task that fails to start or exits with an error SHALL be retried with backoff, up to 2 retries. After that, a worker task SHALL mark the work item `escalated` and comment on the issue naming the failure, and the execution SHALL fail.

#### Scenario: Worker crash escalates the work item
- **WHEN** the Proposal worker task exits with code 1 on its first run and on both retries
- **THEN** the work item is `escalated`, the issue has a comment naming the infrastructure failure, and the execution ends failed

#### Scenario: Escalated proposal ends the execution
- **WHEN** the Proposal worker task exits with code 3
- **THEN** no retry runs, and the execution ends failed with the work item `escalated`

### Requirement: Executions carry only pointers
A role's validated result SHALL be stored in the ledger on its attempt, and a build's outputs SHALL be stored in the artifact store with their keys on the attempt. State inputs and outputs SHALL carry only pointers: the issue number, the change id, task ids, exit codes and task tokens.

#### Scenario: Proposal result is stored in the ledger
- **WHEN** a proposal attempt succeeds in the worker
- **THEN** the attempt in the ledger holds the result, and it passes the proposal result schema

#### Scenario: Execution history holds no artifacts or secrets
- **WHEN** an execution has opened its pull request
- **THEN** no event in its history contains the proposal, design or task text, the issue body, a patch, gate output, the Anthropic API key, the Claude subscription token, a GitHub token, the App's private key, the webhook secret or the ledger password

### Requirement: The ledger accepts connections only from the worker
The ledger SHALL have no public address and SHALL accept connections only from the worker's security group, over TLS.

#### Scenario: Ledger is closed to everything but the worker
- **WHEN** the factory stack is synthesised
- **THEN** the cluster's instances are not publicly accessible, and the only ingress rule on the ledger's security group is port 5432 from the worker's security group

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

### Requirement: Design is produced and reviewed
The Design state SHALL run the architect and accept its output only if the change passes `openspec validate <id> --strict` and the result passes its schema. A design reviewer's `changes-requested` SHALL send its findings to the architect's next attempt. Design SHALL escalate after 3 architect attempts in a run; a design flaw and an owner's revision each start a new run. An accepted design SHALL be committed and pushed.

#### Scenario: Requested changes reach the architect
- **WHEN** the design reviewer returns `changes-requested` with a blocker finding
- **THEN** the architect's next attempt has the finding in its prompt, and the reviewer runs again on the new design

#### Scenario: Three rejected designs escalate
- **WHEN** the architect's third attempt is also answered with `changes-requested`
- **THEN** the work item is `escalated`, and the issue gets a comment with the last findings

### Requirement: Plan produces checked tasks
The Plan state SHALL run the planner, accept its output only if `validatePlan` passes and the change passes strict validation, retry with the evidence up to 3 attempts, and then escalate. An accepted plan's tasks SHALL be stored in the ledger, and `tasks.md` committed and pushed. Plan SHALL return the ids of the unfinished tasks, in order, to the execution.

#### Scenario: Plan stores its tasks
- **WHEN** the planner's output passes `validatePlan`
- **THEN** the ledger holds one task per entry in `tasks.json`, with its scenarios and files, `tasks.md` is on the branch, and the execution's next state receives the task ids in order

### Requirement: Each task is built tests-first
For each task, in order, the build loop SHALL run the test author in the build container until the red gate passes, then the implementer until the green gate passes. The test author's patch SHALL be committed before the implementer starts, and the implementer SHALL start from that commit. A failed red gate SHALL retry the test author with the gate's result, up to 3 attempts, and then escalate.

#### Scenario: Tests are committed before code
- **WHEN** a task's test author passes the red gate
- **THEN** its tests are committed and pushed, and the implementer's input names that commit as its base

#### Scenario: Red gate failure retries the test author
- **WHEN** the test author's tests fail to load
- **THEN** the next test author attempt has the red gate's result in its prompt

### Requirement: A contract task is built by its test author alone
A task with no source files is a contract task: the architect's contracts already satisfy its scenarios. The build loop SHALL run only its test author, whose gates SHALL be green, covering the scenarios of the tasks done so far and its own. A failed attempt SHALL retry the test author with the gates' result, up to 3 attempts, and then escalate. No implementer SHALL run for a contract task, including when a review or a QA report reopens it.

#### Scenario: Contract task is built by the test author alone
- **WHEN** a task with no source files is built and its test author's tests pass
- **THEN** its gates ran in green mode, no implementer attempt is opened for it, and the task is done

#### Scenario: Failed contract task retries the test author
- **WHEN** a contract task's test author fails its green gates
- **THEN** the next attempt is the test author's, with the gates' result in its input, and the third failed attempt escalates the work item

#### Scenario: Reopened contract task is rebuilt by the test author
- **WHEN** a review reopens a contract task
- **THEN** its next build is the test author's, with the review's findings, and no implementer runs for it

### Requirement: A task an earlier task built is done with its tests
When the test author's gates find every test of the task passing and ran the green checks (see the gates' "A task built already passes on the green gates"), its passed attempt SHALL finish the task, and no implementer SHALL run for it, unless the task finishes an interim form of a contract. Then the tests SHALL be committed and the implementer SHALL run. Every build's input SHALL name the scenarios of the tasks done so far, the test author's included.

#### Scenario: Task built already is done with its tests
- **WHEN** a task's test author passes with gates that ran green, because an earlier task built its code
- **THEN** no implementer attempt is opened for it, one commit holds its tests and its tick, and the task is done

#### Scenario: Built task that finishes a contract still gets its implementer
- **WHEN** the test author of a task that finishes `I1` passes with gates that ran green
- **THEN** its tests are committed without the tick, and the next build is the implementer's

### Requirement: Build outputs are re-checked before commit
The worker SHALL apply a build's patch only if every path in it is inside the role's writable globs. A patch that fails this check SHALL fail the attempt with reason `diff-check`, and nothing from it SHALL be committed.

#### Scenario: Forged patch is refused
- **WHEN** a build outcome reports a passed diff check but its patch changes `package.json`
- **THEN** the worker commits nothing, and the attempt is recorded as failed with reason `diff-check`, naming `package.json`

### Requirement: Failed tasks are classified and routed
After a failed green gate, the worker SHALL run the failure classifier and route the task on its label: `bug` and `flaky` retry the task, `test-defect` sends it back to its test author, `design-flaw` returns the change to Design, and `spec-ambiguity` and `infra` escalate as below. An implementer attempt that fails before the gates (turn cap, budget, diff check) SHALL count as `bug` without a classifier call.

#### Scenario: Spec ambiguity goes to the owner
- **WHEN** the classifier returns `spec-ambiguity`
- **THEN** the work item is `escalated`, and the issue gets a comment with the classifier's evidence as a question

#### Scenario: Infrastructure failure waits and retries
- **WHEN** the classifier returns `infra` for the third time in a task
- **THEN** the build ran again after a wait twice before, and now the work item is `escalated` with a comment naming the infrastructure failure

### Requirement: Bugs are retried with evidence
On `bug`, the worker SHALL retry the implementer with the gates' result and the classifier's evidence, up to 3 implementer attempts per task, counted again each time the task goes back to its test author, and then escalate. On the first `flaky` in a task, it SHALL re-run only the gates on the same patch; a later `flaky` SHALL count as `bug`.

#### Scenario: Bug is retried with evidence
- **WHEN** a task's green gate fails and the classifier returns `bug`
- **THEN** the implementer's next attempt has the failing checks' output and the classifier's evidence in its prompt, and the ledger records the failed attempt with its classification

#### Scenario: Three failed implementer attempts escalate
- **WHEN** a task's third implementer attempt fails its green gate with `bug`
- **THEN** the work item is `escalated`, the issue gets a comment with the task and the last gate output, and the execution ends failed

#### Scenario: Flaky failure re-runs the gates only
- **WHEN** the classifier returns `flaky` for the first time in a task
- **THEN** the build container re-runs the green gate on the same patch, and no implementer session runs

### Requirement: Design flaws send the change back to Design
On `design-flaw`, the work item SHALL return to Design with the classifier's evidence in the architect's prompt, go through its design route again, and then re-plan. The re-plan SHALL keep the ticked tasks, and the build loop SHALL continue with the unfinished ones. A third design flaw in one work item SHALL escalate it.

#### Scenario: Design flaw re-plans the unfinished tasks
- **WHEN** task 1.3 of a `medium` change fails with `design-flaw` after tasks 1.1 and 1.2 are ticked
- **THEN** the architect runs with the evidence, the reviewer runs, the planner re-plans, tasks 1.1 and 1.2 stay ticked and are not rebuilt, and the build loop continues with the new plan's unfinished tasks

### Requirement: Passed tasks are ticked and committed
When a task's green gate passes, the worker SHALL tick that task's line in `tasks.md` and commit it with the implementer's patch, as the App's bot, and push. For a contract task, or a task an earlier task built, the worker SHALL commit the tick with the test author's patch. A task that is already ticked SHALL be skipped by the build loop.

#### Scenario: Task is ticked with its code
- **WHEN** task 1.2's green gate passes
- **THEN** one new commit on the branch holds the implementer's changes and `- [x] 1.2`, and the ledger marks task 1.2 done with that commit

#### Scenario: Contract task is ticked with its tests
- **WHEN** a contract task 1.1's test author passes its green gates
- **THEN** one new commit on the branch holds its tests and `- [x] 1.1`, and the ledger marks task 1.1 done with that commit

#### Scenario: Ticked task is not rebuilt
- **WHEN** the build loop reaches a task that is already ticked
- **THEN** no role runs for it, and the loop moves on

### Requirement: A pull request opens when Review approves
When Review has approved the change as it stands, the worker SHALL open one pull request from the change branch to the target's default branch, or reuse the open one, and the work item SHALL become `pr-open`. A work item whose latest review did not approve SHALL be refused.

#### Scenario: Pull request targets the default branch
- **WHEN** the open-PR state runs for a target whose default branch is `main`
- **THEN** the pull request's base is `main`

#### Scenario: No pull request before Review approves
- **WHEN** the open-PR state runs for a work item whose tasks are all done but whose latest review requested changes
- **THEN** it is refused, and no pull request is opened

### Requirement: The pull request's body is kept current
Whenever the worker opens or reuses the pull request, it SHALL write its body as the work item now stands. The body SHALL list the tasks, the review rounds, each role's tokens and estimated cost, and the issue. The issue SHALL get a comment linking the pull request only when it is created.

#### Scenario: Pull request is opened once
- **WHEN** the open-PR state runs twice for a work item whose review approved
- **THEN** exactly one pull request exists for the branch, its body lists the tasks, the review rounds and the cost, and the issue has one comment linking it

#### Scenario: Reused pull request is not announced again
- **WHEN** a resumed work item, or one after a fix round, passes the open-PR state with its pull request open
- **THEN** no new comment links the pull request on the issue, and the pull request's body is rewritten

### Requirement: Build sessions are recorded in the ledger
The worker SHALL record each build attempt's SDK messages, tokens, estimated cost and auth mode from its `messages.jsonl`, exactly as a session in the worker is recorded. An attempt whose build task produced no outcome SHALL be recorded as failed with reason `no-outcome`.

#### Scenario: Build cost reaches the ledger
- **WHEN** an implementer attempt has run in the build container and been recorded
- **THEN** the ledger holds its messages with token counts, its estimated cost and its auth mode, and the work item's total cost includes it

### Requirement: Build tasks hold only the model credential
The build task SHALL receive only the model credential of the deployment's auth mode as a secret, SHALL have a task role that can only read and write `work-items/*` in the artifact bucket, and SHALL have a security group with no ingress that the ledger does not admit. The artifact bucket SHALL block public access and refuse requests without TLS.

#### Scenario: Build task cannot reach the factory's secrets
- **WHEN** the factory stack is synthesised
- **THEN** the build task definition's only secret is the model credential of the deployment's auth mode, its task role allows only `s3:GetObject` and `s3:PutObject` on `work-items/*` in the artifact bucket, and the ledger's security group has no rule for the build task's security group

### Requirement: Build tasks have room for their checks
The build task SHALL have 8 GB of memory, SHALL run Node with a 4 GB heap (`NODE_OPTIONS=--max-old-space-size=4096`) so the heap does not depend on Node's estimate, and SHALL write no core dumps (a core ulimit of 0), so an aborted process cannot leave gigabytes in the clone.

#### Scenario: Build task has room for its checks and writes no core dumps
- **WHEN** the factory stack is synthesised
- **THEN** the build task definition has 8 GB of memory, its container sets `NODE_OPTIONS` to `--max-old-space-size=4096`, and its core ulimit is 0, soft and hard

### Requirement: Commits and pull requests say what they hold
A design commit that adds or changes files under the target's contracts path SHALL be a `feat` commit, `feat(<change id>): design the change and its contracts`; one that changes only `design.md` stays `docs(<change id>): design the change`. The pull request's cost note SHALL follow the auth modes its attempts ran in: in `api-key` mode the cost was charged to the factory's API key, in `subscription` mode no money was charged per token.

#### Scenario: Design that adds contracts is committed as a feature
- **WHEN** the architect writes `design.md` and a file under the target's contracts path, and the design is accepted
- **THEN** the design commit holds both files, and its subject is `feat(<change id>): design the change and its contracts`

#### Scenario: Pull request says what its cost means
- **WHEN** a pull request opens for a work item whose attempts all ran in `api-key` mode
- **THEN** its cost note says the cost was charged to the factory's API key, and does not say that no money was charged

### Requirement: Work items are keyed by repository
The ledger SHALL record each work item's repository, and SHALL hold at most one work item per repository and issue number, and at most one per repository and change id. Work items that existed before the repository was recorded SHALL belong to `miklospocsaji/vocab`. Every handler SHALL find a work item by its target's repository and the issue number, never by the issue number alone.

#### Scenario: Existing work items are backfilled
- **WHEN** the migration runs on a ledger that holds work items without a repository
- **THEN** each of them has the repository `miklospocsaji/vocab`, and its id, issue number, change id and state are unchanged

#### Scenario: Two repositories can hold the same issue number
- **WHEN** a work item exists for issue 12 of one repository, and Intake runs for issue 12 of another whose title gives the same change id
- **THEN** the ledger holds two work items, one per repository, with the same issue number and the same change id

#### Scenario: Second work item for the same issue is refused
- **WHEN** a second work item is created for an issue number, or a change id, that its repository already has
- **THEN** the ledger refuses it, and the first work item is unchanged

### Requirement: The worker serves its configured target
The worker SHALL take its target's name from `FACTORY_TARGET` and the target's repository, default branch, owner and contracts path from that target's config. It SHALL clone only that repository. A missing or unknown target SHALL be refused as invalid input before any state runs.

#### Scenario: Worker without a target is refused
- **WHEN** the worker starts with no `FACTORY_TARGET`, or with one that has no folder under `targets/`
- **THEN** no role runs, nothing is cloned or recorded, and the worker exits 2 with a message naming `FACTORY_TARGET`

#### Scenario: Worker works on its target's repository
- **WHEN** the worker runs `proposal` with `FACTORY_TARGET=vocab` for a work item in state `proposal`
- **THEN** the clone's `origin` is `miklospocsaji/vocab`, the role is loaded for the `vocab` target, and the build input it later writes names the target `vocab`

### Requirement: Local runs work on a clone of the target
The CLI's `run`, `approve` and `cost` commands SHALL take `--target <name>`, which defaults to the only target when there is one. A local run SHALL work on a clone of the target's repository under the factory home, made if it is missing, with its worktrees and artifact store beside it. It SHALL NOT read or change the checkout it is run from, beyond the factory's own code and `.env.local`.

#### Scenario: Local run works on a clone of the target
- **WHEN** the owner runs `pnpm factory run --issue 12 --until proposal` in the `ceh` checkout, with `vocab` as the only target
- **THEN** the target's repository is cloned to `<factory home>/targets/vocab/repo`, the work item's worktree is under `<factory home>/targets/vocab/worktrees/`, the work item's repository is `miklospocsaji/vocab`, and the `ceh` checkout has no new branch, worktree or file

#### Scenario: Ambiguous or unknown target is a usage error
- **WHEN** the CLI runs without `--target` while `targets/` holds two targets, or with `--target nosuch`
- **THEN** it exits 2 without touching the ledger or GitHub, and its message lists the known targets

### Requirement: The stack is configured by its target
The factory stack SHALL take the repository and the owner from its target's config: the webhook SHALL accept only that repository's deliveries and only that owner's commands. The worker and build task definitions SHALL set `FACTORY_TARGET`, and the build task definition SHALL run the target's build image. Every resource SHALL be tagged `project=ceh`. The stack SHALL keep the name `Factory`.

#### Scenario: Stack settings come from the target config
- **WHEN** the factory stack is synthesised for the `vocab` target
- **THEN** the webhook's repository and owner are the target's, the worker, boundary-check and build containers set `FACTORY_TARGET=vocab`, the worker container has no `FACTORY_GITHUB_REPOSITORY`, and the build task's image is built from the assembled `vocab` build Dockerfile

#### Scenario: Stack is tagged for ceh
- **WHEN** the factory stack is synthesised
- **THEN** the stack's name is `Factory`, its resources carry the tag `project=ceh`, and none carries `project=vocab-factory`

### Requirement: Owner commands are read from a comment's first line
A comment SHALL be a command only if it was created on an issue of the target (not a pull request) by the target's owner, and its first line, trimmed, starts with `/`. The verb SHALL be the text after `/` up to the first whitespace; the known verbs are lowercase, and any other verb is unknown. The rest of the comment SHALL be the command's text. Every other comment SHALL start nothing and get no reply: no command, a command below the first line, a non-owner's comment, or an edited comment.

#### Scenario: Comment without a command is ignored
- **WHEN** the owner comments "Looks good to me, thanks." on an issue whose work item awaits proposal approval
- **THEN** no worker task starts, no comment is posted, and the approval stays open

#### Scenario: Command below the first line is ignored
- **WHEN** the owner comments "As discussed:" followed by a second line `/approve`
- **THEN** no worker task starts, no comment is posted, and the approval stays open

#### Scenario: Command from another user is ignored
- **WHEN** a user other than the owner comments `/status` on an issue of the target
- **THEN** no worker task starts and no comment is posted, and the webhook's log names the user and the verb

#### Scenario: Edited comment is ignored
- **WHEN** the owner edits an existing comment so that its first line becomes `/approve`
- **THEN** no worker task starts and no comment is posted

### Requirement: An owner command runs in the command worker task
For each owner command the webhook SHALL start one `factory-worker command --issue <n> --comment <comment id>` task, passing the comment id and never the comment's text. The `command` task SHALL read the comment through the Forge by its id, and SHALL act on it only if its author is the owner and it belongs to the given issue.

#### Scenario: Owner command starts the command task
- **WHEN** the owner comments `/status` on issue 12
- **THEN** the webhook starts one worker task with the command `command --issue 12 --comment <the comment's id>`, and its overrides hold no part of the comment's text

#### Scenario: Command task checks the comment's author and issue
- **WHEN** the `command` task reads a comment whose author is not the owner, or which belongs to another issue than `--issue`
- **THEN** nothing is recorded, no comment is posted, no execution changes, and the task exits 2

### Requirement: Every owner command gets one reply
Every owner command SHALL get exactly one reply comment on its issue, saying what was done or why nothing was done, decided by the work item's state. `/status` and `/help` SHALL be answered in every state. An unknown verb SHALL be answered "unknown command", naming the verb, with the `/help` text.

#### Scenario: Unknown command gets the help text
- **WHEN** the owner comments `/aprove` on an issue whose work item awaits proposal approval
- **THEN** the issue gets one comment saying `/aprove` is an unknown command and listing the commands, and the approval stays open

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

### Requirement: `/approve` outside an approval is answered
`/approve` with no work item, during `build`, or for an escalated work item SHALL be answered that nothing awaits approval, naming the state, and the reply MAY add the command that applies there; with the pull request open, that the pull request is open for review, with its link. No execution SHALL change.

#### Scenario: Approval during the build is answered
- **WHEN** the owner comments `/approve` while the work item is in `build`
- **THEN** no execution changes, and the issue gets one comment saying nothing awaits approval and naming the state `build`

#### Scenario: Approval with the pull request open is answered
- **WHEN** the owner comments `/approve` on an issue whose work item is `pr-open`
- **THEN** no execution changes, and the issue gets one comment saying the pull request is open for review, with its link

### Requirement: `/status` says where the work item stands
`/status` SHALL reply with:
- the work item's change id and state
- its current step (for `build`, the task being built; for `releasing`, the release step)
- the tasks done out of the plan's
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

### Requirement: `/status` names the rounds, `test` and the release
`/status` SHALL also reply with:
- the review rounds out of their limit, and the acceptance revisions out of 5
- the last QA verdict, or that there is no QA report yet, then the QA fix rounds used, at most the limit, out of it
- in `qa`, how many of the QA run's checks are settled and its session's number
- whether the work item holds `test`, with the web URL, or waits for it, with the issue that holds it
- once released, the production web URL and commit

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
- **THEN** the reply names the state `qa`, the last QA verdict `issues`, 1 of 2 QA fix rounds used, that the work item holds `test` with the web URL, and that nothing waits for the owner

#### Scenario: Status names the QA run's progress
- **WHEN** the owner comments `/status` while the third session of a QA run with 66 checks runs, after the first two settled 41
- **THEN** the reply says "41 of 66 checks settled, session 3"

#### Scenario: Status at acceptance
- **WHEN** the owner comments `/status` while the work item awaits acceptance after one acceptance revision
- **THEN** the reply names the state `awaiting-acceptance`, 1 of 5 revisions, the last QA verdict `clean`, the web URL, and that the factory waits for the owner's acceptance

#### Scenario: Status after a first clean QA run
- **WHEN** the owner comments `/status` while the work item awaits acceptance after one QA run, which ended `clean`
- **THEN** the reply says "QA: last verdict `clean`; 0 of 2 QA fix rounds used"

#### Scenario: Status before the first QA report
- **WHEN** the owner comments `/status` before any QA run of the work item has ended
- **THEN** the reply says "QA: no QA report yet; 0 of 2 QA fix rounds used"

#### Scenario: Status after the QA round limit
- **WHEN** the owner comments `/status` on a work item that escalated on its third QA report labelled `bug`
- **THEN** the reply says "QA: last verdict `issues`; 2 of 2 QA fix rounds used"

#### Scenario: Status while releasing
- **WHEN** the owner comments `/status` while the release waits for the archive commit's checks
- **THEN** the reply names the state `releasing`, the step waiting for `check`, and that nothing waits for the owner

### Requirement: `/help` lists the commands
`/help` SHALL reply with each command, when it applies and what it does, in one short table, in every state.

#### Scenario: Help lists the commands
- **WHEN** the owner comments `/help`
- **THEN** the reply lists `/approve`, `/revise`, `/question`, `/abort`, `/resume`, `/status` and `/help`, each with when it applies and what it does

### Requirement: Owner commands are recorded in the ledger
The `command` task SHALL record each owner command it reads once, keyed by its GitHub comment id, with the work item (if any), the author, the verb, the body as read at receipt, the time received, its outcome (`applied`, `busy`, `refused` or `unknown`) and the work-item state it met. A second task for a comment already recorded SHALL change nothing and post no reply.

#### Scenario: Command is recorded with its outcome
- **WHEN** the owner's `/approve` arrives while the work item is in `proposal`
- **THEN** the ledger holds one comment row with the comment's id, the owner's login, the verb `approve`, its body, the outcome `busy` and the state `proposal`

#### Scenario: Redelivered command is applied once
- **WHEN** two `command` tasks run for the same `/approve` comment, one after the other
- **THEN** the execution is resumed once, the ledger holds one comment row for it, and the issue has one reply

### Requirement: Owner interventions are counted
Applied `/approve`, `/revise`, `/abort` and `/resume` commands SHALL count as owner interventions; `/question`, `/status` and `/help` SHALL NOT. The number of interventions per work item SHALL be queryable from the ledger.

#### Scenario: Interventions count only commands that act
- **WHEN** the owner has sent `/status`, a busy `/approve` and an applied `/approve` on a work item
- **THEN** the work item's intervention count is 1

### Requirement: Commands on one work item are decided in order
The `command` task SHALL decide a command and write its ledger rows while it holds a lock on the work item's row, so commands on one work item are applied one at a time in the order they take the lock. No role session SHALL run while the lock is held.

#### Scenario: Two approvals at once resume the execution once
- **WHEN** two `command` tasks for two different `/approve` comments run at the same time on a work item awaiting proposal approval
- **THEN** the task token is sent once, one comment row is `applied` and the other answered that nothing awaits approval, and the issue has one reply to each comment

### Requirement: Local runs take owner commands
`pnpm factory command --issue <n> --comment <id> [--target <name>]` SHALL run the `command` handler against the local ledger and the target's repository, with the same records and replies as in the cloud. An applied `/approve` of a local run SHALL close the open approval with the owner's login and move the work item on as `pnpm factory approve` does, so `pnpm factory run` goes on from there. `pnpm factory approve` SHALL stay.

#### Scenario: Local command answers on the issue
- **WHEN** the owner comments `/status` on an issue with a local work item and runs `pnpm factory command --issue 12 --comment <its id>`
- **THEN** the issue gets the status reply, and the local ledger holds the command with the outcome `applied`

#### Scenario: Local approval by command
- **WHEN** the owner comments `/approve` on an issue whose local work item awaits proposal approval and runs `pnpm factory command` for it
- **THEN** the approval is closed with the owner's login, the work item is `proposal-approved`, and `pnpm factory run --issue 12 --until plan` goes on from there

### Requirement: `/revise` sends the awaiting proposal back to its author
An owner's `/revise <text>` while the work item awaits proposal approval SHALL close the approval with the outcome `revise`, put the work item back in `proposal`, and resume the execution with the decision `revise`, which runs Proposal again in the same execution. The author SHALL start from the branch head, and its new commit SHALL be followed by the summary, with what changed, and a new approval.

#### Scenario: Revise sends the proposal back to its author
- **WHEN** the owner comments `/revise Use SQLite, not CSV, for the export` on an issue whose work item awaits proposal approval after proposal attempt 1
- **THEN** the approval is closed with the outcome `revise`, the execution runs Proposal again, attempt 2's prompt holds the comment, a new commit is on the branch, the summary is posted again with a "What changed" section, and a new approval is open

#### Scenario: Revised proposal keeps the owner's branch edits
- **WHEN** the owner has pushed a commit editing `proposal.md` on the work item's branch, then comments `/revise …`
- **THEN** the proposal author's worktree starts from that commit, and the owner's edit is still in `proposal.md` after the revision unless the comment asked to change it

#### Scenario: Revised proposal routes on its new complexity
- **WHEN** a revision changes the change's `x-complexity` from `small` to `medium`, and the owner then approves
- **THEN** Approved routes the work item to Design, not to Plan

### Requirement: `/revise` sends an awaiting design back to the architect
An owner's `/revise <text>` while the work item awaits design approval SHALL close the approval with the outcome `revise`, put the work item back in `design`, and resume the execution with the decision `revise`, which runs Design again in the same execution. The design summary SHALL be posted again with what changed, and a new design approval opened.

#### Scenario: Revise sends the design back to the architect
- **WHEN** the owner comments `/revise Keep the parser in the domain package` on an issue whose `large` work item awaits design approval
- **THEN** the design approval is closed with the outcome `revise`, the architect runs again with the comment in its prompt, a new design commit is pushed, and the issue gets the design summary with "What changed" and a new design approval

### Requirement: Revisions are limited
A `/revise` without text SHALL be refused with a reply. A stage SHALL take at most 5 applied revisions; a 6th `/revise` SHALL be refused with a reply that suggests a new issue. A `/revise` SHALL be refused when the work item's estimated cost so far plus the author's per-attempt budget exceeds the target's per-work-item budget. A refused `/revise` SHALL change nothing.

#### Scenario: Revise without text is refused
- **WHEN** the owner comments `/revise` with nothing after the verb
- **THEN** the issue gets a reply saying `/revise` needs the answers or changes wanted, and the approval stays open

#### Scenario: Sixth revision is refused
- **WHEN** the owner comments `/revise …` on a proposal that has been revised 5 times
- **THEN** the issue gets a reply saying the limit of 5 revisions is reached and suggesting a new issue, and the approval stays open

#### Scenario: Revision over the budget is refused
- **WHEN** the command runs in `api-key` mode, the work item's estimated cost is $4.00, the proposal author's per-attempt budget is $3.00 and the target's `api-key` budget is $5
- **THEN** a `/revise` gets a reply naming the cost so far, the budget and `api-key`, and the approval stays open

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

### Requirement: `/question` is answered while the approval stays open
An owner's `/question <text>` while a proposal or design awaits approval SHALL be answered by a read-only session of that stage's author in the `command` task, on a fresh clone of the branch head. The execution and the approval SHALL be left as they are. The reply SHALL hold the answer and name the commit it read.

#### Scenario: Question about the proposal is answered
- **WHEN** the owner comments `/question Why is the importer in the domain package?` while the proposal awaits approval
- **THEN** the issue gets a reply with the proposal author's answer naming the branch head's commit, the approval is still open with its token, and the execution is still paused

#### Scenario: Question about the design is answered by the architect
- **WHEN** the owner comments `/question …` while a `large` design awaits approval
- **THEN** the answer comes from a question session of the architect, and the design approval stays open

#### Scenario: Question that asks for a change changes nothing
- **WHEN** the owner comments `/question Can you fix the typo in the proposal?`
- **THEN** the branch is unchanged, nothing is committed or pushed, and the answer points to `/revise`

### Requirement: Questions are limited and one at a time
A `/question` without text SHALL be refused. A work item SHALL answer one question at a time: a `/question` while another is being answered SHALL get the busy reply. A stage SHALL take at most 10 questions, and a `/question` SHALL be refused when the work item's cost so far plus the question session's budget exceeds the target's. A failed answer SHALL be a failed attempt with a reply to ask again.

#### Scenario: Question without text is refused
- **WHEN** the owner comments `/question` with nothing after the verb
- **THEN** the issue gets a reply saying `/question` needs the question, and no session runs

#### Scenario: Question while another is answered gets the busy reply
- **WHEN** the owner comments a second `/question` while the first one's answer is being written
- **THEN** the second gets the busy reply quoting its first line, and only one question session runs

#### Scenario: Eleventh question is refused
- **WHEN** the owner comments `/question …` on a proposal that has had 10 questions
- **THEN** the issue gets a reply saying the limit of 10 questions is reached, and no session runs

#### Scenario: Failed answer can be asked again
- **WHEN** the question session ends without a valid answer
- **THEN** the question's attempt is recorded as failed, the issue gets a reply saying the question was not answered and can be asked again, and the approval stays open

### Requirement: Approval and revision go through during a question
A question SHALL NOT lock the work item while its answer is written: an `/approve` or `/revise` arriving meanwhile SHALL be applied at once. The answer SHALL still be posted, naming the commit it read.

#### Scenario: Approval during a question goes through
- **WHEN** the owner comments `/approve` while the answer to a `/question` is being written
- **THEN** the execution resumes at once, and the answer is posted afterwards naming the commit it read

### Requirement: `/revise` and `/question` outside an approval are answered
`/revise` and `/question` with no work item, during `build`, or for an escalated work item SHALL be answered that nothing awaits approval, naming the state; with the pull request open, that the pull request is open for review. No session SHALL run and no execution SHALL change.

#### Scenario: Revise during the build is answered
- **WHEN** the owner comments `/revise …` while the work item is in `build`
- **THEN** the issue gets a reply saying nothing awaits approval and naming `build`, and no role runs

#### Scenario: Question with the pull request open is answered
- **WHEN** the owner comments `/question …` on an issue whose work item is `pr-open`
- **THEN** the issue gets a reply saying the pull request is open for review, and no session runs

### Requirement: Revision and question attempts are recorded
A revised author's attempt SHALL record the ids of the comments it was given. A question's answer SHALL be an attempt in state `proposal-question` or `design-question`, with the question's comment, the result `{ answer }`, its messages and its cost, which count toward the work item's.

#### Scenario: Question attempt is recorded with its comment
- **WHEN** a `/question` about a proposal has been answered
- **THEN** the ledger holds a succeeded attempt in state `proposal-question` naming the comment, with the answer as its result and a non-zero cost in the work item's total

#### Scenario: Revision attempt names its comments
- **WHEN** a proposal has been revised twice
- **THEN** the third proposal attempt names both `/revise` comments, oldest first

### Requirement: Local runs take revisions and questions
`pnpm factory command` SHALL apply `/revise` and `/question` to a local work item: a revision moves the work item back to `proposal` or `design` for the next `pnpm factory run`, and a question is answered at once.

#### Scenario: Local revision runs on the next run
- **WHEN** the owner comments `/revise …` on a local work item awaiting proposal approval, runs `pnpm factory command` for it, then `pnpm factory run --issue 12 --until proposal`
- **THEN** the proposal author runs again with the comment, and the run stops at the proposal approval again

### Requirement: `/abort` stops a running work item
An owner's `/abort` while the work item is between `intake` and `releasing`, `awaiting-acceptance` included, SHALL stop its execution and the ECS task it runs, close its open attempts with the outcome `aborted` and its open approval with the outcome `aborted`, record the state it was in as `stopped_in`, and make it `aborted`. If the execution had already ended, the work item SHALL become `aborted` the same way. The reply SHALL say how to resume.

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

### Requirement: `/abort` frees `test`
An owner's `/abort` SHALL make a work item in any state that holds `test` `aborted`, the same way. Aborting SHALL free `test`, or take the work item out of its queue.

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

### Requirement: Aborting stops the running task
Aborting a work item SHALL stop the worker or build task its execution is running. Step Functions stops a `.sync` task with the execution. It does not stop a `waitForTaskToken` task (Plan, Adopt), so the abort SHALL stop the execution's latest submitted ECS task itself, when no later event of the execution closed it. A task that writes after the stop SHALL NOT change the work item's state: every state update SHALL apply only from the state its writer expects.

#### Scenario: Stopped execution stops its running task
- **WHEN** an execution is aborted while its Build state runs a build task, again while a worker state runs, and again while Plan runs
- **THEN** the build task, the worker task and Plan's task each stop within two minutes

#### Scenario: Late write after abort is refused
- **WHEN** a Proposal worker that was stopped finishes its attempt after the work item became `aborted`
- **THEN** the work item stays `aborted`, and the worker's state update is refused

### Requirement: `/resume` continues a stopped work item
An owner's `/resume [guidance]` SHALL start a new execution named `issue-<n>-resume-<comment id>` with input `{ issueNumber, resume: true }`, when the work item's execution has ended, its issue is open or its pull request is merged, and its pull request is not open with the work item `pr-open`.

#### Scenario: Resume starts a new execution
- **WHEN** the owner comments `/resume` on an open issue whose work item is `aborted`
- **THEN** one execution named `issue-<n>-resume-<comment id>` starts with input `{ issueNumber, resume: true }`, and the issue gets one reply saying the work item resumes

#### Scenario: Resume of a merged escalated release starts it
- **WHEN** the owner comments `/resume` on the closed issue of a work item escalated in `releasing` after its merge
- **THEN** one execution starts and enters Release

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

### Requirement: `/resume` into a fix round needs guidance
For a work item escalated after a `changes-requested` review, or after a QA report that starts a fix round on resume, a `/resume` with no text SHALL be refused, changing nothing, with a reply that asks what the builders should change.

#### Scenario: Resume after a review escalation needs guidance
- **WHEN** the owner comments `/resume` with no text on a work item escalated after its review was labelled `spec-ambiguity`
- **THEN** no execution starts, and the reply asks for the guidance the builders should get, after `/resume` on the same comment

#### Scenario: Resume after a QA escalation needs guidance
- **WHEN** the owner comments `/resume` with no text on a work item escalated after its QA report was labelled `spec-ambiguity`
- **THEN** no execution starts, and the reply asks for the guidance the builders should get

### Requirement: A resumed execution enters where the work item stopped
On resume, Intake SHALL adopt the work item, storing the new execution's ARN. The execution SHALL enter by the work item's state, or `stopped_in`. Up to the build:

| State | Entry |
| --- | --- |
| `intake`, `proposal` | Proposal |
| `awaiting-proposal-approval` | AwaitApproval |
| `proposal-approved` | Approved |
| `design`, `design-review` | Design |
| `awaiting-design-approval` | AwaitDesignApproval |
| `plan` | Plan |
| `build` | BuildTasks (unfinished tasks), or Design if never checked |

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

### Requirement: A work item stopped after its build resumes at Review
A resumed work item whose state, or `stopped_in`, is `reviewing`, `awaiting-test`, `deploying-test`, `qa`, `awaiting-acceptance` or, as `stopped_in` only, `pr-open` SHALL enter Review. Every entry state SHALL accept a work item in its own state. A work item that stopped at or after its test deploy and before Release SHALL go through Review, reuse its open pull request, and queue for `test` like any other.

#### Scenario: Resume during review runs the reviewer again
- **WHEN** a work item aborted while `reviewing` is resumed
- **THEN** the new execution enters Review, the open reviewer attempt is closed `aborted`, a new reviewer attempt runs, and no task is rebuilt

#### Scenario: Resume after a failed deploy reviews the fix
- **WHEN** a work item escalated in `deploying-test`, the owner pushes a fix to the change branch and comments `/resume`, and #42 holds `test` by then
- **THEN** the new execution enters Review, the reviewer reads the new head, the open pull request is reused, and the work item waits for `test`

#### Scenario: Resume after an abort in QA deploys again
- **WHEN** a work item aborted while `qa` is resumed, with its branch head unchanged and `test` free
- **THEN** the new execution enters Review, which reuses the approval of that head, the change is deployed to `test` again, and QA runs

#### Scenario: Resume after an abort at acceptance deploys and asks again
- **WHEN** a work item aborted while awaiting acceptance is resumed, with its branch head unchanged and `test` free
- **THEN** the new execution enters Review, which reuses the approval of that head, the change is deployed to `test`, QA runs, and a new acceptance approval is open after a clean QA run

### Requirement: An escalated review or QA report resumes as a fix round
When the work item escalated after a `changes-requested` review, or on a QA report labelled `design-flaw` or `spec-ambiguity` or over the QA round limit, Adopt SHALL, instead of the entry for its state, start a fix round on that review's or report's findings, reopening its tasks, and enter BuildTasks with them. The `/resume` text then SHALL go to the first build role.

#### Scenario: Resume after a review escalation starts a fix round
- **WHEN** a work item escalated on its third `changes-requested` review, with findings for task 2.1, is resumed with `/resume keep the old error message`
- **THEN** the new execution enters BuildTasks with task 2.1 reopened, the first build role for task 2.1 gets "keep the old error message" as the owner's guidance, its `review_rounds` starts again from 0, and Review runs once task 2.1 is done

#### Scenario: Resume after a QA escalation starts a fix round
- **WHEN** a work item escalated on its third QA report labelled `bug`, whose failed scenario belongs to task 1.2, is resumed with `/resume the button must also work by keyboard`
- **THEN** the new execution enters BuildTasks with task 1.2 reopened, the first build role for task 1.2 gets the guidance and the report's findings for it, and its `qa_rounds` starts again from 0

### Requirement: A release resumes where it stopped
A resumed work item in `releasing`, or in any state with its pull request merged, SHALL enter Release, after waiting for `test`. The exception is one stopped in `releasing` with an unmerged pull request whose head is neither the accepted commit nor its archive commit and still holds the active change folder: Adopt SHALL enter Review. Each Release step SHALL skip what is done already. A `released` or `rejected` work item SHALL have no entry.

#### Scenario: Resume in release skips what is done
- **WHEN** a work item escalated after its merge, at the production smoke check, is resumed
- **THEN** the new execution waits for `test`, adds no archive commit and merges nothing, and deploys production again

### Requirement: Aborted attempts and resumes reset retry counts
An attempt closed `aborted` SHALL NOT count toward any retry limit. Resuming an escalated work item SHALL give its escalated state a fresh set of retries, counted from the resume.

#### Scenario: Aborted attempt does not count
- **WHEN** a work item is aborted during its second proposal attempt, after one failed attempt, and is resumed
- **THEN** the proposal author may make two more attempts before the work item escalates

#### Scenario: Resumed escalation gets fresh retries
- **WHEN** a task escalated after three failed implementer attempts is resumed
- **THEN** the implementer runs again for that task, with up to three more attempts

### Requirement: Stopped work items record where they stopped
An escalation SHALL record the state the work item was in as `stopped_in`, as an abort does, so a resume knows where to enter.

#### Scenario: Escalation records where the work item stopped
- **WHEN** a work item escalates in `plan` after three failed planner attempts
- **THEN** the work item is `escalated` with `stopped_in` = `plan`

### Requirement: Closing the issue is the final stop
When a work item's issue is closed and its pull request is not merged, the factory SHALL stop a running execution as `/abort` does and comment once that the work item stopped. If the work item is `pr-open` and holds `test`, closing the issue SHALL only free `test`, with one comment. `/resume` SHALL be refused while the issue is closed and its pull request is not merged, and SHALL work again once the issue is reopened.

#### Scenario: Closing the issue stops the work item
- **WHEN** the owner closes an issue whose work item's execution is in Design
- **THEN** the webhook starts one `command --issue <n> --closed` task, the execution is stopped, the work item is `aborted` with `stopped_in` = `design`, and the issue gets one comment saying so

#### Scenario: Reopened issue can be resumed
- **WHEN** the owner reopens that issue and comments `/resume`
- **THEN** a new execution starts and enters Design

#### Scenario: Closing the issue while waiting for test leaves the queue
- **WHEN** the owner closes issue #41 while its work item waits for `test`
- **THEN** its execution is stopped, the work item is `aborted` with `stopped_in` = `awaiting-test`, and it is no longer in the queue

### Requirement: Closing the issue of a merged change stops nothing
When a work item's issue is closed, the factory SHALL first read the work item's pull request. If it is merged, closing the issue SHALL do nothing and post nothing, since the merge releases the change.

#### Scenario: Issue closed by the factory's merge changes nothing
- **WHEN** the factory's merge of #40's pull request closes issue #40 while the work item is `releasing`
- **THEN** the `command --closed` task stops nothing, frees nothing and posts nothing, and the release goes on

### Requirement: Replies on a stopped work item point to `/resume`
For an `aborted` or `escalated` work item, `/approve`, `/revise` and `/question` SHALL be answered that nothing awaits and that `/resume` continues the work item. During `build`, `/revise` and `/question` SHALL be answered that nothing awaits and that `/abort` or a new issue are the ways on.

#### Scenario: Commands on a stopped work item point to resume
- **WHEN** the owner comments `/approve` on an issue whose work item is `escalated`
- **THEN** nothing changes, and the reply says nothing awaits approval and that `/resume` continues the work item

#### Scenario: Revise during the build points to abort
- **WHEN** the owner comments `/revise …` while the work item is in `build`
- **THEN** nothing changes, and the reply names `/abort` and a new issue

### Requirement: Local work items point to the run command
`/abort` and `/resume` on a work item with no execution, from a local run, SHALL be answered that local runs continue with `pnpm factory run`, and SHALL change nothing.

#### Scenario: Local work item points to the run command
- **WHEN** the owner runs `pnpm factory command` for a `/resume` on an escalated local work item
- **THEN** nothing changes, and the reply names `pnpm factory run`

### Requirement: The worker controls only its own executions
The worker's task role SHALL be allowed `states:StopExecution`, `states:DescribeExecution` and `states:GetExecutionHistory` only on its state machine's executions, `states:StartExecution` only on its state machine, and `ecs:StopTask` only on the tasks of the factory's cluster.

#### Scenario: Worker may control only its own executions
- **WHEN** the factory stack is synthesised
- **THEN** the worker's task role allows `states:StartExecution` on the work-item state machine only, `states:StopExecution`, `states:DescribeExecution` and `states:GetExecutionHistory` on that state machine's executions only, and `ecs:StopTask` on the factory cluster's tasks only

### Requirement: A command that fails before its handler is answered
A `command` task that fails before its handler runs, for example while it sets up the GitHub App, SHALL still try to post the fixed reply that the command did not go through and can be sent again. If GitHub cannot be reached for that reply either, the task SHALL log one line naming the issue, the comment id and that the command was neither recorded nor answered, and SHALL exit 1. The owner then sends the command again.

#### Scenario: Command that fails before its handler is answered
- **WHEN** the `command` task for an owner's `/status` cannot look up the App's bot user, and GitHub answers again later
- **THEN** nothing is recorded, the issue gets one comment saying the `/status` did not go through and can be sent again, and the task exits 1

#### Scenario: Command that cannot reach GitHub is logged
- **WHEN** every request of the `command` task to GitHub fails with a network error
- **THEN** nothing is recorded, no comment is posted, the log names the issue, the comment id and that the command was neither recorded nor answered, and the task exits 1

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

### Requirement: A deployed work item keeps test until it is released or stops
After the smoke check passes, the work item SHALL keep `test` and go to QA. After a clean QA report, the work item SHALL await the owner's acceptance and keep `test`. It SHALL keep `test` through Release until it is `released`, and SHALL free it earlier only when it is rejected, aborted or escalated. A work item that is `pr-open` and holds `test`, as one finished before acceptance existed, SHALL keep it until its issue closes or it is aborted.

#### Scenario: Clean QA run keeps test for acceptance
- **WHEN** QA of issue #40's deployed commit reports `clean`
- **THEN** the work item is `awaiting-acceptance` and holds `test`, and the issue has the acceptance comment, with the web URL, the commit and the clean verdict

#### Scenario: Factory merge keeps test until released
- **WHEN** the factory merges the pull request of issue #40, and the merge closes the issue
- **THEN** #40 still holds `test` while its production deploy runs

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

### Requirement: QA runs after a good deploy
Once the smoke check of a test deploy passes, the work item SHALL become `qa` and keep `test`, and a QA run SHALL start on the deployed commit in a QA task. The QA run SHALL get the issue, `proposal.md`, the delta specs and the browser scenarios at the reviewed head, the target's web URL, its allowed origins and its viewports. It SHALL get no diff and no code.

#### Scenario: Deployed change goes to QA
- **WHEN** the smoke check of issue #40's deploy passes
- **THEN** the work item is `qa` and holds `test`, a QA task starts for the deployed commit, and its input holds the change's browser scenarios and the web URL and no diff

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

### Requirement: A failed sign-in runs no session
When the QA task's scripted sign-in fails, no QA explorer session SHALL start. The outcome SHALL be `login-failed`, naming the step that failed, with a screenshot of the page kept in the artifact store and not published. It SHALL count toward no QA attempt. The sign-in SHALL be tried again, and a second failed sign-in in a row SHALL escalate the work item, naming the step, and free `test`.

#### Scenario: Failed sign-in names its step
- **WHEN** the sign-in step that fills `{password}` finds no field labelled `Password`
- **THEN** no session starts and no model cost is recorded, and the QA outcome is `login-failed` naming that step

#### Scenario: Second failed sign-in escalates
- **WHEN** the retried sign-in fails at the same step
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the escalation comment names the step, says that the sign-in failed 2 times in a row, and says to check the QA login and the target's sign-in steps

### Requirement: QA issues are classified once per report
On an ended QA run with the verdict `issues`, the failure classifier SHALL run once, with the failed and blocked scenarios and the findings of all its sessions as untrusted data, and SHALL return one label for the run's report. `flaky` SHALL count as `infra`, and a classifier attempt that fails SHALL count as `bug`.

#### Scenario: QA report is classified with one label
- **WHEN** the classifier runs on the report of a QA run in which two sessions failed one scenario each
- **THEN** one classifier attempt is recorded in state `qa`, its input holds both scenarios, and one QA attempt of the run carries the one label and its evidence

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
The report of every QA run that ends with a verdict SHALL be posted once on the pull request, as one comment with a table of the browser scenarios by viewport and their statuses, the scenarios covered by tests, the skipped and the open checks, the findings with their severity, each session's turns and estimated cost, and the screenshots of the settled checks that were not skipped as images. Findings and notes SHALL be fenced as untrusted data, and notes cut to fit GitHub's size limit.

#### Scenario: QA report is posted on the pull request
- **WHEN** QA reports two scenarios that pass on both viewports and one that fails on `mobile`, with three screenshots
- **THEN** the pull request has one comment with a row per scenario, a column per viewport, the failed cell marked as failed, the findings, and three images

#### Scenario: Repeated QA check posts the report once
- **WHEN** the worker task that records a QA report runs twice for the same report
- **THEN** the pull request has one comment for that report

#### Scenario: Run of several sessions is posted once
- **WHEN** a QA run with 33 browser scenarios and 26 covered by tests ends clean after 5 sessions
- **THEN** the pull request has one QA comment for the run, with 33 rows in its table, the number 26 for the scenarios covered by tests, and the turns and estimated cost of each of the 5 sessions

#### Scenario: Long QA report fits one comment
- **WHEN** a QA run's notes alone are longer than GitHub allows for a comment
- **THEN** the comment is posted, with its table and findings whole and its notes cut, and says that they were cut

#### Scenario: Skipped check shows no screenshot
- **WHEN** a QA run ends with one scenario skipped as `not-observable` on both viewports with four screenshots each, and one that passes with a screenshot
- **THEN** the pull request's QA comment has one image, that of the pass, and still gives the skipped scenario's reason in the table and its notes

### Requirement: Screenshots are published only from the QA evidence prefix
The worker SHALL publish only the screenshots that the settled checks of an ended QA run name, leaving out skipped checks, as PNG files under the artifact bucket's QA evidence prefix, at a path holding at least 128 random bits. A CloudFront distribution SHALL serve that prefix and nothing else of the bucket, and the bucket SHALL keep blocking public access.

#### Scenario: Distribution serves only QA evidence
- **WHEN** the factory stack is synthesised
- **THEN** the distribution's origin is the artifact bucket through origin access control, it can read only objects under the QA evidence prefix, and the bucket blocks all public access

#### Scenario: Only the report's screenshots are published
- **WHEN** the QA task uploaded four PNG files and the accepted report names three of them
- **THEN** exactly those three are copied under the QA evidence prefix, at a path not derived from the change id, the issue or the commit

#### Scenario: Screenshots of every session are published
- **WHEN** a QA run ends after two sessions whose settled checks name two screenshots each, one of them with the same file name in both sessions
- **THEN** four images are published, and each is shown with the check it belongs to

#### Scenario: Screenshots of a skipped check are not published
- **WHEN** a QA run ends with a settled skip that names two screenshots, and a pass that names one of the same two and one of its own
- **THEN** exactly the two that the pass names are published, and the QA comment shows them with the pass only

### Requirement: QA runs are recorded
Each QA session SHALL be recorded as an attempt in state `qa`, role `qa-explorer`, with its messages, tokens and estimated cost, and its files in the artifact store. The result of an attempt that succeeded SHALL be its QA run's report so far. The execution's history SHALL hold no report, finding or screenshot.

#### Scenario: QA attempt is recorded with its cost
- **WHEN** a QA attempt ends with a clean report
- **THEN** the ledger has one `qa-explorer` attempt in state `qa` with the report as its result and the session's tokens and estimated cost, and the execution's history holds only the issue number, the change id, exit codes and task tokens

#### Scenario: Result holds the earlier sessions' checks
- **WHEN** the second session of a QA run succeeds after the first passed 18 checks
- **THEN** the second attempt's result holds those 18 passes beside its own

### Requirement: The deployment selects the cloud's auth mode
The stack SHALL take its auth mode, `subscription` or `api-key`, from one deployment setting, and SHALL refuse to synthesise when it is missing or has any other value. The worker and build tasks SHALL run every role in that mode, and SHALL receive that mode's model credential and not the other's: the Claude subscription token in `subscription` mode, the Anthropic API key in `api-key` mode.

#### Scenario: Subscription deployment holds no API key
- **WHEN** the factory stack is synthesised with the auth mode `subscription`
- **THEN** the worker and build tasks set `FACTORY_AUTH_MODE` to `subscription` and receive `CLAUDE_CODE_OAUTH_TOKEN` as a secret, neither receives `ANTHROPIC_API_KEY`, and their execution roles cannot read the API key's parameter

#### Scenario: API key deployment holds no subscription token
- **WHEN** the factory stack is synthesised with the auth mode `api-key`
- **THEN** the worker and build tasks set `FACTORY_AUTH_MODE` to `api-key` and receive `ANTHROPIC_API_KEY` as a secret, neither receives `CLAUDE_CODE_OAUTH_TOKEN`, and their execution roles cannot read the subscription token's parameter

#### Scenario: Unknown auth mode is refused at synthesis
- **WHEN** the stack's settings are read with the auth mode missing or set to `oauth`
- **THEN** synthesis fails with an error that names the setting and the two allowed values

### Requirement: The work-item budget follows the auth mode
The budget check of `/revise` and `/question` SHALL use the target's per-work-item budget for the auth mode the command's session would run in, and SHALL count the estimated cost of all the work item's attempts, whatever mode they ran in. A refusal SHALL name the cost so far, the budget and its mode.

#### Scenario: Subscription budget lets a revision through
- **WHEN** the owner comments `/revise` with text in `subscription` mode, the work item's estimated cost is $4.00, the author's per-attempt budget is $3.00, and the target's budgets are $20 for `subscription` and $5 for `api-key`
- **THEN** the revision is applied

#### Scenario: Question over the subscription budget is refused
- **WHEN** the owner comments `/question` with text in `subscription` mode, the work item's estimated cost is $19.80, the question session's budget is $0.60, and the target's `subscription` budget is $20
- **THEN** the issue gets a reply naming $19.80, $20.00 and `subscription`, and no session runs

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
- how many browser scenarios QA checked on at least one viewport, and how many are covered by tests
- each browser scenario QA could not check, with the reason, and whether a test names it
- the cost so far, with the auth mode
- how to answer: `/approve`, `/revise`, `/question`, or closing the pull request

#### Scenario: Repeated acceptance comment is posted once
- **WHEN** the worker task that opens the acceptance runs twice for the same approval
- **THEN** the issue and the pull request each have one acceptance comment for it

#### Scenario: Acceptance comment says how to answer
- **WHEN** a work item of `vocab` comes to await acceptance
- **THEN** its acceptance comment says "Try it on https://test.vocab.logtion.app. Reply `/approve` to release it, `/revise` with what to change, `/question` to ask about it, or close the pull request to reject it."

#### Scenario: Acceptance comment says what QA covered
- **WHEN** the clean QA run of a change with 59 scenarios has 33 browser scenarios, passed 32 of them on at least one viewport, and settled "Lookup without a sentence says so" by a second skip as `missing-file` on both
- **THEN** the acceptance comment says that QA checked 32 of 33 browser scenarios and that 26 more are covered by tests, and names "Lookup without a sentence says so" as not checked because a file is missing

### Requirement: `/approve` at acceptance releases the change
An owner's `/approve` while the work item is `awaiting-acceptance` SHALL close the acceptance approval with the outcome `approved` and resume the execution with the decision `approve`, which SHALL go on to Release. The work item SHALL be `releasing`, and the reply SHALL say the change is being released.

#### Scenario: Owner accepts the change
- **WHEN** the owner comments `/approve` on issue #40 while it awaits acceptance
- **THEN** the acceptance approval is closed `approved` by the owner's login, the execution enters Release, the work item is `releasing` and still holds `test`, and the issue gets one reply saying the change is being released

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

### Requirement: The deployer checks what a template declares
Before it runs the CDK CLI, for `test` and for `prod`, the deployer SHALL check the template of every stack it would deploy. A template that breaks a rule SHALL deploy nothing, and the deploy SHALL fail as a refused assembly, naming the rule and the resource or parameter. What the check cannot resolve SHALL be refused.

#### Scenario: vocab's templates pass
- **WHEN** the deployer checks `VocabApp-test` and `VocabApp-prod` as `vocab`'s `master` synthesises them, each against its own environment
- **THEN** both pass

#### Scenario: Refused template deploys nothing
- **WHEN** a test deploy's template breaks a rule
- **THEN** the CDK CLI is not started, the classifier does not run, the work item escalates, and the comment names the rule and the resource

### Requirement: Templates hold only listed resource types
Every resource of a template SHALL be of a type the target lists, custom resources included.

#### Scenario: Unlisted resource type is refused
- **WHEN** a template declares an `AWS::IAM::User`, which the target does not list
- **THEN** nothing is deployed, and the deploy fails naming the resource and its type

### Requirement: Templates read only their environment's parameters
Every parameter of a template SHALL be an SSM parameter the target lists for the environment being deployed, or the CDK's bootstrap version. A template SHALL hold no dynamic reference, no import of another stack's export and no macro.

#### Scenario: Other environment's secret is refused
- **WHEN** a test deploy's template has an SSM parameter whose name is `/vocab/base/prod/database-secret-arn`
- **THEN** nothing is deployed, and the deploy fails naming `/vocab/base/prod/database-secret-arn`

#### Scenario: Dynamic reference is refused
- **WHEN** a Lambda's environment variable in a template is `{{resolve:secretsmanager:prod}}`
- **THEN** nothing is deployed, and the deploy fails naming the Lambda

#### Scenario: Stack import is refused
- **WHEN** a template's value is an import of an export of `VocabApp-prod`
- **THEN** nothing is deployed, and the deploy fails naming the resource that holds it

### Requirement: Templates trust only AWS services and their own roles
A policy statement or Lambda permission of a template that allows something SHALL name as its principal only an AWS service or, outside a role's trust policy, a role of the same template.

#### Scenario: Trust outside the account is refused
- **WHEN** a role's trust policy allows `arn:aws:iam::999999999999:root`
- **THEN** nothing is deployed, and the deploy fails naming the role

#### Scenario: Public bucket is refused
- **WHEN** a bucket policy allows `s3:GetObject` to the principal `*`
- **THEN** nothing is deployed, and the deploy fails naming the bucket policy

#### Scenario: Denial for everyone passes
- **WHEN** a bucket policy denies every principal a request without TLS
- **THEN** the check does not refuse it

### Requirement: Templates grant access only to their own resources
A policy statement that allows something SHALL name only resources of the same template, its listed parameters' values or the CDK's asset bucket in the target's account. `*` SHALL be allowed only for CloudFront invalidations. A template SHALL attach no AWS managed policy but the Lambda basic execution role's, and SHALL attach policies only to its own roles.

#### Scenario: Access to every secret is refused
- **WHEN** a policy allows `secretsmanager:GetSecretValue` on `*`
- **THEN** nothing is deployed, and the deploy fails naming the policy

#### Scenario: Access to a literal resource is refused
- **WHEN** a policy allows `secretsmanager:GetSecretValue` on the literal ARN of a secret
- **THEN** nothing is deployed, and the deploy fails naming the policy and the ARN

#### Scenario: Administrator policy is refused
- **WHEN** a role attaches the managed policy `AdministratorAccess`
- **THEN** nothing is deployed, and the deploy fails naming the role and the policy

#### Scenario: Policy on another stack's role is refused
- **WHEN** a policy is attached to a role named by a literal name
- **THEN** nothing is deployed, and the deploy fails naming the policy and the role

### Requirement: A skip must agree with the other viewport
A check SHALL NOT be settled as skipped, however often it is skipped, while the same scenario is `pass` or `fail` on another viewport in the QA run, unless the skip's reason is `other-viewport`. The session that is given it again SHALL be told that the scenario was checked on the other viewport.

#### Scenario: Scenario checked on one viewport only is refused
- **WHEN** a QA report passes "Nothing new is reported" on `desktop` and skips it on `mobile` with the reason `not-observable`
- **THEN** the check on `mobile` stays open, and the session that is given it next is told that it was checked on `desktop`

#### Scenario: Phone-only scenario is skipped on desktop
- **WHEN** a QA report passes "Upload control fits a phone" on `mobile` and skips it on `desktop` with the reason `other-viewport`
- **THEN** both checks are settled

### Requirement: The QA report on the pull request names each skip's reason
The table of a QA report on the pull request SHALL show, in the cell of each skipped scenario, the reason it was skipped.

#### Scenario: Skipped cell names its reason
- **WHEN** an accepted QA report skips "Empty file is not a vocab.db" on `mobile` with the reason `missing-file`
- **THEN** that row's `mobile` cell says it was skipped because a file is missing

### Requirement: The factory chooses what QA checks
When a QA run starts, the worker SHALL choose its browser scenarios from the tests at the reviewed head: a scenario that a test under the target's browser test paths names, or that no test names. A test names a scenario by its exact title, also when the source escapes it. Every other scenario SHALL count as covered by tests and SHALL NOT be given to the QA explorer. A QA run's checks are its browser scenarios, each on every viewport of the target.

#### Scenario: Scenario with a browser test is checked in the browser
- **WHEN** a QA run starts for a change whose scenario "Opening propulsion shows six sentences" is named by a test under `app/web/test/` and by one under `app/api/test/`
- **THEN** that scenario is one of the run's browser scenarios

#### Scenario: Scenario with only API tests is covered by tests
- **WHEN** a QA run starts for a change whose scenario "A to Z order" is named only by a test under `app/api/test/`
- **THEN** no session of the run is given that scenario, and the run records it as covered by tests

#### Scenario: Scenario no test names is checked in the browser
- **WHEN** a QA run starts for a change with a scenario that no test names
- **THEN** that scenario is one of the run's browser scenarios

#### Scenario: Test names match exact titles
- **WHEN** a web test names "Word's lookups are listed", written with an escaped apostrophe, and only an API test names "Word's lookups"
- **THEN** "Word's lookups are listed" is a browser scenario, and "Word's lookups" is covered by tests

### Requirement: A change without browser scenarios needs no QA session
When a QA run has no browser scenario, no sign-in, browser or QA explorer session SHALL start. The run SHALL be clean, the work item SHALL await acceptance, and the QA report and the acceptance comment SHALL say that QA had nothing to check in a browser.

#### Scenario: API-only change goes to acceptance without a session
- **WHEN** a change whose 12 scenarios all have API tests only is deployed to `test`
- **THEN** no sign-in and no model session runs, the work item is `awaiting-acceptance`, and the acceptance comment says that QA had nothing to check in a browser and that 12 scenarios are covered by tests

### Requirement: QA runs in batches
Each QA session SHALL be given one batch of the run's checks: at most 10 scenarios, with the scenarios of one requirement in one batch unless it has more than 10. Every batch SHALL have had a session that did not fail before a check left open by one is given again. The checks still open SHALL then be given in new batches, each scenario only on the viewports where it is open.

#### Scenario: Large change is split into batches
- **WHEN** a QA run starts with 33 browser scenarios from requirements of 6, 8, 7, 4 and 8 scenarios
- **THEN** the run has 4 batches of at most 10 scenarios, and the scenarios of each requirement are in one batch

#### Scenario: Small change takes one session
- **WHEN** a QA run has 6 browser scenarios and its first session settles every check
- **THEN** the run ends after that one session

#### Scenario: Open check waits for the other batches
- **WHEN** the first session of a run with 3 batches leaves one scenario unchecked on `mobile`
- **THEN** the second and third sessions are given the other 2 batches, and the fourth is given that scenario on `mobile` only

### Requirement: A QA run keeps what its sessions settled
The worker SHALL merge each session's results into its QA run. A settled check SHALL NOT be given to a later session of the run, except that a `fail` reported on a check that had passed SHALL replace the pass. What a run settled SHALL count for its deployed commit only: a QA run after another deploy SHALL start with every check open.

#### Scenario: Settled checks are not checked again
- **WHEN** a session passes 18 of its 20 checks and leaves 2 open
- **THEN** no later session of the run is given any of those 18, and the run's report shows them as passed

#### Scenario: New deploy checks everything again
- **WHEN** a QA fix round's new head is deployed to `test`
- **THEN** the QA run that follows gives every browser scenario of the change on every viewport, also those that passed before

#### Scenario: Later failure replaces a pass
- **WHEN** one session passes a scenario on `desktop` and a later session of the run reports it `fail` on `desktop`
- **THEN** the run counts that check as failed

### Requirement: A skipped check is tried twice
A check that a session skips SHALL stay open the first time, and the session that is given it again SHALL get the note. When a second session skips it too, it SHALL be settled as not checked in a browser, with its reason and note. Two skips SHALL be settled at once: one as `other-viewport`, when the scenario was checked on the other viewport in the same run, and one as `missing-tool`, when it was not.

#### Scenario: First skip is tried again
- **WHEN** a session skips "API refusal of the table shows its message" as `cannot-arrange`
- **THEN** the check stays open, and the session that is given it next also gets the reason and the note

#### Scenario: Second skip is accepted and named
- **WHEN** a second session skips that check as `cannot-arrange` too, and every other check of the run passed
- **THEN** the run is clean, and the QA report and the acceptance comment name the scenario, its viewport and the reason

#### Scenario: Missing tool is not tried again
- **WHEN** a session skips "Pinch makes the text larger" as `missing-tool` on both viewports
- **THEN** both checks are settled, no later session of the run is given them, and the QA report's cells say that QA has no tool for it

#### Scenario: Missing tool on one viewport only is tried again
- **WHEN** a session passes a scenario on `desktop` and skips it as `missing-tool` on `mobile`
- **THEN** the check on `mobile` stays open

### Requirement: A QA run ends when its checks are settled
A QA run SHALL go on while a check is open and a limit allows another session. A failed check SHALL NOT end it, so that one fix round gets everything QA found. A session that reports all its checks `blocked` SHALL end the run at once. Only an ended run SHALL be posted, classified or sent to acceptance.

#### Scenario: Failure waits for the other batches
- **WHEN** the first session of a run with 3 batches reports one check `fail`
- **THEN** the other 2 batches run before the classifier does, and one fix round gets the failures of all three

#### Scenario: Fully blocked session ends the run
- **WHEN** the second session of a run with 4 batches reports every one of its checks `blocked`
- **THEN** no further session starts, and the classifier runs on the report

### Requirement: The worker derives the QA verdict
The worker SHALL derive the verdict of an ended QA run from its checks and findings. It SHALL be `issues` when a check is `fail` or `blocked`, or a finding is a `blocker` or `major`, also when checks are still open. It SHALL be `clean` when every check is settled and none of that holds. A run with neither SHALL NOT go to acceptance.

#### Scenario: Run with every check settled is clean
- **WHEN** every check of a run is settled, none is `fail` or `blocked`, and its one finding is `minor`
- **THEN** the verdict is `clean`

#### Scenario: Major finding makes the run an issue
- **WHEN** every check of a run passed and one session reported a `major` finding
- **THEN** the verdict is `issues`, and the classifier runs on the report

#### Scenario: Failure counts when a limit ends the run
- **WHEN** a run with one failed check reaches its session limit with 3 checks open
- **THEN** the verdict is `issues`, the classifier runs, and the QA report names the 3 open checks

### Requirement: QA sessions are limited per run
A QA run SHALL have at most as many sessions as it had batches at its start, plus 4. Failed sign-ins SHALL count toward no limit of sessions. When the limit, or a third failed session in a row, ends a run that has no failed check and no `blocker` or `major` finding, the work item SHALL escalate and free `test`. The comment SHALL name every check still open, with its last note.

#### Scenario: Session limit escalates with the open checks
- **WHEN** a run that started with 4 batches has had 8 sessions, 64 of its 66 checks are settled and none failed
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the comment names the 2 open checks by scenario and viewport, each with its last note

#### Scenario: Progress resets the failures in a row
- **WHEN** 2 sessions in a row fail, the next settles a check, and the one after that fails
- **THEN** the work item does not escalate, and another session starts

### Requirement: QA reports of an older format are ignored
A stored QA report or QA input that does not have the current format SHALL be ignored by everything that reads QA runs, and SHALL NOT fail a `/resume`, a QA run, `/status` or an acceptance comment.

#### Scenario: Work item with old QA reports is resumed
- **WHEN** a work item that escalated in `qa`, whose QA attempts hold reports and inputs of the older format, is resumed and deployed to `test`
- **THEN** it goes through Review and the `test` deploy, and a new QA run starts with every check open and the next free attempt number

### Requirement: QA reports are judged check by check
The worker SHALL judge a session's report check by check. A result SHALL settle its check unless it is `unchecked`, a skip that does not count yet, or a `pass` with no note or with a named screenshot that was not uploaded or is not a PNG image. A check the report leaves out, or names twice, SHALL stay open. Only a report that cannot be read, or that names a scenario the session was not given, SHALL be refused as a whole: a failed attempt with the reason `invalid-result`.

#### Scenario: Check left out of a report stays open
- **WHEN** a session given 10 scenarios reports all of them on `desktop` and none on `mobile`
- **THEN** its results on `desktop` count, and the 10 checks on `mobile` stay open

#### Scenario: Pass with a screenshot that is not an image stays open
- **WHEN** a QA report passes two scenarios, and the screenshot it names for one of them is not a PNG image
- **THEN** that one's check stays open with a note that names the screenshot, the other counts, and the file is never published

#### Scenario: Pass without a note stays open
- **WHEN** a QA report marks a scenario `pass` on `desktop` with an empty note
- **THEN** that check stays open, and the rest of the report counts

#### Scenario: Unchecked scenario stays open
- **WHEN** a QA report marks "Same file again adds nothing" `unchecked` on `mobile` and passes its other checks
- **THEN** that check stays open, the others are settled, and no acceptance is asked

#### Scenario: Report on an unknown scenario is refused whole
- **WHEN** a QA report holds a result for a scenario title the session was not given
- **THEN** the QA attempt fails with `invalid-result`, none of its results count, and the next session's evidence names that title

### Requirement: A failed QA session is tried again with evidence
A QA session that fails, including one whose task left no output after the state machine's crash retries, and one that settles no open check and reports no `blocker` or `major` finding, SHALL be a failed attempt. Its batch SHALL be given again with its evidence. After a stop on the turn cap or the budget, the batch SHALL first be split in two. The third failed attempt in a row SHALL end the QA run, and a session in the wrong auth mode SHALL escalate at once.

#### Scenario: Third failed QA session in a row escalates
- **WHEN** three QA attempts in a row of one QA run end with an unreadable report, and the run has no failed check
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the escalation comment names the last failure and the open checks

#### Scenario: Session that settles nothing is a failed attempt
- **WHEN** a QA session's report marks every one of its checks `unchecked`
- **THEN** the QA attempt is recorded as failed, and the next session is given the same batch with that evidence

#### Scenario: QA stopped on its turn cap splits its batch
- **WHEN** the QA explorer stops on its turn cap in a batch of 10 scenarios
- **THEN** the QA attempt fails with `max-turns`, the work item does not escalate, and the next two sessions are given 5 of those scenarios each

#### Scenario: Third turn cap in a row names the limit
- **WHEN** the QA explorer stops on its turn cap in three sessions in a row, and the run has no failed check
- **THEN** the work item escalates, and the comment names the role `qa-explorer`, the limit `maxTurns`, its value and `factory/roles/qa-explorer.yaml`

### Requirement: A sign-in that worked starts the count again
Failed sign-ins SHALL be counted in a row within one QA run. A QA task that got past its sign-in SHALL start the count again, whatever came of its session. One that left no readable outcome SHALL neither add to the count nor start it again. Every QA run SHALL start with a count of 0.

#### Scenario: Session between two failed sign-ins starts the count again
- **WHEN** a QA run's sign-in fails, the next session settles its batch, and the sign-in after that fails
- **THEN** the work item does not escalate, and the next QA attempt is given the same batch as the sign-in that failed last

#### Scenario: Failed session shows that the login works
- **WHEN** a sign-in fails, the next session stops on its turn cap, and the sign-in after that fails
- **THEN** the work item does not escalate, and another QA attempt starts

#### Scenario: Task without an outcome says nothing of the login
- **WHEN** a sign-in fails, the next QA task ends without an outcome, and the sign-in after that fails
- **THEN** the work item is `escalated`, and the comment says that the sign-in failed 2 times in a row

#### Scenario: New QA run forgets the last run's failed sign-in
- **WHEN** a QA run whose last sign-in failed is stopped, the change is deployed again, and the first sign-in of the new run fails
- **THEN** the work item does not escalate, and the sign-in is tried again

### Requirement: A test defect sends the task back to its test author
On `test-defect`, the next build SHALL be the test author's, from the branch head, which holds the task's tests and nothing of the failed patch. Its input SHALL hold the failed checks, the classifier's evidence, the implementer's notes and its patch, and in a fix round the findings too. A failed red gate SHALL retry it, up to 3 attempts, and then escalate. A passed one SHALL be committed as for any test author.

#### Scenario: Test defect goes to the test author
- **WHEN** a task's first implementer attempt fails its green gate and the classifier returns `test-defect`
- **THEN** the test author runs next, from the commit that holds its earlier tests, with the failed checks, the classifier's evidence, the implementer's notes and its patch in its input, and nothing of the patch is on the branch

#### Scenario: Test defect on the last attempt does not escalate
- **WHEN** a task's third implementer attempt fails its green gate and the classifier returns `test-defect` for the first time
- **THEN** the test author runs next, and the work item does not escalate

#### Scenario: Returned task in a fix round keeps its findings
- **WHEN** a task that a review reopened for a `code` finding gets the label `test-defect`
- **THEN** the test author's input holds the review's findings beside what the task was sent back with, and its red gate runs in the fix-round form

### Requirement: The last patch is checked again on the corrected tests
When a returned test author passes, the worker SHALL run only the green gates on the implementer's last patch, applied to the branch head. If they pass, the patch SHALL be committed with the task's tick. If they fail, the failure SHALL be classified and routed as any failed green gate. A patch that does not apply SHALL go to the implementer, without a classifier call. This run SHALL count toward no attempt limit.

#### Scenario: Corrected test passes with the last patch
- **WHEN** a returned test author passes its red gate, and the implementer's last patch passes the green gates on the corrected tests
- **THEN** no implementer session runs after the return, one commit holds the patch and the task's tick on top of the corrected tests, and the task is done

#### Scenario: Last patch that fails again goes to the implementer
- **WHEN** the last patch fails the green gates on the corrected tests and the classifier returns `bug`
- **THEN** an implementer session runs from the corrected tests, with the failed checks and the classifier's evidence in its input, and it may take 3 attempts

#### Scenario: Patch that no longer applies goes to the implementer
- **WHEN** the returned test author adds a stub for a file that the implementer's last patch creates
- **THEN** no classifier runs, nothing of the patch is committed, the failure does not count as `infra`, and an implementer session runs with evidence that the earlier patch does not apply to the corrected tests

#### Scenario: Unchanged tests are checked again
- **WHEN** a returned test author changes no file and its red gate passes
- **THEN** no commit is made, and the green gates run on the implementer's last patch at the branch head

### Requirement: Test returns are limited
A task SHALL go back to its test author for a test defect at most twice, counted since its plan, its last reopening or the last `/resume` that met the work item escalated. A third `test-defect` SHALL escalate the work item. After each return, the attempts of both build roles SHALL count again from 0; `infra` failures and the one `flaky` re-run SHALL NOT.

#### Scenario: Third test defect escalates
- **WHEN** a task that went back to its test author twice gets the label `test-defect` again
- **THEN** the work item is `escalated` with `stopped_in` `build`, no build runs, and the issue gets one comment with the task, the failed checks and the classifier's evidence, which says that the task went back to its test author twice

#### Scenario: Attempts count again after a return
- **WHEN** a task goes back to its test author after two failed implementer attempts, and its last patch then fails with `bug`
- **THEN** the implementer may make three more attempts before the work item escalates

#### Scenario: Resume after a third test defect starts with the test author
- **WHEN** a work item escalated on a third `test-defect` is resumed with `/resume The word count is per book`
- **THEN** the test author runs first, with that text as the owner's guidance and with what the task was last sent back with, and the task may go back twice more

### Requirement: An interrupted return goes on where it stopped
A return SHALL be derived from the ledger and the stored outcomes alone. A repeated step, or a `/resume` after an abort or an escalation, SHALL continue it: with the test author until its corrected tests are committed, and then with the check of the last patch. A task that is planned again or reopened SHALL start without it.

#### Scenario: Aborted check of the last patch runs again
- **WHEN** a work item is aborted while the last patch is checked on corrected tests, and is resumed
- **THEN** the same patch is checked again on the corrected tests, and neither build role runs before it

#### Scenario: Repeated step sends a task back once
- **WHEN** the step that sends a task back fails after it recorded the label and before it wrote the next build, and runs again
- **THEN** the classifier runs once for that failure, the test author's attempt is opened once, and the task has gone back once

#### Scenario: Re-planned task forgets its return
- **WHEN** a task that went back to its test author is planned again after a design flaw
- **THEN** its first build is the test author's, with nothing of the earlier patch, notes or evidence in its input

### Requirement: Owner guidance waits for a session
A build that runs only the gates SHALL NOT take the text of a `/resume`. The text SHALL go to the first build session after it, of either build role.

#### Scenario: Guidance skips a gates-only run
- **WHEN** a work item is resumed with `/resume keep the old column names` while the last patch waits to be checked on corrected tests, and that check then fails with `bug`
- **THEN** the gates-only build's input holds no guidance, and the implementer session after it gets the text

### Requirement: A failure that repeats on the same patch is not flaky
When a gates-only re-run after `flaky` fails, the worker SHALL compare it with the run it re-checks. The failure repeated if a test, a missing scenario or, for a check that lists neither, the check itself failed in both. The worker SHALL record a repeated failure that the classifier labels `flaky` as `bug`, saying what repeated and that it is not load.

#### Scenario: Repeated timeout is not flaky
- **WHEN** a patch's test times out, the classifier returns `flaky`, the gates-only re-run times out in the same test, and the classifier returns `flaky` again
- **THEN** the re-run's attempt is recorded as `bug`, its evidence names the test and says the failure repeated on the same patch and is not load, and the implementer's next input holds that evidence

#### Scenario: Repeated failure can be a test defect
- **WHEN** the gates-only re-run of a patch fails in the same test, and the classifier returns `test-defect`
- **THEN** the task goes back to its test author, with the patch and the notes of the session that was re-checked

#### Scenario: Different failures do not repeat
- **WHEN** a patch fails in one test, and its gates-only re-run fails in another test only
- **THEN** the classifier is not told that the failure repeated

### Requirement: Build escalations quote the implementer's notes
The comment of an escalation on a task SHALL quote the notes of the task's last implementer session, fenced and named as the implementer's, when it left any. When the task went back to its test author, the comment SHALL say how many times.

#### Scenario: Escalation quotes the implementer's notes
- **WHEN** a task's third implementer attempt fails with `bug`, and its notes say that a test's mock is wrong
- **THEN** the escalation comment holds the notes in a fence, named as the implementer's

#### Scenario: Escalation counts the returns
- **WHEN** a task went back to its test author once, and the test author then fails three attempts
- **THEN** the escalation comment says that the task went back to its test author once, and holds the red gate's last output

### Requirement: A design's contracts are checked before they are used
When contract files changed since the design's last passed check, or since there was none, an accepted design's pushed commit SHALL be checked with the `base` gates in the build container, with no role session, before a design reviewer runs or an approval opens. A change whose designs changed no contract file SHALL need no check.

#### Scenario: Contract change is checked before the owner is asked
- **WHEN** a `large` change's architect changes a contract file, and the design is pushed
- **THEN** the `base` gates run on that commit, and the design approval opens only once they passed

#### Scenario: Contract change is checked before the design reviewer
- **WHEN** a `medium` change's architect changes a contract file, and the `base` gates pass on the design's commit
- **THEN** the design reviewer runs after them, and no second architect attempt is opened

#### Scenario: Design without contract changes is not checked
- **WHEN** the architect changes only `design.md`
- **THEN** no build container runs, and the design goes on to its reviewer or approval

#### Scenario: Design after a failed check is checked again
- **WHEN** a design's check failed, and the architect's next attempt changes only `design.md`
- **THEN** the `base` gates run on the new commit before any reviewer runs or approval opens

#### Scenario: Design summary shows the architect's result
- **WHEN** a `large` change's design passes its check and its approval opens
- **THEN** the design summary holds the architect's result, not the check's

### Requirement: The design check excuses only tests the factory committed
Design SHALL give the check the scenario titles of tasks that are not done and whose test author's tests are on the branch, tasks of a replaced plan included, less those of done tasks. Before any test author's tests are committed, the list SHALL be empty.

#### Scenario: First design may break no existing test
- **WHEN** a change's first design is checked, and its delta specs repeat a scenario that an existing test names
- **THEN** the check's input tolerates no scenario

#### Scenario: Returned design tolerates the committed tests of an unfinished task
- **WHEN** the build goes back to Design with task 1.1 done and only the tests of task 1.2 committed
- **THEN** the check's input tolerates the scenarios of task 1.2, and none of task 1.1 or 1.3

### Requirement: Design attempts record what was pushed and checked
Which contract files a design changed SHALL be read from git, not from the architect's result. An architect attempt SHALL be recorded as succeeded only after its commit is pushed. The check SHALL be recorded in the ledger as an attempt of its own, with the commit it checked and its gates result.

#### Scenario: Changed contracts are read from git
- **WHEN** the architect changes a contract file and its result lists no contracts
- **THEN** the stored result names that file, and the design is checked

### Requirement: The design check is found by its issue
Design SHALL write a pointer to the check's input under a key derived from the issue number, and the design check SHALL be started with the issue number, since a new execution has no change id before Plan.

#### Scenario: Design check starts in a new execution
- **WHEN** Design asks for a check in an execution where Plan has not run
- **THEN** the state machine starts the build task with `build --issue <n> --design`, and the build reads the check's input through the pointer

### Requirement: A failed design check goes back to the architect
When the design's check fails, the architect's next attempt SHALL have the failed checks in its prompt, as untrusted evidence, and the failure SHALL count as one of Design's 3 architect attempts. The third SHALL escalate with the failed checks. No reviewer SHALL run and no approval SHALL open for a design that failed.

#### Scenario: Architect gets the failed check
- **WHEN** a design makes a new contract field required, and typecheck fails on its commit
- **THEN** the architect's next attempt has the typecheck error in its prompt, and no approval was opened

#### Scenario: Third failed design check escalates
- **WHEN** the check fails on the third architect attempt's design
- **THEN** the work item is `escalated`, and the comment names the failed checks and quotes their output

### Requirement: A failed check keeps the owner's revision open
An owner's `/revise` of a design SHALL count as answered only by an architect attempt that succeeded after it and whose design passed its check, or needed none. Until then each architect attempt SHALL be a revision: it gets the stage's `/revise` comments and answered questions beside the failed checks, its result SHALL say what changed since the version the owner read, and its attempts are counted from that `/revise`.

#### Scenario: Failed check of a revised design keeps the owner's feedback
- **WHEN** the owner sends a `large` design back with `/revise`, and the revised design fails its check
- **THEN** the architect's next attempt has both the `/revise` text and the failed checks in its prompt, an attempt without `whatChanged` fails, and only attempts since that `/revise` count toward the 3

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

#### Scenario: Contract turned into a symlink is refused
- **WHEN** the implementer of a task that finishes `I1` replaces that contract file with a symlink
- **THEN** nothing is committed, and the attempt is recorded as failed with reason `diff-check`, naming that file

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
When a work item stopped in `build` is resumed with no task done, and its designs changed contract files with no passed check since, the execution SHALL enter Design and check that design first. The check SHALL NOT use up the `/resume` text, which SHALL go to the next role that runs. If the check passes, the work item SHALL go on without a new approval of that design. A design with a pending design flaw SHALL go to the architect with the flaw instead, and only the new design is checked.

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

### Requirement: Build retries carry the earlier failures
The input of a retried test author or implementer session SHALL hold the evidence of the role's last failed attempt in full, and beside it the evidence of up to 3 failed attempts before that one, oldest first, each cut to its first 4 KB. A `/resume` SHALL keep them. An escalation comment SHALL still quote only the last failure.

#### Scenario: Third attempt sees both failures
- **WHEN** a task's test author fails its red gate, and then its diff check
- **THEN** its third attempt's input holds the diff check's evidence as the last failure and the red gate's as an earlier one

#### Scenario: Resumed test author sees every failure
- **WHEN** a work item escalated on its test author's third attempt is resumed
- **THEN** the next test author's input holds all three failures and the owner's guidance

#### Scenario: Escalation quotes only the last failure
- **WHEN** a task's test author fails its red gate, its diff check and its red gate again
- **THEN** the escalation comment holds the last red gate's output, and not the diff check's evidence

### Requirement: Settled failures are not passed on
The earlier failures in a build input SHALL be the role's own, since its last success, since the task last went back to its test author, and since the task was last planned or reopened. An `infra` failure, and a `flaky` one whose gates run again, SHALL NOT be among them.

#### Scenario: Settled failures are left out
- **WHEN** a task's test author fails once and then passes, and its implementer then fails for the first time
- **THEN** the implementer's next input holds its own failure, and no earlier one

### Requirement: A returned task names the tests that passed already
When a task goes back to its test author, the input SHALL hold the tests that the red gate had accepted as passing already in the test author's last passed attempt, by file, scenario and name, and an empty list when there were none.

#### Scenario: Returned test author's input names the accepted tests
- **WHEN** a task whose red gate accepted one test as passing already is sent back with `test-defect`
- **THEN** the test author's input names that test's file, scenario and name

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

### Requirement: The acceptance comment warns of a missing tool
When QA checked a browser scenario on no viewport and skipped it as `missing-tool` on at least one, the acceptance comment SHALL say, above how to answer, how many such scenarios there are and that no browser tried them. It SHALL say that the owner can try them by hand before `/approve`, or send `/abort`, give QA the tool, deploy the factory and send `/resume`, which starts a new QA run.

#### Scenario: Acceptance comment warns of untried swipes
- **WHEN** a clean QA run skipped 15 scenarios as `missing-tool` on both viewports and checked the others
- **THEN** the acceptance comment names the 15 as not checked because QA has no tool for them, and warns above how to answer that no browser tried 15 scenarios, with both ways to go on

#### Scenario: Acceptance comment without a missing tool has no warning
- **WHEN** a clean QA run's only skips are `missing-file` and `cannot-arrange`
- **THEN** the acceptance comment names them as before and holds no warning of a missing tool
