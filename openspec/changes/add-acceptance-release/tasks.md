# Tasks

This is M4, change 4 of 4 (`docs/m4-review-preview-qa-release.md`, section 12). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Unit tests run in `pnpm check`, after `pnpm db:up`, with `FakeForge`, fake AWS clients, a fake runner, local bare repositories and the real local ledger.
- Each task's tests are written first and fail for the right reason before its code is written.
- `pnpm check` is green after every task that writes code.
- Every deploy, AWS write and GitHub write is confirmed with the owner first, the App's settings and `vocab`'s pull requests included.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests and are not listed below. The coverage run of task 9.1 checks them. Two carried scenarios change their text, and their tests change with them: "Merged pull request frees test" (task 6.4) and "Abort with nothing running is answered" (task 7.1).

## 1. Check the assumptions first

- [x] 1.1 With the owner: in `ceh-app`'s settings, grant `checks: read` and `statuses: read` and subscribe to the `pull_request` event, then accept the new permissions on `vocab`'s installation. With an installation token that asks for them, read the check runs and the combined status of `vocab`'s `master` head, and record the shape of the `check` run (name, status, conclusion, link). Verify whether a token that does not ask for them is refused (it is not: `vocab` is public, `design.md` Context), and that the App's recent deliveries show a `pull_request` event once one is closed. If any is refused, stop and settle the merge's wait with the owner (`design.md`, decision 12).
- [x] 1.2 In a scratch clone of `vocab`, with no push, run `openspec archive <change-id> --yes` (1.15.0, `OPENSPEC_TELEMETRY=0`, no TTY) on a change that is active on `master`, as the worker would. Record:
  - what moves and where, and whether the archive folder's date is UTC
  - the specs it changes, and that it exits 0 with no prompt
  - what it prints and exits on a change that fails validation

  If it prompts or needs a TTY, stop and change `design.md`, decision 11.
- [x] 1.3 On `vocab`'s `master`, locally and with no AWS credentials, run `pnpm infra:synth --env prod --out <dir>`. Run ceh's `checkAssembly` on it with the stacks `[VocabApp-prod]`, and with `[VocabApp-test]`. Verify that the first passes and the second is refused naming `VocabApp-prod`, and record the assembly's artifact types and assets. Nothing is deployed.

## 2. Target config, deploy input, ledger and forge

- [x] 2.1 Write failing tests, then `environments.prod` and `merge.checks` in `TargetSchema` and `targets/vocab/target.yaml` (`design.md`, "Target config"). Amend ADR 0014. Verify `pnpm check` passes with the scenarios:
  - vocab's production environment loads
  - Target without a production environment is refused
  - Stack in both environments is refused
  - Production smoke URL that is not literal is refused
  - vocab's merge checks load
  - Target without merge checks is refused
- [x] 2.2 Write failing tests, then `environment` in `DeployInput`, with `factory-synth` running that environment's synth command and `factory-deploy` checking the assembly against that environment's stacks (`design.md`, decision 14). Verify the existing test deploy tests still pass, with the scenario Test stack in a production deploy is refused.
- [x] 2.3 Write failing ledger tests, then `0011_release.sql` (`design.md`, "Ledger") and its queries: open and close an `acceptance` approval with each outcome, and count the acceptance stage's revisions and questions. Amend ADR 0003 (the migration, and `environment` in the deploy's input). Verify the tests cover every outcome, and that an approval closed before the migration still reads as before.
- [x] 2.4 Write failing tests, then `getPullRequest`, `updatePullRequest`, `mergePullRequest` (merge commit, guarded by the head SHA) and `commitChecks` in `Forge`, `GitHubForge` and `FakeForge`, and the installation token's `checks: read` and `statuses: read` (`design.md`, "Forge", with task 1.1's shapes). Amend ADR 0009. Verify the tests cover a merge refused for a moved head, a pending, a failed and a missing check, a check that is a commit status rather than a check run, a re-run whose newest run decides, and a commit with no statuses whose combined state is `pending` while its named check run succeeded.

## 3. The reviewer

- [x] 3.1 Write failing tests, then the reviewer's prompt and the `kind` description of `code-review-result`: a finding that asks for a test is `kind: test` (`design.md`, decision 20). Verify with the scenario Finding that asks for a regression test is a test finding.
- [x] 3.2 Write failing tests, then `overlays/revise.md` and the reviewer's revision mode: the owner's comment as `revision.md` in Review's input folder, fenced as the owner's feedback, and a result that must be `changes-requested` (`design.md`, decisions 3 and 10). Verify with the scenario Owner revision reaches the reviewer as feedback.
- [x] 3.3 Write failing tests, then the reviewer's question session at acceptance: the question overlay, the worktree at the branch head, Review's input folder with the last QA report (`design.md`, "Commands and resuming"). Verify with the scenario Acceptance question session reads the change as built.

## 4. Acceptance

- [x] 4.1 Write failing tests, then CheckQA's clean path to `awaiting-acceptance` and the `await-acceptance` handler: the token stored as an `acceptance` approval before the comments, and the comment on the issue and the pull request once per round (`design.md`, decisions 7 and 8). Verify with the scenarios:
  - Clean QA run asks for acceptance
  - Repeated acceptance comment is posted once
  - Clean QA run keeps test for acceptance
- [x] 4.2 Write failing tests, then `/approve` at acceptance through the `command` task, with the decision `approve`. Verify with the scenario Owner accepts the change.
- [x] 4.3 Write failing tests, then `/revise` at acceptance and the `triage` handler: the reviewer's mapping, its retries, reopening the tasks with the owner's text as guidance, the round counts reset, no classifier, and the acceptance stage's revision limit and budget check (`design.md`, decisions 3, 9 and 10). Amend ADR 0017. Verify with the scenarios:
  - Owner revision reopens the tasks the reviewer names
  - Owner revision is never classified
  - Owner revision resets the round counts
  - Sixth acceptance revision is refused
  - Reviewer approving an owner revision is refused
- [x] 4.4 Write failing tests, then `/question` at acceptance in the `command` task, with the acceptance stage's question limits. Verify with the scenario Reviewer answers a question at acceptance.
- [x] 4.5 Write failing tests, then one renderer for the pull request's body, written by OpenPullRequest, AwaitAcceptance and Released through `updatePullRequest`, and the issue's "opened a pull request" comment only when the pull request is created (`design.md`, decision 19). Verify with the scenarios:
  - Pull request body shows the latest cost
  - Reused pull request is not announced again

## 5. Rejection and merges by hand

- [x] 5.1 Write failing tests, then the webhook's `pull_request.closed` route to `command --pull-request <n>`, and the `command` task finding the work item by the pull request's head branch (`design.md`, decision 15). Verify with the scenarios:
  - Closed pull request starts one command task
  - Pull request of no work item is ignored
- [x] 5.2 Write failing tests, then rejection: stopping what runs as `/abort` does, the approval closed `rejected`, `test` freed or the queue left, and the work item `rejected` (`design.md`, decision 16). Verify with the scenarios:
  - Pull request closed at acceptance rejects
  - Pull request closed during QA rejects
- [x] 5.3 Write failing tests, then a merge by hand: at acceptance, the approval closed `merged-by-hand` and the token answered `approve`; elsewhere, stopping what runs and starting an execution that Adopt sends to Release after waiting for `test`. Also `--closed` doing nothing when the pull request is merged (`design.md`, decisions 5, 6 and 17). Verify with the scenarios:
  - Hand merge at acceptance releases
  - Hand merge while a role runs releases
  - Hand merge without test waits for it
  - Acceptance closed by a merge records it
  - Issue closed by the factory's merge changes nothing

## 6. Release

- [x] 6.1 Write failing tests, then the `archive` handler: the head check, `openspec archive` with the factory's pinned OpenSpec, the version check against the target's pin, the bot commit and its push, and the repeat check (`design.md`, decision 11, with task 1.2's results). Verify with the scenarios:
  - Accepted change is archived on its branch
  - Branch moved after acceptance escalates
  - Repeated archive adds no commit
  - Unfinished tasks are not archived
  - Archive refused by OpenSpec escalates

  Verify too that the archive runs with `TZ=UTC`, `NO_COLOR=1` and stdin closed, and that a test run with `TZ=Pacific/Kiritimati` still names the folder by the UTC date.
- [x] 6.2 Write failing tests, then the `merge` handler: the target's named checks on the archive commit, exit 24 while one is pending, the 60-minute limit, the guarded merge, and each escalation (`design.md`, decision 12). Verify with the scenarios:
  - Merge waits for the target's checks
  - Failed check after the archive escalates
  - Owner push after the archive escalates
- [x] 6.3 Write failing tests, then the follow-up archive pull request after a merge by hand (`design.md`, decision 18). Verify with the scenarios:
  - Hand merge gets an archive pull request
  - Change archived by hand needs no follow-up
- [x] 6.4 Write failing tests, then `prepare-prod` and `check-prod`: the default branch's head that contains the merge, the production deploy's input, the smoke check against `prod`, the escalation with no classifier or second deploy, the release comment and the pull request's body, and `freeTest` on `released` and `rejected` only, not on the merge (`design.md`, decisions 6 and 13). Amend ADR 0018. Verify with the scenarios:
  - Merged change is deployed to production
  - Production deploy carries a later merge
  - Failed production deploy escalates
  - Release is reported
  - Factory merge keeps test until released
  - Merged pull request frees test
- [x] 6.5 Update `docs/m4-review-preview-qa-release.md` (sections 2, 4, 6, 7, 8, 10 and 11: acceptance as an approval, the reviewer's mapping of a revision, every merged pull request released, `test` held through Release, the named merge checks, production from the default branch's head) and the brief (sections 3 and 7). Verify the doc's sections 6 and 7 match `design.md`, decisions 1 to 20.

## 7. Commands and resuming

- [x] 7.1 Write failing tests, then `releasing` in the busy states, `/status` at acceptance and in Release, `/abort` at acceptance, and the replies for `released` and `rejected`. Verify with the scenarios:
  - Command while releasing gets the busy reply
  - Status at acceptance
  - Status while releasing
  - Abort at acceptance frees test
  - Abort with nothing running is answered
  - Revise after release is answered
- [x] 7.2 Write failing tests, then Adopt's entries `acceptance` (to Review) and `release` (to AcquireRelease), with each Release step skipping what is done, a merged pull request entering Release from any state, an owner push in `releasing` entering Review, and `/resume`'s answers for a merged pull request on a closed issue and for `released` and `rejected` (`design.md`, "Commands and resuming"). Amend ADR 0016. Verify with the scenarios:
  - Resume after an abort at acceptance deploys and asks again
  - Resume in release skips what is done
  - Resume after a failed production deploy deploys again
  - Resume of a merged escalated release starts it
  - Resume after release is answered

## 8. State machine and stack

- [x] 8.1 Write failing tests, then in `state-machine.ts` and its diagram: AwaitAcceptance and AcceptanceDecision, Triage, AcquireRelease, Archive, Merge and WaitMerge, PrepareProd, SynthProd, DeployProd and CheckProd, Released, CheckQA's exit 0 to AwaitAcceptance, AdoptExit's new entries, and exit code 24 (`design.md`, "Flow" and "Exit codes"). Amend ADR 0002. Verify the tests cover every route of the flow, the synth and deployer tasks' crash retries, that states pass only pointers, and the scenarios:
  - Acceptance decision routes the execution
  - Revised change is accepted again
  - Second release waits for the first
- [x] 8.2 Write failing tests, then the stack: the state machine's new states on the existing task definitions, and no new task definition, image, secret or IAM beyond the state machine's own. Verify the infra tests pass, and that the synthesised template's only changes are the state machine, its role and the images.
- [x] 8.3 Write ADR 0020, acceptance and release (`design.md`, "Decisions that need an ADR"). Verify it records decisions 1 to 6 with their rejected alternatives, and decisions 11 to 16.

## 9. Gates

- [x] 9.1 Run `pnpm gates coverage --change add-acceptance-release --tests factory --tests infra`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.
  - 2026-12-13, at `bb2bff6`: all three pass. Coverage: every scenario has a test. `pnpm check`: 1741 tests in 99 files, specs 9 passed. `pnpm test:docker`: 22 tests in 4 files.

## 10. In the cloud

- [x] 10.1 `pnpm infra:diff` with the owner, with no execution running. Verify it shows new images and the state machine, and no replacement of a stateful resource. Deploy once the owner confirms it.
- [x] 10.2 With the owner, before the exit run:
  - the owner deploys `vocab`'s `master` to production by hand (`design.md`, decision 2), and `https://api.vocab.logtion.app/health` answers with `master`'s head
  - `vocab`'s leftover pull requests #40, #44 and #45 are closed, each once the owner confirms it
  - `test` is free, and no work item is open in `awaiting-acceptance`
- [x] 10.3 M4's exit run (`docs/m4-review-preview-qa-release.md`, section 14), on the upload of `vocab.db` with a minimal UI: an issue the owner files and labels. Before filing it, check that the upload's schema and API fall inside the build roles' writable paths. Record the executions, times, turns and cost in `design.md`, "Exit run". Verify that:
  - **the seeded bug:** once the work item reaches Build, the owner `/abort`s it, pushes a commit with a deliberate UI bug, and `/resume`s it. The reviewer or QA catches it, a fix round removes it, and a later QA run is clean on both viewports
  - **the lock:** while it holds `test`, a second labelled issue that reaches AcquireTest waits, and gets `test` when the first is freed
  - **owner QA:** the owner tries the change on `test.vocab.logtion.app`, sends one `/revise`, which reopens the tasks the reviewer names and comes back for acceptance, then `/approve`s
  - **released:** the archive commit is on the branch, the factory merges once `check` passes, `VocabApp-prod` is deployed, the smoke check passes on `https://api.vocab.logtion.app/health` with the merge commit, `openspec/specs/` on `master` reflects the change, the issue's last comment names the release, and `test` is free
  - Result (13 and 14 December 2026, `vocab` #49 and #50): all four verified, in `design.md`, "Exit run", with three findings left for a follow-up.
- [x] 10.4 Update `CLAUDE.md`: the M4 status, acceptance and Release under "Cloud runs" (the commands at acceptance, rejection by a closed pull request, merges by hand, the named merge checks, the production deploy's files and logs), and the App's new permissions and event. Verify every command and path it names exists.

## Workflow follow-up

- This change's exit run is M4's exit. Archive M4's changes when M4 exits, in this order, since each MODIFIED requirement starts from the one before:
  1. `add-reviewer`
  2. `add-test-deploy`
  3. `add-qa-explorer`
  4. `add-contract-tasks` and `add-cloud-subscription-auth`
  5. `add-acceptance-release`
- Settle M4.5 with the owner (section 12), with QA's `num_turns` above `maxTurns` added to it.
