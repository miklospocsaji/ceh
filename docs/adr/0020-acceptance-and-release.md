# 0020 Acceptance and release

Status: accepted (owner decisions of 2026-12-11, `openspec/changes/archive/2026-12-14-add-acceptance-release/design.md`, decisions 1 to 6, and decisions 7 to 20 confirmed with the proposal; add-acceptance-release); amended 2026-12-29 (specs checked as archived, and the way on after the archive) and 2027-01-01 (a revision reaches the specs first)

## Context

M4's last change ends the work item: the owner tries the change on `test` and accepts it, revises it or rejects it, and the factory then archives, merges and deploys it to production (`docs/m4-review-preview-qa-release.md`, sections 6 and 7). Before it, a work item that passed QA stopped `pr-open`, holding `test` until its issue closed. The owner merged by hand, the change stayed active in OpenSpec, and production was deployed by hand from the owner's laptop.

Some constraints shape the decisions:
- **`vocab` has no deploy pipeline.** Its ADR 0006 names one but never built it. Its production stacks are deployed with `pnpm infra:deploy --env prod`.
- **Agent-written infrastructure code must never run while holding deploy credentials** (ADR 0018). The synth task runs it with no secret, and the deployer checks the assembly before it deploys.
- **The owner merges by hand too,** whenever they like, and may push to the branch after acceptance.
- **Only one `test` environment exists,** with its lock and queue (ADR 0018). Two releases could otherwise race: an older production deploy finishing after a newer one.

## Decision

Numbers in brackets are the decisions of the change's `design.md`.

1. **[1] The factory deploys production; the target changes nothing.** Release runs the synth task and the deployer, as for `test`, on the default branch's head after the merge. This is the deploy pipeline `vocab`'s ADR 0006 calls for. The owner keeps `pnpm infra:deploy` for the base stacks and emergencies.
2. **[2] Production catches up by hand once, before M4's exit run.** The owner deploys `master` with `pnpm infra:deploy --env prod`, so the exit run's release carries only its own change and its smoke check proves just that.
3. **[7, 8] Acceptance is an approval of kind `acceptance`.** It is announced on the issue and the pull request, with the test web URL, the deployed commit, the review and QA rounds and the cost. It reuses the approvals' task token, busy replies and per-stage counts: 5 revisions and 10 questions. It has no timeout. The execution history holds only `approve` or `revise`.
4. **[3, 9, 10] A `/revise` at acceptance is mapped by the reviewer.** Triage runs a read-only reviewer session on the owner's comment and Review's input folder. It answers a `code-review-result` whose verdict must be `changes-requested`, with findings that name tasks and kinds. Those tasks are reopened for a fix round, as in a review fix round, and the round counts start again from 0. No classifier runs: the owner settles the spec, so their feedback is never a spec ambiguity. The fix round is reviewed, deployed to `test` (which the work item still holds), checked by QA, and acceptance is asked again.
5. **[15, 16] Rejection is a pull request closed unmerged, and it is final.** The webhook routes `pull_request.closed` to the `command` task, which reads the pull request from the forge. Anything running is stopped as `/abort` stops it. The open approval is closed `rejected`, `test` is freed or the queue left, and the work item is `rejected`, recording where it stopped. The issue gets one comment and stays open; the branch is left as it is. `/resume` answers that the work item is done and a new issue starts new work.
6. **[5, 17] Every merged pull request is released, whatever state its work item is in.** At acceptance, a merge is `/approve` with the outcome `merged-by-hand`. Anywhere else, the `command` task stops what runs and starts a new execution, `issue-<n>-release-<pr>`, whose Adopt enters Release. After an abort or an escalation, nothing runs, so it only starts one. A closed issue whose pull request is merged belongs to the release: closing it stops nothing.
7. **[6] The work item keeps `test` through Release, as the release lock.** Its own merge closes its issue, which used to free `test`. Now `test` is freed when the work item is `released` or `rejected`, or stops. A release that doesn't hold `test` (a hand merge, a resume) queues for it in AcquireRelease and deploys nothing to it. So one release runs at a time, and no older production deploy can finish after a newer one.
8. **[11, 18] Archive runs in the worker, with ceh's pinned OpenSpec.** `openspec archive <change-id> --yes` runs with `TZ=UTC`, `NO_COLOR=1`, `OPENSPEC_TELEMETRY=0` and stdin closed, and commits on the change branch. It refuses to run, and escalates, in these cases:
   - the target pins another OpenSpec version
   - `tasks.md` has an unticked task
   - the branch head is not the accepted commit (the owner pushed after acceptance, so `/resume` reviews the new head)
   - `openspec archive` fails, quoting the end of its stderr

   It is repeat-safe, finding its own archive commit by subject and parent. After a hand merge, it archives in a follow-up pull request, "Archive `<change-id>`", from `archive-<change-id>` off the default branch, unless the default branch has no active folder left.
9. **[12] Merge waits for the target's named checks.** `merge.checks` in `target.yaml` names them (`vocab`: `check`). Each is matched by a check run's name or a commit status's context, the newest of each counting. The combined status is never read.
   - All succeeded: a merge commit, guarded by the head's SHA.
   - One pending or missing: exit 24, a 60-second wait and Merge again, for up to 60 minutes from the archive commit's time.
   - Any of these escalates:
     - a failed check
     - the time limit
     - a head that is not the archive commit
     - GitHub refusing the merge
10. **[13, 14] Production is the default branch's head.** PrepareProd checks that the head contains the merge commit and writes a deploy input with `environment: prod`. The deploy files sit under the same `deploys/<change-id>/<n>/` as the test deploys, numbered after them. Only the worker writes `deploys/*`, so a build cannot ask for a production deploy. The synth task and the deployer run as for `test`, against `environments.prod`, whose stacks must not overlap `test`'s. CheckProd smoke-checks `environments.prod.smoke` for that commit. Then the work item is `released`: the pull request's body names the production commit, the issue gets one comment, and `test` is freed.
11. **[13] A failed production step escalates at once,** with no classifier, no second deploy and `test` freed. Only the tasks' crash retries stay, as for `test`. `/resume` deploys the default branch's head again, and each Release state skips what is done: the archive commit, the merge, a production deploy whose smoke check passed.
12. **[4, 19, 20] Three follow-ups of `add-qa-explorer`'s proof run go in:**
    - The pull request's body follows the work item. One renderer rewrites it at OpenPullRequest, at acceptance and at release.
    - The issue gets one "opened a pull request" comment, when the pull request is created.
    - The reviewer marks a finding that asks for a test as `kind: test`, which starts its fix round with the test author.

    QA's `num_turns` above `maxTurns` is left for M4.5 (which did not take it up; it stays open).

## Amendment, 29 December 2026 (fix-spec-length-at-release, decisions 5 to 7)

`vocab` #69 failed its release on its archive commit: a MODIFIED requirement had 512 characters, and OpenSpec's strict check allows 500, but checks MODIFIED ones only in the main spec. The comment advised a push and `/resume`, which can't work once the change is archived: Review and QA read the active change folder.

- **Archive checks the archived specs before it commits or pushes** (extends 8). It runs `openspec validate --specs --strict` with the factory's OpenSpec, on all specs and also for a follow-up pull request. A failure pushes nothing and escalates, naming each spec, requirement and length. The proposal is checked the same way in a temporary copy, so this should be rare.
- **After the archive, a fix starts by dropping the archive commit** (extends 9). Merge's comments give the commands that reset the change branch to the accepted commit, for a fix or a conflict with the default branch. The new head is then reviewed, deployed to `test`, tested and accepted again. If no commit has to change, such as after a flaky check, `/resume` alone goes on.
- **A follow-up pull request is fixed on the default branch.** The owner closes it and replies `/resume`, and Archive opens a new one from the new head. One merged by hand needs a `/resume` too.
- **`/resume` is refused on a branch that was changed after its archive commit** and has no active change folder. The reply gives the same commands.

Rejected:
- **Reverting the archive commit in Adopt.** A fix on top of it may have changed the main specs or the archived copy, and the revert would conflict or lose it.
- **Letting Review and QA read the archived folder.** It touches every reader of the change folder, and Archive would have nothing left to archive.
- **Replacing the archive commit by hand,** as was done for #69. It skips Review and QA.

## Alternatives

- **A deploy job in `vocab`'s CI** (against 1). It needs an OIDC role in `vocab`'s account, and it would run agent-written synth code holding deploy credentials, which ADR 0018 forbids.
- **The owner deploying by hand at each release** (against 1). It leaves M4's exit unmet and production behind the default branch.
- **Releasing with production behind** (against 2). The exit run's smoke check would then also prove every earlier change, or fail on them.
- **Always reopening the last task on `/revise`** (against 4). The last task may not own the code the owner wants changed.
- **The owner naming the tasks** (`/revise 1.3: …`; against 4). It asks the owner to know the plan.
- **Running the classifier on the owner's revision** (against 4). It could label it a spec ambiguity and escalate, when the owner has just said what the spec means.
- **A `/reject` command** (against 5). Closing the pull request is how GitHub says it already, and a second way would have to agree with it.
- **Deleting the branch or closing the issue on rejection** (against 5). The owner may want either, and both are one click.
- **Releasing only from acceptance** (against 6). It leaves the archive and the deploy to the owner after any other merge, and production behind the default branch.
- **A separate `prod` lock** (against 7). It is a second queue to build and test, for the same one-at-a-time rule.
- **Re-reading the default branch's head before each deploy** (against 7). A race stays between the read and the deploy.
- **Archiving in the build container** (against 8). `openspec archive` moves Markdown and merges deltas, and runs no code of the target.
- **Reading branch protection for the checks** (against 9). It needs the App's `administration: read`. GitHub's protection still refuses a merge the list misses.
- **Leaving the follow-ups for later** (against 12). Each was seen in the proof run of `add-qa-explorer`, and the release comments and the pull request's body would otherwise go on disagreeing.
- **Retrying a failed production deploy after an infrastructure label, as `test` does** (against 11). Production is not the place to try twice without the owner.

## Consequences

- Work item states gain `awaiting-acceptance`, `releasing`, `released` and `rejected`. The last two are final: Adopt ends, and every command but `/status` and `/abort` answers that the work item is done.
- The state machine gains these states (ADR 0002): AwaitAcceptance, Triage, AcquireRelease, Archive, Merge with WaitMerge, PrepareProd, SynthProd, DeployProd, CheckProd and Released. Done is gone. There are no new task definitions, images, secrets or IAM: production runs on the synth and deployer tasks.
- The App reads checks and statuses, merges, and hears of closed pull requests (ADR 0009). The target names `environments.prod` and `merge.checks` (ADR 0014).
- A work item holds `test` for as long as the owner takes to accept it. The issues waiting behind it name it, and `/abort` or a rejection frees it.
- The owner can still merge, push and deploy by hand. A merge is released, and a push after acceptance is reviewed before it is released. Their own production deploys stay outside the lock.
- A change is archived on the default branch whenever it is released. The default branch never holds a released change that is still active.

## Amendment, 1 January 2027 (fix-revise-updates-spec, decisions 1 to 8, 13 and 14)

At acceptance of `vocab` #74 the owner asked for a longer swipe. The factory built 120px instead of 80px, and then its own Review sent the tasks back to 80px. Decision 4 says that the owner settles the spec, but no role wrote it down: the specs still said 80px, and Review never saw the comment. Left that way, the wrong limit would also have been tested by QA and archived into the main specs.

- **Triage revises the specs, then maps** (extends 4). First the proposal author, in a mode of its own, changes what the comment contradicts in `proposal.md`, the delta specs, `design.md`, `tasks.md` and the documents the target names (ADR 0014). It has no Bash and no WebFetch. Where the owner names no value, it takes the one already built for this revision, or else chooses one, and says so. Then the reviewer maps the comment on the revised specs (ADR 0017, amendment of the same day). No task is reopened before both are done.
- **One commit,** `docs(<change-id>): revise the specs for the owner's revision`, with the trailer `Factory-Revision: <attempt id>`, is pushed before the mapping. If nothing contradicts the comment, there is none. A repeated Triage finds the commit and does not revise twice.
- **The plan stays.** The worker refuses a revision that:
  - writes any other path, or creates or deletes a file
  - fails strict validation, also as archived
  - adds, removes or renames a scenario
  - changes a task in `tasks.md`: its line with the tick, its `Depends on`, `Scenarios`, `Files`, `Tests` or `Finishes` lines, or a planned path or title it names. Other text, such as notes, may change
- **What no scenario covers is built anyway.** The mapping reads the comment itself, and Review may not undo it. The issue comment names it, since QA has no scenario to check it by. For a scenario of its own, the owner opens a new issue.
- **Limits.** Each of the two steps has 3 attempts, retried with their evidence. The third failure, or a turn cap or budget at once, escalates, frees `test` and reopens no task. The session that revises the specs has a turn cap and budget of its own, in `factory/roles/overlays/revise-specs.yaml`: a very small revision took 23 of a proposal's 30 turns. The budget check of `/revise` counts one session of each role, with that budget.
- **The round's one issue comment** says what changed in the specs, or that nothing had to, which parts of the comment they do not hold, and which documents still say otherwise. Then come the findings and the tasks, as before. The owner can `/abort`; there is no second approval of the specs.
- **`/resume` finishes a revision.** It enters Triage, wherever the work item stopped, if the latest applied `/revise` at acceptance has no successful revision of the specs with a mapping after it, and acceptance was not asked for since. This covers a Triage that was aborted or escalated, and #74, which was mapped before the factory could revise specs.
  - The `/resume` text goes to both sessions, beside the `/revise`, and Review sees it too. So the owner can name a value there.
  - Text newer than a successful revision that was not mapped yet revises the specs once more. Without it, that revision is not repeated.
  - A mapping that succeeded but was not applied, since Triage stopped before the work item became `build`, is applied with no new session.
  - Once the revision is mapped, a `/resume` text goes to the next role and does not change the specs. The reply says so, and that a value other than theirs belongs in a `/revise` at the next acceptance. Revising the specs for it would mean mapping again on a build that is under way.
  - As elsewhere, only the `/resume` of an escalation gives new attempts.
- **The order of entries.** A merged pull request enters Release, before everything else. Then comes an unfinished revision, then a fix round on an escalated review or QA report, and then the entry of the state it stopped in. An unfinished revision needs no `/resume` text, also where the fix round would.
- **`test`.** A Triage that follows the `/revise` keeps it. A resumed one does not hold it, and queues for it at the test deploy.

Known limits:
- **The build roles don't get the `/resume` text that Triage got.** They get the `/revise` text; the other reaches them through the revised specs and the findings.
- **For a revision mapped already, a `/resume` text takes the place of the `/revise` text** in the first build session after it.

Rejected:
- **Going back to Proposal.** It would ask for the proposal's approval again, then run Design and Plan on a change that is built.
- **Letting the reviewer write the specs.** Its value is that it only reads, and it would map onto specs of its own.
- **Only showing Review the comment.** Review would stop undoing it, but QA would test the old limit, and it would be archived.
- **Letting the mapping give new scenarios to tasks,** for now. It changes the plan's rows, the red gate's input and `tasks.md`. First see how often it is needed.
