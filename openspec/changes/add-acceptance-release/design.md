# Design

## Context

The source is `docs/m4-review-preview-qa-release.md`: sections 2, 6, 7, 10, 11 and 14, row 4 of section 12, and decisions D3 and D7. `add-reviewer`, `add-test-deploy` and `add-qa-explorer` are built and not archived. The MODIFIED requirements here start from their text, so all three must be archived first, in that order.

What this change builds on:

- **CheckQA** ends a clean QA run at Done: the work item is `pr-open`, holds `test`, and its execution has ended. AwaitAcceptance goes between the two.
- **Approvals** (`approval.ts`, `commands/handle.ts`) store a task token and post a summary. `/approve` and `/revise` answer the token with a fixed decision word, and `/question` runs a read-only session in the `command` task. Revisions (5) and questions (10) are counted per stage, and refused over the work item's budget.
- **Fix rounds** (`review.ts`, `step.ts`, `check-qa.ts`): `reopenTasks` unticks tasks in one bot commit with a trailer naming the attempt, and Step gives the reopened task its findings. A review attempt's findings already name a task and a kind.
- **The lock** (`test-environment.ts`): `freeTest` releases `test` and hands it to the next in the queue. `acquireTest` answers at once for the holder. `--closed` frees `test` for a `pr-open` holder.
- **The deploy** (`prepare-test.ts`, `check-test.ts`, `synth-main.ts`, `deploy-main.ts`): the deploy's files are under `deploys/<change-id>/<n>/`, and the deployer checks the assembly against `environments.test.stacks`.
- **The webhook** routes `issues.labeled`, `issues.closed` and owner commands in `issue_comment.created`. It has no ledger and no GitHub token.

Checked on 11 December 2026:

- **`vocab`'s CI deploys nothing.** `.github/workflows/ci.yml` has one job, `check`, on pull requests and pushes to `master`: `pnpm check`, then `pnpm infra:synth` for `base`, `test` and `prod`, with no AWS credentials.
- **`vocab`'s ADR 0006** says `prod` (`vocab.logtion.app`, `api.vocab.logtion.app`, database `vocab_prod`) is deployed from `master` by "the deploy pipeline", as an assembly, running no repository code. A prod deploy applies pending migrations only. `pnpm infra:deploy --env prod` is the owner's deploy by hand.
- **`VocabApp-prod` exists**, last updated on 4 December. `https://api.vocab.logtion.app/health` answers `{ status, database, commit }` with `c3f8fd6`, the auth merge (#35), and takes about 10 seconds on a cold database. `master` is at `c6ba178` (#47), so production is one feature behind.
- **`vocab` #40**, "chore: empty commit to trigger prod deploy", is open from 4 December and triggers nothing. #44 and #45 are leftovers of `add-test-deploy`'s proof.
- **`master`'s protection:** a pull request with 0 approving reviews, the status check `check` from GitHub Actions, not strict (the branch needn't be up to date), and enforced for admins. No force push or deletion. Merge commits are allowed. A required check that is still pending makes GitHub refuse the merge.
- **OpenSpec** is 1.15.0 in both `ceh` and `vocab`.
- **The App's token** asks for `contents: write`, `issues: write`, `pull_requests: write` and `metadata: read` only (ADR 0009). The owner granted `ceh-app` `checks: read`, `statuses: read` and the `pull_request` event, and accepted them on `vocab`'s installation (task 1.1, 11 December 2026). A token that asks for them gets them, and reads `master`'s head (`c6ba178`):
  - **One check run, `check`:** `status: completed`, `conclusion: success`, app `github-actions` (id 15368), `html_url` the Actions job's page. Check runs are `queued`, `in_progress` or `completed`, and only a completed run has a conclusion.
  - **No commit statuses.** The combined status is then `state: pending` with `total_count: 0`, so the combined state says nothing about `vocab`'s checks (decision 12).
  - **`vocab` is public,** so a token that does not ask for `checks` or `statuses` reads both just as well. The permissions matter for a private target; the token asks for them anyway.
  - **The `pull_request` event is delivered:** closing #40 sent `pull_request.closed`. The deployed webhook answered 204 and logged `ignored: event pull_request`, so subscribing changed nothing for the running factory.

## Goals / Non-Goals

**Goals:**
- Nothing reaches the default branch or production that the owner did not accept, or merge themselves.
- The default branch never holds a released change that is still active in `openspec/changes/`.
- Production deploys never overlap and never land out of order.
- A hand merge or a closed pull request is handled the same way in every state.

**Non-Goals:**
- Rolling production back. CloudFormation rolls back a failed stack update, the default branch keeps the change, and the owner decides.
- Auto-merge (M4.5): every change waits for the owner.
- A production deploy that is not a release. The owner's own deploys stay by hand.

## Flow

```
CheckQA ─0 clean─▶ AwaitAcceptance        worker, waitForTaskToken, no timeout
                        │
                 AcceptanceDecision
                   │ revise                 │ approve (or a merge at acceptance)
                   ▼                        ▼
                Triage                   Archive ◀──────────── AcquireRelease ◀── Adopt (entry release)
       (reviewer maps the comment;          │ worker: archive commit on the branch,
        waitForTaskToken, 1 h)              │ or the follow-up pull request after a hand merge
          │ 14 reopened tasks               ▼
          ▼                              Merge ─24─▶ WaitMerge (60 s) ─▶ Merge
     BuildTasks ─▶ Review ─▶ …              │ 0 merged
     OpenPullRequest ─▶ AcquireTest          ▼
     (holder: at once) ─▶ … ─▶ QA        PrepareProd ─▶ SynthProd ─▶ DeployProd ─▶ CheckProd
     ─▶ CheckQA ─▶ AwaitAcceptance          worker        synth task    deployer    worker: smoke
                                                                                      │ 0
          3 from any of them ─▶ Escalated (frees test)                                ▼
                                                                                   Released
```

- A rejection (the pull request closed unmerged) has no route. The `command` task stops the execution, as `/abort` does.
- A hand merge outside acceptance stops the execution, if one runs, and starts a new one, whose Adopt enters `release`.

Work item states:
- Acceptance: `qa` → `awaiting-acceptance` → `releasing` → `released`.
- A revision: `awaiting-acceptance` → `reviewing` (Triage) → `build` → `reviewing` → `pr-open` → `deploying-test` → `qa` → `awaiting-acceptance`.
- A rejection, from any state but `released`: → `rejected`.

## Decisions

### Settled with the owner, 11 December 2026

1. **The factory deploys production; `vocab` changes nothing.** Release runs the synth task and the deployer, as for `test`, on the default branch's head after the merge. That is what `vocab`'s ADR 0006 calls the deploy pipeline. The owner keeps `pnpm infra:deploy` for the base stacks and emergencies.
   - Rejected: a deploy job in `vocab`'s CI, which would need an OIDC role in `vocab`'s account and would run agent-written synth code holding deploy credentials (against ADR 0018). Also rejected: the owner deploying by hand at each release, which would leave M4's exit unmet.
2. **Production catches up by hand before the exit run.** The owner deploys `master` (#47) with `pnpm infra:deploy --env prod`. So the exit run's release carries only its own change, and its smoke check proves just that.
3. **A `/revise` at acceptance is mapped by the reviewer.** A read-only reviewer session gets the owner's comment and the review's input folder. It answers a `code-review-result` whose verdict must be `changes-requested`, with findings that name tasks and kinds. Those tasks are reopened as in a review fix round. There is no classifier: the owner's feedback is always a fix round, never a spec ambiguity, since the owner is the one who settles the spec.
   - Rejected: always reopening the last task, which may not own the code. Also rejected: the owner naming tasks (`/revise 1.3: …`), which needs the owner to know the plan.
4. **Three follow-ups of `add-qa-explorer`'s proof run go in:**
   - The pull request's body is rewritten at every OpenPullRequest, at acceptance and at release.
   - The issue gets one "opened a pull request" comment, when the pull request is created.
   - The reviewer marks a finding that asks for a test as `kind: test`.

   Left out: QA's `num_turns` above `maxTurns`, for M4.5.
5. **A merged pull request is released, whatever state its work item is in.** At acceptance a merge is `/approve` (outcome `merged-by-hand`). In a running state, the execution is stopped first. After an abort or an escalation, nothing runs, so there is nothing to stop. Then Release runs with the archive in a follow-up pull request. So the default branch never holds a released change that is still active, and production always follows the default branch.
   - Rejected: releasing only from acceptance, which would leave the archive and the deploy to the owner after any other merge.
6. **The work item keeps `test` through Release.** Its own merge closes its issue, which today frees `test`. Instead, `test` is now freed when the work item is `released`, `rejected` or stops. Holding `test` is the release lock: one release at a time, and no older production deploy can finish after a newer one. A hand-merged work item that doesn't hold `test` queues for it in AcquireRelease, deploying nothing to `test`.
   - Rejected: a separate `prod` lock, which is a second queue to build and test. Also rejected: re-reading the default branch's head before each deploy, which leaves a race between that read and the deploy.

### Made here; the owner confirms them with the proposal

7. **AwaitAcceptance is an approval of kind `acceptance`.** It reuses the approvals' token handling, their busy replies and their per-stage counts (5 revisions, 10 questions). The decision word is `approve` or `revise`, and the execution history holds nothing else. AwaitAcceptance has no timeout, like the other approvals. A work item can hold `test` for days, and the issues waiting behind it name it.
8. **The acceptance comment** goes once per acceptance round, on the issue and on the pull request, found again by a marker with the approval's id. It has:
   - the test web URL and the deployed commit
   - the review rounds and the last review's verdict
   - the QA rounds, the last verdict and a link to the QA report's comment
   - the cost so far, with the auth mode
   - "Try it on `<web URL>`. Reply `/approve` to release it, `/revise` with what to change, `/question` to ask about it, or close the pull request to reject it."
9. **An acceptance revision starts the round counts again.** It sets `review_rounds` and `qa_rounds` to 0, as an escalated `/resume` does. The owner started the round, and the 5 revisions and the budget bound it.
10. **Triage runs in Review's place.** `triage --issue <n>` is a `waitForTaskToken` worker task, like Review, that answers `{ exitCode, tasks }`. It runs the reviewer with the overlay `overlays/revise.md`, in Review's input folder, plus `revision.md`: the owner's comment, fenced as the owner's feedback. The work item is `reviewing` meanwhile, so commands get the busy reply.
    - The result must be `changes-requested`. An `approve` is an invalid result, retried with its evidence, up to 3 attempts. The third failure escalates.
    - The reopening commit's trailer is `Factory-Review: <attempt id>`.
    - Each reopened task's first build role gets the findings and the owner's text as guidance.
    - The issue gets one comment with the findings and the reopened tasks.
11. **Archive in the worker, with ceh's pinned OpenSpec.** `openspec archive` moves Markdown and merges deltas. It runs no code of the target, so it needs no build container. The worker refuses to archive when the target's `package.json` pins another `@fission-ai/openspec` version, and escalates naming both.
    - Archive first checks that the branch head is the commit QA tested, the one the approving review read, as PrepareTest does. Otherwise it escalates saying the branch moved after acceptance, and `/resume` reviews the new head.
    - It is repeat-safe: a branch whose change folder is already archived is not archived again.
    - It runs `openspec archive <change-id> --yes` with `TZ=UTC`, `NO_COLOR=1`, `OPENSPEC_TELEMETRY=0` and stdin closed. In a scratch clone of `vocab` at `c6ba178`, 1.15.0 archived `add-create-list-rename-and-delete` with no prompt and exit 0 (task 1.2, 11 December 2026). It moved the change folder to `openspec/changes/archive/<date>-<change-id>/` and created `openspec/specs/trajectories/spec.md`, which `validate --all --strict` then passed. It printed the specs it changed and the counts on stdout.
    - **The date is local, not UTC.** Run at 21:20 UTC on 11 December with `TZ=Pacific/Kiritimati`, the folder was `2026-12-12-…`. Fargate's containers run in UTC, and the worker sets `TZ=UTC` so the date is the UTC date of the archive.
    - **`--yes` archives unfinished tasks** with only a warning (`add-app-foundations`, 35 of 37 ticked: exit 0). Archive itself refuses a change whose `tasks.md` has an unticked task, and escalates naming them.
    - **A refusal changes nothing and exits 1,** with the reason on stderr: a requirement with no scenario ("Validation failed"), or a MODIFIED delta with no spec to modify ("Aborted. No files were changed."). Archive escalates quoting the end of stderr.
    - **A second run exits 1** ("Change '…' not found"), so the repeat check is Archive's own: the folder `openspec/changes/archive/*-<change-id>/` exists and `openspec/changes/<change-id>/` does not.
12. **Merge waits for the target's named checks.** `merge.checks` in `target.yaml` lists the check names a merge waits for (`vocab`: `[check]`). Merge reads the check runs and commit statuses of the pull request's head:
    - all named checks succeeded: merge with a merge commit, guarded by that head's SHA
    - one is pending or missing: exit 24, then WaitMerge (60 s) and Merge again, for up to 60 minutes from the archive commit's time
    - one failed, or the 60 minutes pass: escalate, naming the check and its link
    - the head is not the archive commit (the owner pushed after it): escalate, saying to merge by hand, which releases the change (decision 5)
    - GitHub refuses the merge (a conflict, or a protection rule): escalate with its message

    Each named check is matched by name: a check run's `name` or a commit status's `context`. The newest check run of a name counts (a re-run replaces it), and the newest status of a context. The combined status's `state` is never read, since it is `pending` when a commit has no statuses at all (task 1.1).

    Listing the checks in the target, not reading branch protection, keeps the App off `administration: read`. GitHub's own protection still refuses a merge the list misses.
13. **Production is the default branch's head.** PrepareProd clones the default branch. It checks that the head contains the merge commit, writes the deploy's input with `environment: prod` and that head, and the synth task and the deployer run as for `test`. CheckProd runs the smoke check against `environments.prod.smoke` for that commit. A failed step escalates at once (decision of the M4 doc, section 7), with no classifier and no retry, and frees `test`. The crash retries of the tasks stay, as for `test`.
14. **The deploy's input names its environment.** `DeployInput` gains `environment` (`test` or `prod`). The synth task runs that environment's synth command. The deployer checks the assembly against that environment's stacks, which must not overlap the other's. Only the worker writes `deploys/*`, so a build cannot ask for a production deploy. A prod deploy's `branch` is the default branch, and its files sit under the same `deploys/<change-id>/<n>/`.
15. **Pull request events go to the `command` task.** The webhook routes `pull_request.closed` on its repository to `command --pull-request <number>`, whoever closed it. The task reads the pull request from the forge, never from the payload. It finds the work item by the head branch: the change id, or `archive-<change-id>`. Then:
    - unmerged, on the change branch: reject (decision 16)
    - merged, on the change branch: release (decision 5)
    - merged or closed, on the follow-up branch: nothing; Merge reads it
    - no work item, or one `released` or `rejected`: nothing, and no reply
16. **Rejection is final.** Anything running is stopped as `/abort` stops it. The open approval is closed `rejected`, `test` is freed (or the work item leaves the queue), and the work item is `rejected`. The issue gets one comment, and stays open for the owner to close. The branch is left as it is. `/resume` answers "done; open a new issue".
17. **A closed issue whose pull request is merged is the release's.** `command --closed` first reads the work item's pull request. If it is merged, the task does nothing and posts nothing: the pull request's own event releases the change, and in `releasing` the factory's merge closed it. Otherwise it stops the work item as before.
18. **A hand merge's archive is a follow-up pull request.** Archive finds the change's pull request merged. It branches `archive-<change-id>` from the default branch's head, archives there, pushes and opens a pull request "Archive `<change-id>`" with `Refs #<n>`, or reuses the open one. Merge then waits for and merges that pull request. If the default branch has no active change folder (it was archived by hand), there is nothing to do.
19. **The pull request's body follows the work item.** One renderer writes it at OpenPullRequest, at AwaitAcceptance and at Released (`Forge.updatePullRequest`): the tasks, the review and QA rounds, the acceptance revisions, the cost per role, and, once released, the production commit. The issue's "opened a pull request" comment is posted only when `openPullRequest` created it.
20. **A finding that asks for a test is `kind: test`.** The reviewer's prompt and the schema's description of `kind` say so. Step already starts a fix round with the test author when any of the task's findings is `kind: test`.

### Exit codes

| Code | Name | From | Route |
| --- | --- | --- | --- |
| 0 | `ok` | Archive, Merge, PrepareProd, CheckProd, Triage | the next state |
| 3 | `escalated` | any of them | Escalated |
| 14 | `fixRound` | Triage | BuildTasks with the reopened tasks |
| 24 | `mergeAfterWait` (new) | Merge | WaitMerge, then Merge |

AwaitAcceptance's output is `{ decision }`, computed as `approve` or `revise`. AdoptExit gains the entries `acceptance` (which goes to Review) and `release` (AcquireRelease).

### Ledger (`0011_release.sql`)

- `approvals.kind` gains `acceptance`. `approvals.outcome` gains `rejected` and `merged-by-hand`.
- The work item states `awaiting-acceptance`, `releasing`, `released` and `rejected` need no constraint.
- A production deploy is one `deploy` attempt in state `releasing`, with the same failure reasons as a test deploy and the deployed commit as its result. Triage's reviewer attempt is in state `reviewing`, naming the `/revise` comment.
- `freeTest` is called on `released` and `rejected`.
- A `--closed` of a `releasing` holder whose pull request is merged no longer frees `test`.

### Forge

- `getPullRequest(number)`: `state`, `merged`, `mergeCommitSha`, `headSha`, `headRef` and `url`.
- `updatePullRequest(number, { body })`.
- `mergePullRequest(number, { sha, title })`: a merge commit, refused unless the head is `sha`.
- `commitChecks(sha)`: the commit's check runs and commit statuses by name, newest first, each `success`, `pending` or `failure`, with its link. A check run that is not `completed` is `pending`. A completed run is `success` when its conclusion is `success`, `neutral` or `skipped`, and `failure` otherwise. A status is `pending`, `success`, or `failure` for `failure` and `error`.
- The installation token asks for `checks: read` and `statuses: read` as well (ADR 0009). The App's settings must grant them, and the `pull_request` event (task 1.1).

### Target config

```yaml
merge:
  # The checks a merge waits for on the pull request's head; vocab's CI job.
  checks: [check]
environments:
  # … account, region and test as before, plus:
  prod:
    # Always the default branch: deployed by Release after the factory's merge.
    synth: pnpm infra:synth --env prod --out {out}
    stacks: [VocabApp-prod]
    smoke: https://api.vocab.logtion.app/health
    web: https://vocab.logtion.app
```

The loader's rules for `test` apply to `prod`: plain words, `{out}` once, literal `https` URLs, at least one stack. A stack may not be in both environments. `prod` has no `branch` and no `origins`, since QA never runs there. Both `prod` and `merge` are required. A target with no production would need a schema change, which a second target can bring.

`vocab`'s `prod` synth works as the synth task runs it (task 1.3, 11 December 2026). In a clean clone of `master` at `c6ba178`, with no AWS variables, credentials or config, `pnpm infra:synth --env prod --out <dir>` exited 0 and wrote `VocabApp-prod` for `aws://100159507559/eu-central-1`, with `synth.json` naming the commit. `checkAssembly`, unchanged, accepted it with the stacks `[VocabApp-prod]`. With `[VocabApp-test]` it refused it: rule `stack`, "the assembly holds VocabApp-prod, which the target does not list (VocabApp-test)". The assembly:
- **Artifacts:** `aws:cloudformation:stack`, `cdk:asset-manifest`, `cdk:tree` and `cdk:feature-flag-report`, the same types as `test`'s and all in `ALLOWED_ARTIFACT_TYPES`. No missing context.
- **Assets:** 10 file assets, packaged as `file` or `zip`, none with an `executable`, no Docker images, all for the bootstrap bucket `cdk-hnb659fds-assets-100159507559-eu-central-1`.
- So the deployer needs no change for `prod`: only the stacks it checks against come from `environments.prod`.

### Commands and resuming

| State | `/approve` | `/revise` | `/question` | `/abort` | `/resume` |
| --- | --- | --- | --- | --- | --- |
| `awaiting-acceptance` | releases | Triage, then a fix round | the reviewer answers | stops, frees `test` | "running" |
| `releasing` | busy reply | busy reply | busy reply | stops, frees `test` | "running" |
| `released`, `rejected` | "done" | "done; open a new issue" | "done" | "nothing runs" | "done; open a new issue" |

- `/status` adds the acceptance revisions (of 5), the release step (archive, waiting for checks, merged, deploying production) and, once released, the production commit.
- **Adopt's entries:**
  - `awaiting-acceptance`, as `stopped_in`, enters Review. `test` was freed when the work item stopped, so it queues, deploys and runs QA again before acceptance is asked again. Review reuses the approval of an unchanged head.
  - `releasing`, as `stopped_in`, enters `release` (AcquireRelease), and each Release state skips what is done: the archive commit, the merge, a production deploy whose smoke check already passed. The exception is an unmerged pull request whose head is neither the accepted head nor its archive commit: that enters Review, so an owner push is reviewed before it is released.
  - A merged pull request enters `release` from any state.
  - `released` and `rejected` answer exit 4.
- **The question session at acceptance** is the reviewer with the question overlay. It gets Review's input folder at the branch head, plus the last QA report, and has Read, Grep and Glob only.

### Decisions that need an ADR

- **ADR 0020, acceptance and release** (new): acceptance as an approval, the owner's revision mapped by the reviewer, rejection by a closed pull request, releasing every merged pull request, archiving on the branch or in a follow-up, merging after the target's named checks, production from the default branch's head, `test` as the release lock, and a failed production deploy escalating.
- **Amendments:**
  - 0002: AwaitAcceptance, Triage, the Release states, exit 24, and the hand merge's new execution
  - 0003: `0011_release.sql`, and `environment` in the deploy's input
  - 0009: `checks: read`, `statuses: read`, the merge and the `pull_request` event
  - 0014: `environments.prod` and `merge.checks`
  - 0016: resuming at acceptance and in Release, and `released` and `rejected` as final
  - 0017: the acceptance fix round, and `kind: test`
  - 0018: production deploys through the same tasks, and no retry

## Risks / Trade-offs

- **[The factory merges and deploys production]** A wrong merge or deploy reaches users. → It happens only after the owner's `/approve` or their own merge, on the commit QA tested plus the archive commit. The deployer checks the assembly against `VocabApp-prod` only. A failed deploy escalates at once.
- **[The archive commit is unreviewed]** It is added after acceptance. → It is made by ceh's pinned OpenSpec from files that were reviewed, it touches only `openspec/`, and the target's CI checks it before the merge. An owner push after it stops the factory's merge.
- **[`test` is held through Release]** A release whose checks take long holds `test` meanwhile. → It is bounded by the 60-minute wait for checks, and the waiting issues name the holder.
- **[A cold production database]** `/health` took about 10 seconds on a cold database. → The smoke check polls every 5 seconds for 2 minutes, as for `test`.
- **[Hand merges while a role runs]** The release stops that role and deploys a change that QA may not have passed. → The owner chose to merge it, and the default branch holds it anyway, so the next release would deploy it regardless.
- **[`pull_request` events from anyone with write access]** → The `command` task reads the pull request from the forge, and acts only on a factory branch whose work item it knows. Closing a pull request needs write access, as closing an issue does.
- **[Executions on the old definition]** An execution started before the deploy ends at Done after a clean QA run, without acceptance. → Deploy with no execution between Review and CheckQA, or accept that those end `pr-open`, where a merge now releases them (decision 5).
- **[A second required check added in `vocab`]** Merge does not wait for it, and GitHub refuses the merge while it is pending. → That escalates with GitHub's message; add the check to `merge.checks`.

## Exit run (task 10.3, 13 and 14 December 2026)

On `vocab` issue #49, the upload of `vocab.db` (change `add-upload-a-kindle-vocab-db-into-a`, `large`, 6 tasks, pull request [#51](https://github.com/miklospocsaji/vocab/pull/51)), and issue #50, the deployed version on the home page (`add-show-the-deployed-version-on-the`, `small`, 1 task, pull request #52). Times are CET. At the owner's request, a local Claude Code session posted `/abort` and `/resume` on #49 and pushed the seed, all from the owner's account. The owner sent every `/approve` and `/revise` themselves.

| Execution | Ran | How it ended |
| --- | --- | --- |
| `issue-49-026c28cc-…` | 13th 20:18 to 14th 08:06 | Proposal revised once, then approved; design approved; tasks 1.1 to 1.5 built. Task 1.6 hit a design flaw at 23:38; the revised design waited overnight for the owner. Built at 08:05, aborted in Review |
| `issue-49-resume-7690587810` | 08:08 to 18:13 | Review, the seed's fix round, pull request, `test`, QA, the owner's revision, release. Succeeded |
| `issue-50-3bcd35e6-…` | from 14:28 | Built and approved by 15:00, then waited for `test` until 18:13 |

**Verified:**
- **The seeded bug.** The owner's account sent `/abort` at 08:05:26, 7 s after Review started, and the execution stopped at 08:06:00 with no review finished. The seed (`d80d1b4`) made Upload do nothing at 600 px and narrower. Typecheck, lint and all 250 unit tests passed with it. Review round 1 caught it in 46 s: a blocker naming the two lines, and a major finding that the phone test passed despite the bug. The classifier labelled it `bug` and task 1.6 was reopened. The fix round (`5aecba7`, `a84d3e8`) removed the seed and made the phone test stub `matchMedia`. Round 2 approved at 08:23. QA attempt 3 was clean on both viewports.
- **The lock.** #50 reached AcquireTest at 15:01:46, and its comment named #49 as the holder. #49's own redeploy at 15:21 kept `test`. #50 entered PrepareTest at 18:13:26, one second after #49's release comment.
- **Owner QA.** The owner uploaded their own `vocab.db` on `test` in 2.62 s: 38 books, 2,038 words and 2,706 lookups. Their `/revise` (more space between Rename and Delete) reached Triage at 15:10:23. The reviewer mapped it to task 1.6, and `1437e45` was reviewed, deployed and checked by QA (attempt 4, clean). Acceptance was asked again at 15:29:56, 20 minutes after the comment.
- **Released.** `/approve` at 18:03:30. The archive commit is `b4afc8b`. Merge waited once for `check` (exit 24) and merged at 18:07:46 as `bced5a7`. `VocabApp-prod` was updated, and `https://api.vocab.logtion.app/health` answered with that commit. `master`'s `openspec/specs/` has the upload's requirements. The last comment on #49 names the release, and the issue is closed. 10 minutes from `/approve` to the release comment.

**What QA did, by attempt:**

| QA attempt | Session | Verdict |
| --- | --- | --- |
| 1 | 52 turns, 71 s, $0.33 | `clean`, but CheckQA refused it as `invalid-result`: 28 statuses were missing, on one viewport or the other. Both viewports uploaded all three files with the right counts |
| 2 | 21 turns, 56 s, $0.17 | `issues`, 17 scenarios blocked, labelled `infra`; `test` was deployed again |
| 3 | 50 turns, 84 s, $0.29 | `clean` |
| 4 (after the revision) | 47 turns, 82 s, $0.36 | `clean` |

**Found, left for a follow-up:**
- **A QA attempt is spoiled by an earlier one's data.** Attempt 1 left a trajectory with both files uploaded. Attempt 2 reused it, so every upload answered "Nothing new in this file." It also blamed its budget, with 21 of 60 turns and $0.17 of $1.50 used. The redeploy that `infra` brings deletes no data, so attempt 3 was clean only because the trajectory was gone by then: the session had asked the owner to delete it. The prompt covers what the other browser left, not what an earlier attempt left.
- **The red gate does not see a contradiction between new and existing tests.** Task 1.6's new tests needed Upload disabled until a file is chosen, while an existing phone test expected every control enabled. That showed only at the implementer's green gate, and cost a design-flaw round and an approval.
- **QA signs in as the owner,** so its published screenshots show the owner's email address on a public pull request. A QA user of its own would avoid it.

**Deviations:**
- `/resume` was posted 23 s before the seed was pushed, since the seed's commit had failed unnoticed. Adopt started 7 s after the push, and the review's `diff.patch` has the seed.
- The reviewer caught the seed, so this run does not show QA catching one. `add-qa-explorer`'s proof run on #46 does.
- The owner first reported 1,376 words for their upload. The same file gave 2,038 in a local run of the handler and in the owner's second upload on `test`, so the first number is unexplained.

**Cost.** $7.72 for #49, from its release comment: the proposal author $0.90, the architect $1.34, the planner $0.56, the test author $1.64, the implementer $1.37, the classifier $0.01, the reviewer $0.75 and QA $1.15. It is the SDK's estimate; every session ran in `subscription` mode, so nothing was charged per token.

## Migration Plan

1. The owner grants `ceh-app` `checks: read`, `statuses: read` and the `pull_request` event, and accepts them on `vocab`'s installation (task 1.1).
2. Deploy with no execution running. The migration only widens two checks.
3. The owner deploys `vocab`'s `master` to production by hand before the exit run (decision 2).
4. Rollback: redeploy the previous commit. A work item in `awaiting-acceptance` or `releasing` must be aborted first. The migration's wider checks are harmless.

## Open Questions

- None. Task 1.2 confirms that `openspec archive` 1.15.0 runs non-interactively on a `vocab` change, and task 1.3 that `vocab`'s prod assembly passes the deployer's check with `VocabApp-prod` only.
