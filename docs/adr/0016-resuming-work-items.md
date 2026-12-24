# 0016 Resuming work items

Status: accepted (2026-11-26; owner decisions of 2026-11-15, `docs/m3.5-owner-commands.md` sections 7, 9 and 12, and of 2026-11-22 after the stop spike; add-work-item-resume); amended 2026-11-28 (resuming in and after Review), 2026-12-06 (resuming at and after the test deploy), 2026-12-07 (resuming in and after QA), 2026-12-12 (at acceptance and in Release) and 2026-12-21 (a task sent back to its test author)

## Context

Until M3.5 a work item whose execution was stopped or failed could not go on. Relabelling its issue started an execution whose Intake answered `duplicate`, so the only way on was a new issue that repeated Intake, Proposal, the approval, Design and Plan (M3's exit run, #11). The owner also could not stop a work item from the issue (`docs/m3.5-owner-commands.md`, section 1).

A Step Functions execution cannot be restarted where it stopped, and Step Functions does not stop a `waitForTaskToken` ECS task with its execution (the stop spike of 2026-11-22, `add-work-item-resume` design, "Spike result").

## Decision

- **`/resume` continues, relabelling starts.** Only the owner's `/resume [guidance]` continues a work item, when its execution has ended (`aborted`, `escalated`, or stopped or failed outside the factory), its issue is open and its pull request is not. Relabelling still ends in a `duplicate` Intake, which now comments once that `/resume` continues the work item.
- **A new execution per resume, and Intake adopts the work item.** The `command` task starts `issue-<n>-resume-<comment id>` with input `{ issueNumber, resume: true }`; a name taken already (a redelivery) counts as started. A Choice at the start of the state machine sends it to Adopt (`intake --resume`), a `waitForTaskToken` task like Plan, which stores the new execution's ARN and answers `{ exitCode, entry, changeId, tasks }`. The new ARN is stored by Adopt, not by the command, so a start that never ran leaves the old ARN and `/resume` can be sent again.
- **Entry from the work item's state, or `stopped_in`.** An aborted or escalated work item records the state it stopped in. The entries: `intake` and `proposal` → Proposal; `awaiting-proposal-approval` → AwaitApproval, with a new token and the summary posted again; `proposal-approved` → Approved; `design` and `design-review` → Design; `awaiting-design-approval` → AwaitDesignApproval; `plan` → Plan; `build` → BuildTasks with the unfinished tasks from the ledger. Every entry state accepts a work item in its own state. Nothing already approved is asked for again, and no finished task is built again. A `pr-open` work item, or one with no entry (escalated before this change, with no `stopped_in`), answers exit 4 and the execution ends. Adopt also closes, as `aborted`, any attempt or approval a dead execution left open.
- **`/abort` pauses.** While the work item runs, the `command` task, under the work item's lock, stops its execution (`StopExecution`, error `factory.Aborted`, a fixed cause naming the comment id, never its text). Then it stops the execution's latest submitted ECS task that no later task event closed (`ecs:StopTask`), since a `waitForTaskToken` task such as Plan runs on otherwise. For a `.sync` task that repeats Step Functions' own StopTask, which is harmless. It closes the open attempts and the open approval `aborted`, and makes the work item `aborted`. A failed StopTask is logged and the abort goes on. An `/abort` on an execution that had already ended still marks the work item `aborted`, so `/status` never shows a running state that nothing runs.
- **Closing the issue is the final stop.** `issues.closed` runs `command --issue <n> --closed`, which aborts a running work item as `/abort` does and comments once. It records no command. `/resume` on a closed issue is refused; reopening the issue makes it work again, and reopening alone starts nothing.
- **Aborted attempts never count; an escalated resume resets retries.** An attempt closed `aborted` counts toward no retry limit. A `/resume` that met the work item `escalated` gives its escalated state a fresh set of retries, counted from the `/resume`, and resets the design-flaw count. A `/resume` of an aborted work item resets nothing: the failed attempts before the abort still count, so an abort cannot be used to retry for free.
- **The `/resume` text reaches the next role, once.** The first role that runs after the resume gets it, fenced as the owner's feedback. A build role gets it through `BuildInput.ownerGuidance` in the artifact store, never in the execution. The attempt names the comment it was given.
- **Compare-and-set state updates.** Every state update applies only from the state its writer read, and is refused otherwise. A stopped worker runs on until SIGKILL, about 30 s after the stop (the spike), and its late write must not undo an abort.
- **Local work items** have no execution: their `/abort` and `/resume` are answered with `pnpm factory run`.
- **IAM.** The worker may `states:StartExecution` on its state machine only, `states:StopExecution`, `states:DescribeExecution` and `states:GetExecutionHistory` on that state machine's executions only, and `ecs:StopTask` on the factory cluster's tasks. IAM cannot narrow StopTask to one execution's task, so the code stops only the task ARN it read from that execution's history.

### The stop spike (2026-11-22)

On a throwaway state machine with the stack's boundary-check task definitions, each execution stopped 60 s after its task was running:

| Case | SIGTERM | Task `STOPPED` | Stop code |
| --- | --- | --- | --- |
| `.sync` worker task | +1.8 s | +66.7 s | `UserInitiated` (Step Functions' own StopTask, about 1 s after StopExecution) |
| `.sync` build task in a Map | +2.5 s | +67.9 s | the same |
| `waitForTaskToken` worker task | none | still running after 180 s | stopped by hand with `ecs stop-task` |

The container gets SIGTERM, then SIGKILL after the default 30 s stop timeout (exit 137). The entry points install no SIGTERM handler, so a task runs on until SIGKILL. Hence the abort's own StopTask, and compare-and-set.

## Alternatives

| Option | For | Against |
| --- | --- | --- |
| **New execution per resume, Intake adopts (chosen)** | Step Functions keeps one definition per execution; the ledger already knows where the work item is; every entry state is idempotent already, or nearly | Each entry state must accept its own state; a resumed execution's history starts from Adopt |
| Redrive the stopped execution | No new execution; the history stays in one place | Only within 14 days; it restarts the state that stopped on the definition the execution started with, so a fix deployed meanwhile is not used, and it cannot enter where the ledger says the work item is (after a design flaw, say) |
| Resume by relabelling | No new command | Relabelling is how a work item starts; a redelivered `labeled` would resume a work item the owner aborted |
| Plan polling for an abort, instead of StopTask | No ECS permission | More moving parts, and covers only the states that poll; Adopt and any later token task would need it too |
| Accepting that Plan runs on after an abort | Nothing to build | The planner could commit and spend budget after the owner said stop |

## Consequences

- A resumed work item has more than one execution; its ledger row names the latest. The execution history of one work item is split across them.
- Executions started before this change's deploy have no start Choice. They can still be aborted; only new executions can be resumed into.
- The worker may stop any task in the factory's cluster, not only its own execution's. The code stops only the task named in that execution's history.
- A stopped build task's late outcome is ignored: its attempt is closed `aborted`, and a resumed Step writes a new build. A stopped worker's last commit, if any, stays on the branch, and the next role starts from the branch head.
- After an escalated resume, the proposal author, architect and planner get the owner's guidance but not the last failed attempt's evidence: the ledger keeps their failure reasons, not their evidence. Build roles get both.

## Amendment 2026-11-28: resuming in and after Review

M4 (add-reviewer, ADR 0017):
- **A new entry, `review`.** A work item stopped in `reviewing` (aborted, or escalated because the reviewer stopped on a limit or crashed) resumes at Review. Adopt closes the open reviewer attempt `aborted`, as any open attempt, and the reviewer runs again; no task is rebuilt.
- **After a review escalation, a fix round.** A work item escalated on a `changes-requested` review (labelled `spec-ambiguity`, or over the round limit) resumes as a fix round on that review's findings. Adopt first reopens that review's tasks (an untick commit and pending rows, repeat-safe), then sets `review_rounds` to 0 and moves the work item to `build`, entering BuildTasks with the reopened tasks. The `/resume` text reaches the first build role, as for any resume. In the cloud, Adopt clones the repository for this only.
- **That `/resume` needs text.** A `/resume` without guidance of such a work item is refused, with a reply asking what the builders should change; nothing starts.
- `reviewing` is a running state: commands that need the owner's turn get the busy reply, `/abort` stops it, and `/resume` answers "running".

## Amendment 2026-12-06: resuming at and after the test deploy (add-test-deploy)

M4's test deploy (ADR 0018) adds `awaiting-test` and `deploying-test`, and a work item that holds `test` while `pr-open`:
- **Every stop frees `test`.** `/abort`, a closed issue and an escalation (from CheckTest, PrepareTest or the `escalate` task after a crash) free `test` if the work item holds it, handing it to the next in the queue, or take the work item off the queue. `/abort` and a closed issue do it under the work item's row lock, in the same transaction as the abort.
- **`/abort` of a `pr-open` holder.** It frees `test` and makes the work item `aborted` with `stopped_in` = `pr-open`; its execution has ended, so nothing else is stopped, and the pull request stays open. A `pr-open` work item without `test` still answers that nothing runs.
- **A closed issue of a `pr-open` holder,** as a merge closes it, only frees `test`, with one comment, and the work item stays `pr-open`: a merged work item is not `aborted`. A closed issue of a work item that waits or deploys stops it as before, so a change merged by hand while it waits is `aborted`.
- **Adopt enters Review** for `awaiting-test`, `deploying-test`, and `pr-open` as `stopped_in` only, with the work item `reviewing`. Review reuses an approving review of an unchanged head, so after an abort no reviewer runs; after an escalation, the resume restarts Review's attempts, so the reviewer reads the head once more, and the `/resume` text reaches it. Then OpenPullRequest reuses the open pull request, and AcquireTest queues the work item for `test` like any other. A deploy fix the owner pushed is reviewed before it is deployed.
- **A live `pr-open` work item** still refuses `/resume`, as before.

Consequences:
- A work item can stay `pr-open` and hold `test` for days; the issues waiting behind it name it, and `/status` shows the holder and the queue.
- An abort leaves the `test` environment as the last deploy left it; nothing is deployed to undo it.

## Amendment 2026-12-07: resuming in and after QA (add-qa-explorer)

- **In QA, Review again.** Adopt maps `qa` to the entry `review`, as it maps `deploying-test`: a work item aborted in QA, or escalated there on a failed sign-in, a QA limit, three failed QA attempts or a second `infra` label, goes through Review, which reuses the approval of an unchanged head, then OpenPullRequest, which reuses the open pull request, then AcquireTest, the test deploy and QA. Its `/resume` needs no text.
- **On a QA report, a fix round.** A work item escalated on an accepted QA report, labelled `design-flaw` or `spec-ambiguity` or labelled `bug` over the QA round limit (`qaEscalation`, the twin of `reviewEscalation`), resumes as a fix round on that report: Adopt reopens the report's tasks first, in one commit with the trailer `Factory-QA: <attempt id>`, and enters BuildTasks with them. The first build role of each gets the `/resume` text and the report's findings for it. Its `/resume` needs text, and one without is refused, saying so.
- **Fresh counts.** Every resume of an escalated work item starts its QA round count (`work_items.qa_rounds`) again from 0, as it starts the design-flaw count; QA attempts and rounds before it count toward no limit.
- **`test` is not held across a stop.** A stopped work item has freed `test` (aborted or escalated), so a resumed one waits for it again in AcquireTest like any other.

## Amendment 2026-12-12: resuming at acceptance and in Release (add-acceptance-release)

- **At acceptance:** a work item stopped in `awaiting-acceptance` enters `acceptance`, which routes to Review. `test` was freed when it stopped, so it queues, is deployed and runs QA again before acceptance is asked again. Review reuses its approval of an unchanged head. Adopt closes the dead acceptance approval `aborted`.
- **In Release:** a work item stopped in `releasing` enters `release`, which goes to AcquireRelease. That is AcquireTest's worker state, run for a `releasing` work item: it waits for `test`, the release lock, keeps its state, and deploys nothing to `test`. Each Release state then skips what is done: Archive finds the archive commit, Merge finds the pull request merged, and CheckProd finds a passed production deploy. A failed production deploy is deployed again.
- **An owner push in Release is reviewed first.** For a work item stopped in `releasing` whose pull request is open, Adopt reads the head (`pushedAfterAcceptance`, from a fresh clone). If it is neither the accepted commit nor that commit's archive commit, the work item enters Review instead.
- **A merged pull request enters Release from any state** (decision 5 of `add-acceptance-release`), ahead of the review and QA fix-round exceptions. The `command` task starts the execution for a merge by hand, named `issue-<n>-release-<pr>`. `/resume` starts one too for a work item stopped after its merge, even on a closed issue, since a merge closes it.
- **`released` and `rejected` are final.** Adopt ends with exit 4, and `/resume`, `/revise`, `/approve` and `/question` answer that the work item is done and that a new issue starts new work. `/abort` answers that nothing runs. A pull request closed unmerged makes the work item `rejected` from any state but `released`, and `stopped_in` records where it was.

## Amendment 2026-12-21: a task sent back to its test author (add-test-defect-route)

- A task that was back with its test author (ADR 0017, amendment of 2026-12-21) goes on where it stopped: with the test author, or with the check of the last patch if the corrected tests are committed. An escalated resume starts the count of returns again. A gates-only run takes no guidance: the `/resume` text waits for the next session of either role.
