# 0002 Orchestration

Status: accepted (2026-10-27); amended 2026-11-06 (every state a worker task), 2026-11-13 (the build loop), 2026-11-20 (owner commands), 2026-11-20 (the owner's decision at an approval), 2026-11-26 (resuming and stopping executions), 2026-11-28 (Review), 2026-12-06 (the test deploy) and 2026-12-07 (QA)

## Context

The factory is a deterministic program that calls agents for judgement work (brief, section 2). One work item can run for hours or days. It waits for human approvals, retries failed tasks with evidence and loops over the tasks of a plan. Its state must survive crashes and be replayable. The owner wants to learn durable orchestration.

## Decision

- AWS Step Functions Standard workflows, one execution per work item, defined in CDK.
- JSONata as the query language for all states.
- Agent roles run as ECS Fargate tasks from one `factory-worker` image, called with the `.sync` (`RUN_JOB`) integration, so the state waits for the task to finish.
- Human approvals use `WAIT_FOR_TASK_TOKEN`. A Lambda stores the token in the ledger, and a `/approve` comment command resumes the execution with it. Amended 2026-11-06: a worker task stores the token, and `/approve` resumes the execution through a worker task (see below).
- The per-task build loop is a Map state. It runs sequentially at first; independent tasks may run in parallel later.
- States pass small JSON pointers (work-item id, attempt id, S3 keys). Artifacts never travel in the state payload, which is limited to 256 KB.
- Retries, budgets and failure routing are expressed in the state machine and in deterministic handlers, never by an agent.
- M1 runs the same handlers locally from a CLI (`pnpm factory run`) without Step Functions. So the handlers are plain async functions with no AWS-specific control flow, and the state machine only sequences them.

## Alternatives

- Temporal: richer replay semantics and local development, but an extra service to run and pay for. Step Functions is serverless and fits the AWS-only, small-budget setup.
- A home-made queue plus a state table: cheap, but it would rebuild timers, retries and token waits by hand.
- Express workflows: their 5-minute limit rules them out for approvals.

## Consequences

- Execution history gives a free audit trail. The ledger remains the source for cost and metrics.
- Standard workflow pricing is per state transition, which is negligible at this volume.
- The local runner and the cloud state machine must stay in step. Shared handlers keep the drift small.

## Amendment 2026-11-06: every state runs as a worker task

Only the worker touches the ledger (ADR 0003, amendment of 2026-11-06), so no Lambda can store a task token or read one back. In M2 (add-cloud-proposal-run):
- Every state, including the quick ones, is a `factory-worker` Fargate task from the one image: `intake`, `proposal`, `await-approval`, `approved` and `escalate`. Each costs about a minute of task start-up and a fraction of a cent, which nothing in M2 minds.
- Proposal approval is an `ecs:runTask.waitForTaskToken` state. It passes the task token to the worker as the environment override `FACTORY_TASK_TOKEN`. The worker stores the token as an open approval in the ledger before it posts the summary comment, so the owner cannot reply before the token exists. Any error the worker catches is reported with `SendTaskFailure`. Step Functions does not watch the task, so a worker that dies silently leaves the execution paused; M2 has no timeout on the state.
- The webhook Lambda runs outside the VPC and has no ledger access. For the owner's `/approve` it starts one worker task, `approve --issue <n> --by <login>`. That task closes the open approval and calls `SendTaskSuccess` with its token. If the call fails, it reopens the approval and says so on the issue, so the owner can try again.
- States pass only the issue number, exit codes and, for approval, the task token. The worker reports by exit code, and the state machine routes on it. A `.sync` task that exits non-zero fails the state with `States.TaskFailed` and the ECS task description in `Cause`, so the exit code is read from there (measured in task 3.1).
- Infrastructure failures are retried in the state machine, twice, after 30 and 90 seconds. Then an `escalate` task marks the work item and comments with a fixed reason code.

## Amendment 2026-11-13: the build loop

M3 (add-build-loop) runs the work item past Proposal approval to a pull request. The amendment of 2026-11-06 still holds; what it adds:
- **Routes after Approved,** on the change's `x-complexity`, by exit code: `approved` exits 10 for `small` (straight to Plan) and 0 otherwise (to Design). `design` runs the architect and, for `medium`, the design reviewer in the same task. It exits 0 (to Plan), 11 for `large` (to AwaitDesignApproval, the same token wait and `/approve` as the proposal's, with `--kind design`) or 3.
- **Plan returns the tasks through its task token.** An inline Map needs its items in the execution, and a `.sync` task returns only the ECS task description. So Plan is an `ecs:runTask.waitForTaskToken` state with a two-hour timeout. The worker calls `SendTaskSuccess` with `{ exitCode, changeId, tasks }`, which the state machine keeps as the variables `$changeId` and `$tasks`. A Distributed Map reading from S3 would also work, but it adds child executions for a list of about five items.
- **The build loop is an inline Map over `$tasks`, with `MaxConcurrency: 1`.** Per task, a `step --task <id>` worker task decides the next move from the ledger every time, so a retried or repeated step is safe. It exits 0 (done), 20 (build), 21 (build after a 60-second wait), 13 (design flaw) or 3 (escalated). The alternative, one state per role and outcome, would double the states and the start-ups.
- **The build task is a second kind of task:** `factory-build build --change <id> --task <id>`, from its own task definition (ADR 0011). It reads its role and input from the task's `next.json` in the artifact store (ADR 0003, amendment of 2026-11-13). A crashed build is retried twice after 30 and 90 seconds, then `step` records the missing outcome as `no-outcome`.
- **Failures leave the Map as errors.** A step's design flaw ends the item with `DesignFlaw`, which the Map catches into Design, so the change is designed and planned again; the worker escalates a third flaw. An escalated step ends it with `WorkItemEscalated`, caught into Escalated. A step that crashes past its retries or refuses its input ends it with `WorkerFailed` or `WorkerRefused`, caught into Escalate with that reason. Retries inside the Map count in a variable of their own, `$itemTries`, since a Map's states may not assign a variable of the outer scope.
- **States pass only pointers:** the issue number, the change id, task ids, exit codes and task tokens. The change id names the work item's branch and store prefix and holds no artifact, so it is a pointer like the issue number.
- After the Map, `open-pr` opens the pull request and the execution succeeds. The pull request waits for the owner; nothing in the state machine merges.

## Amendment 2026-11-20: owner commands resume executions through the `command` task

M3.5 (add-owner-commands, ADR 0015) replaces the `approve` worker task:
- **The webhook starts `factory-worker command --issue <n> --comment <comment id>`** for every owner command, `/approve` included. It passes the comment's id only, and still has no ledger and no GitHub token. Its role is unchanged: start this state machine, run the worker family, pass the worker's roles, read the webhook secret.
- **`/approve` resumes the execution from the `command` task,** with the open approval's token, as `approve` did: the approval is closed, `SendTaskSuccess` is called, and the approval is reopened if that fails. The task decides under a lock on the work item's ledger row, so two approvals at once send the token once.
- **The state machine does not change.** An execution paused in AwaitApproval or AwaitDesignApproval names no `approve` task, so one paused across the deploy is approved through `command` afterwards.
- The later M3.5 changes add `/revise` (a decision through the same token) and `/abort` and `/resume` (stopping and starting executions from the `command` task).

## Amendment 2026-11-20: the owner's decision at an approval

M3.5 (add-approval-feedback, ADR 0015 amendment of 2026-11-20) lets the owner send a proposal or a `large` design back to its author:
- **A Choice after each approval wait.** AwaitApproval resumes with `{ "decision": "approve" }` or `{ "decision": "revise" }` from the `command` task, and keeps only `{ decision }` as its output. ApprovalDecision then routes `revise` back to Proposal and anything else to Approved; DesignApprovalDecision routes `revise` back to Design and anything else to Plan. Going back resets `tries`, so the revised state starts with its crash retries unused.
- **The history carries the decision only.** The output is computed as one of the two fixed words, whatever else a resumed task's output holds, so the owner's comment never enters the execution; it is in the ledger.
- **A revision loops in the same execution.** Proposal (Design) runs again, then a new approval wait with a new token. Approved routes on the change's `x-complexity` as the revised proposal has it.
- **Questions are answered outside the state machine.** `/question` runs its read-only session in the `command` task and leaves the paused execution and its token untouched. It gets no Step Functions retry; a crashed answer is a failed attempt, and the owner asks again.
- Step Functions keeps an execution on the definition it started with, so an execution paused at an approval across the deploy has no Choice: a `/revise` to it would go on to Approved, which refuses a work item in `proposal`. Deploy with no execution paused at an approval, or approve those first.

## Amendment 2026-11-26: resuming and stopping executions

M3.5 (add-work-item-resume, ADR 0016):
- **A Choice at the start.** Start goes to StartChoice, which sends an execution whose input has `resume: true` (one a `/resume` started) to Adopt, and every other one to Intake as before.
- **Adopt** is `factory-worker intake --issue <n> --resume --execution <arn>`, a `waitForTaskToken` task like Plan, since BuildTasks needs a change id and task ids, which a `.sync` task cannot return. It answers `{ exitCode, entry, changeId, tasks }` and assigns `$changeId` and `$tasks`. Its output keeps the exit code and the entry, computed as one of the seven fixed words or null, so the history never holds anything else. AdoptExit sends exit 4 to Ended, exit 0 to the entry's state (Proposal, AwaitApproval, Approved, Design, AwaitDesignApproval, Plan or BuildTasks), and anything else, or a failed Adopt, to Escalate.
- **The worker stops and starts executions.** The `command` task stops the work item's execution for `/abort` or a closed issue, then the execution's latest open ECS task, which Step Functions leaves running for a `waitForTaskToken` state. For `/resume` it starts a new execution of this state machine (`FACTORY_STATE_MACHINE_ARN`). The worker's role allows these on this state machine, its executions and the factory cluster's tasks only.
- **The webhook routes `issues.closed`** to `command --issue <n> --closed`, a worker task like any command's; it still has no ledger and no GitHub token.
- Step Functions keeps an execution on the definition it started with: executions started before this deploy have no StartChoice and can only be aborted. A resumed execution always runs the latest definition.

## Amendment 2026-11-28: Review after the build loop

M4 (add-reviewer, ADR 0017):
- **BuildTasks goes to Review,** a `waitForTaskToken` worker task (`factory-worker review --issue <n>`) with a one-hour timeout, like Plan, since a fix round needs the reopened task ids in the execution. The worker calls `SendTaskSuccess` with `{ exitCode, tasks }`. Review assigns `$tasks` from its answer only on exit 14, and keeps only `{ exitCode }` as its output.
- **ReviewExit** sends exit 0 to OpenPullRequest, 14 (a fix round, `WORKER_EXIT.fixRound`) back to BuildTasks with the reopened tasks, 13 (a design flaw in the review) to Design with its retries unused, 3 to Escalated, and anything else, or a failed Review, to Escalate.
- **AdoptExit gains `review`,** which enters Review, for a work item resumed in `reviewing`. One resumed after a review escalation enters BuildTasks with the reopened tasks.
- OpenPullRequest runs after Review only. No new task definition, IAM or image: Review runs the worker's task definition.
- Executions started before this deploy keep the old definition and go from BuildTasks to OpenPullRequest, which now refuses a work item that was never reviewed. Deploy with no execution in the build loop, or resume those afterwards.

## Amendment 2026-12-06: the test deploy after the pull request

M4 (add-test-deploy, ADR 0018) deploys each reviewed change to the target's `test` environment:
- **OpenPullRequest goes to AcquireTest,** a `waitForTaskToken` worker task (`acquire-test --issue <n>`) with no timeout. It queues the work item for `test` with its token, in the ledger; the token is answered at once if `test` is free, or later by whoever frees it. Waiting costs nothing: no task runs. Its output is `{}`, so nothing it was answered with reaches the history.
- **PrepareTest** (`prepare-test`, a worker task) merges the reviewed head into the default branch and force-pushes `test`. It exits 0, or 3 when it escalated (the head was not the reviewed one, or the merge conflicts).
- **SynthTest and DeployTest** are two more kinds of task, each with its own task definition: the synth task (the target's build image with the entry point `synth-main.ts`, 30-minute timeout) and the deployer task (the worker image's `deployer` stage, 90-minute timeout). Their command is `--change <id>`, and they read the rest from `deploys/<change-id>/next.json` (ADR 0003). Like a build, each exits 0 once it wrote its outcome; a crash or a timeout is retried twice after 30 and 90 seconds, then the next state follows and CheckTest records the missing outcome as `no-outcome`.
- **CheckTest** (`check-test`, a worker task) reads both outcomes and runs the smoke check. It exits 0 (deployed: Done), 22 (`WORKER_EXIT.deployAfterWait`, an infrastructure failure: WaitDeploy, 60 seconds, then PrepareTest again with the retries unused) or 3 (escalated).
- **Done** now means the pull request is open and the change runs on `test`. The work item is `pr-open` again and keeps `test` until its issue closes.
- **The `escalate` task frees `test`,** so a crash past its retries in any deploy state releases the environment.
- States still pass only pointers: the issue number, the change id, exit codes and task tokens. The deploy's number, commit and log stay in the artifact store and the ledger.
- Executions started before this deploy keep the old definition and end at Done after OpenPullRequest, undeployed.

## Amendment 2026-12-07: QA after the test deploy (add-qa-explorer)

- **CheckTest's exit 0 goes to QA,** not Done. QA is one more kind of task with its own task definition: the worker image's `qa` stage (ADR 0019), a 60-minute timeout. Its command is `--change <id>`, and it reads the rest from `qa/<change-id>/next.json` (ADR 0003). Like a build, it exits 0 once it wrote its outcome; a crash or a timeout is retried twice after 30 and 90 seconds, then CheckQA records the missing outcome as `no-outcome`.
- **CheckQA** (`check-qa --issue <n>`) is a `waitForTaskToken` worker task with a one-hour timeout, as Review is, since a fix round answers task ids: `{ exitCode, tasks }`. It routes on:
  - 0, a clean report: Done. The work item is `pr-open` and keeps `test`.
  - 23 (`WORKER_EXIT.qaRetry`), a failed QA attempt or a first failed sign-in: QA again, on the next attempt's input, with the retries unused.
  - 14, a report labelled `bug`: BuildTasks on the reopened tasks, then Review, OpenPullRequest (which reuses the pull request) and AcquireTest, which the holder of `test` passes at once.
  - 22, a report labelled `infra`, the first in its round: WaitDeploy, then PrepareTest.
  - 3, escalated, with `test` freed: Escalated. Any other answer or a failure of the task: Escalate, with no retry.
- **Done** now means the change passed QA on `test` as well.
- States still pass only pointers: the issue number, the change id, task ids, exit codes and task tokens. The QA report, its findings and screenshots stay in the artifact store and the ledger; CheckQA's output keeps only `exitCode`, and its tasks only on exit 14.
- Executions started before this deploy keep the old definition and end at Done after CheckTest, without QA.

## Amendment 2026-12-12: acceptance and release (add-acceptance-release)

- **CheckQA's exit 0 goes to AwaitAcceptance,** not Done, which is gone. AwaitAcceptance (`await-acceptance --issue <n>`) is a `waitForTaskToken` worker task with no timeout, like the other approvals (an approval of kind `acceptance`, ADR 0020). Its output is `{ decision }`, `approve` or `revise`, whatever the worker sent. AcceptanceDecision routes on it: `revise` to Triage with the retries unused, anything else to Archive. A merge by hand at acceptance answers `approve`.
- **Triage** (`triage --issue <n>`) is a `waitForTaskToken` worker task with a one-hour timeout, as Review is, and answers `{ exitCode, tasks }`. 14 goes to BuildTasks on the reopened tasks, then Review, OpenPullRequest, AcquireTest (which the holder of `test` passes at once), the test deploy, QA and AwaitAcceptance again. 3 goes to Escalated. Any other answer, or a failure of the task, goes to Escalate with no retry.
- **Release** is a chain of worker states, each with the usual crash retries and Escalate:
  - Archive: 0 to Merge.
  - Merge: 0 to PrepareProd, and 24 (`WORKER_EXIT.mergeAfterWait`, new) to WaitMerge, a 60-second Wait, then Merge again with the retries unused.
  - PrepareProd: 0 to SynthProd.
  - SynthProd and DeployProd: the synth and deployer task definitions, with the same command (`--change <id>`), timeouts and crash retries as SynthTest and DeployTest. They read `next.json`, whose deploy input names `environment: prod`.
  - CheckProd: 0 to Released, a Succeed state.
  - 3 from any of them goes to Escalated. CheckProd has no exit 22 route: a failed production deploy is never deployed again by the execution.
- **AcquireRelease** is a second state on AcquireTest's worker command (`acquire-test --issue <n>`), which accepts a `releasing` work item and deploys nothing to `test`. It is a `waitForTaskToken` task with no timeout, then Archive. It is reached only from Adopt's new entry `release`. Adopt's other new entry, `acceptance`, goes to Review.
- **A merge by hand outside acceptance** starts a resumed execution (`{ issueNumber, resume: true }`) named `issue-<n>-release-<pr>`, which the `command` task starts after stopping a running one. A pull request closed unmerged has no route: the `command` task stops the execution, as `/abort` does.
- States still pass only pointers. The owner's acceptance comment, the reviewer's mapping, the merge commit and the production deploy's log stay in the ledger, the forge and the artifact store.
- Executions started before this deploy keep the old definition and end at Done after CheckQA, with the work item `pr-open` and holding `test`. Merging such a pull request starts a release execution on the new definition, as any merge by hand outside acceptance does.
