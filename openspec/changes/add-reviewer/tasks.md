# Tasks

This is M4, change 1 of 4 (`docs/m4-review-preview-qa-release.md`, section 12). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Unit tests run in `pnpm check`, after `pnpm db:up`, with `FakeForge`, fake SDK sessions, fake Step Functions clients and the real local ledger.
- Each task's tests are written first and fail for the right reason before its code is written.
- `pnpm check` is green after every task that writes code.
- No test, code or prompt repeats a role's `maxTurns` or `maxBudgetUsd` (D9); tests read the YAML.
- Every deploy, AWS write and GitHub write is confirmed with the owner first.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests and are not listed below. They must still pass, and the coverage run of task 6.3 checks them:
- Summary comment is posted
- Pull request targets the default branch
- Command while a role runs gets the busy reply
- Status while awaiting approval
- Status during the build
- Status with no work item
- Resume starts a new execution
- Resume while running is answered
- Resume on a closed issue is refused
- Resume with the pull request open is answered
- Resume with no work item is answered
- Resume during the build skips finished tasks
- Resume at an approval asks again
- Resume after approval asks for no second approval
- Resume after an execution failed outside the factory
- Reading a process environment is denied
- Read through a symlink out of the worktree is denied
- Reading inside the worktree is allowed
- Question session cannot write even when asked
- Invalid target config is refused
- Every target in the repository loads
- Scenario without a test fails coverage
- Coverage checks only the given scenarios
- Spec check names the change

## Step 1: Target config and gates

- [x] 1.1 Failing tests in `factory/target` and for `targets/vocab/target.yaml`. Scenarios:
  - Test paths are lists
  - vocab's implementer writes the app stack but not the base
  - vocab's test author writes app and infra tests
- [x] 1.2 Make `unitTestPath` and `coverageTestsDir` non-empty lists in `TargetSchema`, and update `targets/vocab/target.yaml` to `design.md`'s "vocab's target config". Update every reader of the two fields (`targetGates`, the CLI's local target, the build entry point).
- [x] 1.3 Failing tests in `factory/gates`. Scenarios:
  - Gates run the target's commands
  - Coverage finds tests in every test directory
  - Fix-round test that passes already passes the red gate
  - Fix-round red gate still refuses a test that cannot load

  Also: `pnpm gates coverage` takes `--tests` more than once; the text scan finds `*.test.tsx`; `GatesResult` carries `fixRound`.
- [x] 1.4 Write it in `factory/gates`:
  - the unit paths appended after the reporters
  - coverage over every directory
  - the fix-round form of `redCheck`
  - `fixRound` in `GatesResult`
  - repeatable `--tests`
- [x] 1.5 Check vocab's infra tests in vocab's build image (`design.md`, "Risks"). With `pnpm image:build`, run the green gates with `pnpm gates green --target vocab` in a worktree of vocab's `feat/app-foundations`. Do it read-only on vocab: a worktree under the factory home, no push. Record the result here. If `infra/test/` fails for want of a tool, stop and settle it with the owner.

  Result (28 November 2026): green on `feat/app-foundations` at `969b848`, in `ceh-build-vocab:local` built from this step's tree. After `pnpm install --frozen-lockfile`, the gates ran `pnpm exec vitest run … app/ infra/`: 20 test files and 146 tests passed, the six under `infra/test/` included (`app-stack`, `base-stacks`, `stacks`, `scripts`, `db-bootstrap-handler`, `db-bootstrap-statements`), and the web project's `app/web/test/App.test.tsx`. Typecheck, lint and spec passed too. No tool is missing, so `targets/vocab/build.Dockerfile` is unchanged. One test, `committed-fixtures.test.ts`, runs `git check-ignore`, so it needs the clone's git metadata: it passes in the build container's full clone, and in a worktree only when the main clone's `.git` is reachable.

## Step 2: Artifacts and roles

- [x] 2.1 Failing tests in `factory/artifacts`. Scenarios:
  - Approve with a major finding is refused
  - Changes requested with minor findings only is refused
  - Design review findings need no task

  Also: `BuildInput` accepts `reviewFindings` and `fixRound`.
- [x] 2.2 Write `CodeReviewResult` (`code-review-result`) and the build input fields.
- [x] 2.3 Failing tests for the role limits (D9). Scenarios:
  - A changed limit line changes the session
  - Question limits come from their YAML
  - Question session has only read tools

  Rewrite `build-roles.test.ts` and `proposal-author.test.ts` to read each role's limits from its YAML.
- [x] 2.4 Write `factory/roles/overlays/question.yaml`, read and validated by `questionRole`. Remove `QUESTION_MAX_TURNS` and `QUESTION_BUDGET_USD`; the command handler's budget check reads the YAML. Write `limitMessage(role, reason)`.
- [x] 2.5 Failing tests for the read guard and runner. Scenario: Reviewer reads its input folder. Also: the runner passes `additionalDirectories` only when `inputDir` is set.
- [x] 2.6 Write `inputDir` in `WorkItem`, the guard's second root and `additionalDirectories`.
- [x] 2.7 Failing tests for the reviewer and the prompts. Scenarios:
  - Reviewer has only read tools
  - Fix round findings reach the implementer (the build prompt part)

  Also: the classifier's review prompt fences the findings and states the precedence.
- [x] 2.8 Write `reviewer.yaml` and `reviewer.md` (`design.md`, "The reviewer role"), `overlays/classify-review.md` and its prompt variant, and the findings section of the build roles' prompt. The reviewer's prompt starts from the diff and reads each changed file and its callers in the worktree.

## Step 3: Ledger and Forge

- [x] 3.1 Failing ledger tests:
  - migration `0008_review.sql`
  - `reopenTask` sets a done task pending with `reopened_by`, and is idempotent for the same attempt
  - `setReviewRounds`, `latestReview` and `listReviews`
  - `storePlan` carries `reopened_by` onto the re-planned row of the same task id
- [x] 3.2 Write the migration and the queries.
- [x] 3.3 Failing tests, then the code, for `createReview` and `listReviews` in `FakeForge` and `GitHubForge` (an injected `fetch`, as the existing GitHub tests do).

## Step 4: Orchestrator

- [x] 4.1 Failing tests for the reviewer's input folder, on a local bare repository with a default branch and a change branch. Scenario: Reviewer sees the whole repository and what changed.
- [x] 4.2 Write the input folder in `review.ts`: the merge-base diff, `tasks.json`, the last green `gates.json` per task, the issue, `README.md`, read-only modes and the upload to the store.
- [x] 4.3 Failing tests for the Review handler. Scenarios:
  - Review runs after the last task
  - Approving review goes on to the pull request
  - Invalid review is retried
  - Reviewer stopped on a limit escalates at once
  - Finding with an unknown task is refused
  - Review is classified with one label
  - Infra label on a review counts as a bug
  - Finding without a task reopens the last task
  - Fix round is announced on the issue
  - Third changes-requested escalates
  - Spec ambiguity from review escalates
  - Escalation names the reviewer's turn cap
- [x] 4.4 Write the Review handler and `reopenTasks` (`design.md`, "Review handler" and "Reopening tasks"), the issue comments, and the generalised `pendingDesignFlaw`.
- [x] 4.5 Failing tests for Step and Plan after a reopen. Scenarios:
  - Bug finding reopens its task
  - Test finding sends the test author first
  - Fix round adds no task
  - Review design flaw re-plans the reopened tasks
  - Review design flaw counts toward the design-flaw limit
  - Build escalation names the implementer's budget
- [x] 4.6 Write it in `step.ts` and `plan.ts`:
  - counting from `reopened_by`
  - `tested` from the findings' kinds
  - `reviewFindings` and `fixRound` in the build input
  - limit messages in the escalations
  - `reviewing` among Plan's finished states

  Also add limit messages to the Proposal, Design and Plan escalations.
- [x] 4.7 Failing tests for OpenPullRequest. Scenarios:
  - Pull request is opened once
  - No pull request before Review approves
  - Review is posted as a comment review
  - Approving review with no findings is posted
  - Pull request body summarises the review rounds
- [x] 4.8 Write it in `open-pr.ts`: entry from `reviewing`, the review section, the `COMMENT` review with its marker.
- [x] 4.9 Failing tests for commands and resume. Scenarios:
  - Command while reviewing gets the busy reply
  - Status during review
  - Status names the limit of the last failure
  - Resume after a review escalation needs guidance
  - Resume during review runs the reviewer again
  - Resume after a review escalation starts a fix round
- [x] 4.10 Write it:
  - `reviewing` in `RUNNING`
  - the review rounds and the limit line in `/status`
  - `reviewEscalation` and `resumeNeedsGuidanceReply`
  - the `review` entry, and the fix-round entry in Adopt
- [x] 4.11 Failing tests, then the code, for `state-machine.ts`:
  - BuildTasks goes to Review
  - Review's token state, timeout and `ReviewExit` routes (0, 14, 13, 3, other)
  - `tasks` assigned on 14
  - `AdoptExit`'s `review`
  - `WORKER_EXIT.fixRound`
  - the infra stack test's snapshot of the definition

## Step 5: Worker, CLI and local runs

- [x] 5.1 Failing tests, then the code, for `factory-worker review --issue <n>`, which answers through its token like Plan. Also: `factory-build` passes `fixRound` to the red gate and the findings to the build roles' prompt. That finishes the scenario Fix round findings reach the implementer.
- [x] 5.2 Failing tests for the local run loop. Scenarios:
  - Local run reaches the pull request
  - Local run fixes what the review sends back
- [x] 5.3 Write Review into `run.ts` under `--until pr`, with the fix rounds and the design-flaw path, and update the CLI's help text.

  The run loop's Review went in with task 4.8, since OpenPullRequest then refused a work item that Review had not approved; this task added the help text.
- [x] 5.4 `reviewer.live.test.ts` (`pnpm test:live`, never in `pnpm check`). One reviewer session on a fixture change with a seeded bug: a function its scenario says rejects an empty list, but which accepts it. The test passes when the result is `changes-requested` with a finding on that task. It prints the turns and cost, for `reviewer.yaml`'s limits. Confirm the spend with the owner first.

  Result (28 November 2026, two runs the owner confirmed, with the role's own limits in api-key mode): both green. The second run, whose summary the test now also writes to `<tmpdir>/ceh-reviewer-live.json`, took 5 turns and $0.0153 of `reviewer.yaml`'s 25 turns and $0.75. Its verdict was `changes-requested` with two blocker findings on task 1.1: a `code` finding that `importWords` never throws for an empty list, and a `test` finding that the test asserts the opposite of the scenario. The first run's turns and cost were not captured: Vitest printed none of the test's console output, for a reason not found. A review this small leaves the limits far from binding; the seeded-bug run in 7.2 will show a real one.
- [x] 5.5 Rebuild the worker image and the local build image. Check `pnpm test:docker` stays green.

  Result (28 November 2026): `ceh-build-vocab:local` rebuilt; `pnpm test:docker` green, 2 files and 11 tests.

## Step 6: Docs and gates

- [x] 6.1 Write ADR 0017 and the amendments to ADRs 0002, 0003, 0014 and 0016 (`design.md`, "Decisions that need an ADR"). In `docs/m4-review-preview-qa-release.md` and brief section 7, `--until review` becomes `--until pr`.
- [x] 6.2 Update `CLAUDE.md` (`design.md`, "`CLAUDE.md`").
- [x] 6.3 Run `pnpm gates coverage --change add-reviewer --tests factory` and `pnpm check`; both green.

  Result (28 November 2026): coverage passes with every scenario named by a test under `factory/`; `pnpm check` green, 70 files and 1146 tests.

## Step 7: In the cloud

- [x] 7.1 `pnpm infra:diff` with the owner. It should show the state machine's new states and new images, and no replacement of the ledger or any stateful resource. Deploy once the owner confirms it, with no execution paused that must stay unchanged.

  Done by the owner (28 November 2026): the deployed `factory-work-item` has `Review` and `ReviewExit`.
- [x] 7.1a Fix: a finished review counts only for the branch head it read. Found in the first try of 7.2 (28 November 2026).
  - **The gap.** Review reuses a finished reviewer attempt of the current review instead of running the session again (repeat safety, `review.ts`, `review()`), and OpenPullRequest accepts the latest approving review (`open-pr.ts`). Neither checks which commit that review read. An owner push to the change branch after a review, then `/resume`, therefore re-uses the old verdict: the new head is never reviewed, and an approval opens the pull request with the pushed code unreviewed.
  - **How it showed.** On `vocab` #32 (`add-title-summarise-an-import-per-book`, one task), the owner commented `/abort` when the execution entered Review. The reviewer session took about 6 s and approved with no findings (`review/1/review.json`, 19:37:20 UTC); the `command` task took about 30 s to start, so the abort stopped the execution only in OpenPullRequest (19:37:28 UTC), before any pull request opened. The work item is `aborted`, `stopped_in: reviewing`, with task 1.1 done (`01b2c44`). A push of the seeded bug and a `/resume` now would enter Review, reuse that approval and open the pull request.
  - **The fix (agreed with the owner).**
    - Each reviewer attempt gets `storePrefix` = its `work-items/<change-id>/review/<n>` prefix (the column build attempts already use; no migration), and Review writes `<prefix>/commit.txt` with the head the review read (`ReviewInput.commit`), beside `review.json`.
    - Review reuses a finished reviewer attempt only when its `commit.txt` exists and equals the current branch head. A review with no `commit.txt` (every review written before the fix, #32's included) or with another commit is stale: Review runs a new reviewer attempt. A stale review is not a failed attempt and does not count toward `MAX_REVIEW_ATTEMPTS`; a stale `changes-requested` review that was not routed yet is not routed.
    - OpenPullRequest refuses an approving review whose `commit.txt` is missing or differs from the branch head (`NotApplicable`), so no pull request opens on an approval of another head.
    - Check how a stale review should count toward `review_rounds`: a stale `changes-requested` review that was routed (its tasks reopened) still counts; one never routed should not.
  - **Tests first** (orchestrator, on the work-item fixture), then the code:
    - add a scenario to the orchestration delta spec, under "Review checks the built change" or a requirement of its own, such as "Scenario: Review of an older head is not reused" (WHEN a review approved, then the owner pushes a commit to the change branch and the work item is resumed in `reviewing`, THEN the reviewer runs again on the new head, and the pull request opens only on that review's approval)
    - Review reruns the reviewer for a finished review with no `commit.txt`, and for one whose commit is not the head; it reuses one whose commit is the head (the existing repeat test)
    - OpenPullRequest refuses an approval of another head, and one with no `commit.txt`
    - `commit.txt` is written beside `review.json`, and the reviewer attempt names its prefix
  - Update `design.md` ("Review handler", "OpenPullRequest after Review") and ADR 0017 with the rule. Then `pnpm check`, the coverage gate, `pnpm image:build` and `pnpm test:docker`, and a commit.
  - Deploy with the owner (`pnpm infra:diff` first; it should show new images only). #32's execution is aborted, so nothing is paused across the deploy.

  Built and deployed by the owner (28 November 2026), and proved on `vocab` #32 by 7.2's run (`design.md`, "Seeded-bug run"):
  - The rule is in `review.ts` (`reviewedHead`, `countedReviews`, the reviewer attempt's `storePrefix` and `commit.txt`) and `open-pr.ts`. OpenPullRequest has no worktree, so it reads the head with a new `Forge.branchHead`, and it takes the artifact store.
  - The review-rounds question is settled as the bullet above says. `countedReviews` leaves out a stale review that reopened no task and was followed by the next review with no attempt of another state between. The round count and the pull request's `## Review` section both use it.
  - The scenarios are in the delta spec as two requirements, "A review counts only for the head it read" and "A pull request opens only on an approval of the head", since strict validation refused one requirement that long.
  - `pnpm check` green, 70 files and 1158 tests. The coverage gate passes. `ceh-build-vocab:local` rebuilt, and `pnpm test:docker` green, 2 files and 11 tests.
  - In the cloud, the approval from before the fix had no `commit.txt`, so it was stale: after the owner's push and `/resume`, the reviewer ran again on the pushed head, and the old approval counted neither as a round nor in the pull request's `## Review` section.
- [x] 7.2 The proof (section 12): a seeded bug is sent back and fixed in the cloud, on a small `vocab` issue the owner files and labels.

  - During the last task's build, the owner `/abort`s and pushes a commit with a deliberate bug to the change branch, then `/resume`s.
  - The reviewer requests changes naming the bug; the issue gets the round's comment; the named task is reopened and rebuilt.
  - The second review approves, and the pull request opens with one `COMMENT` review and the review section in its body.

  Record the executions, the review rounds, the reviewer's turns and cost, and the pull request in `design.md`. The owner merges or closes the pull request by hand.

  Result (28 November 2026, `vocab` #32, recorded in `design.md`, "Seeded-bug run"): round 1 requested changes with one blocker naming the bug, labelled `bug`; the implementer fixed the reopened task 1.1; round 2 approved, and pull request [#33](https://github.com/miklospocsaji/vocab/pull/33) opened with one `COMMENT` review. $0.54 in total. The owner had #33 closed unmerged on 3 December 2026, since #32 was only a test. Two deviations:
  - The bug was pushed after an abort in Review, not during the last task's build. A resumed build rebuilds the task from the branch head, so the implementer would likely remove a seeded bug before Review sees it.
  - The reviewer's turns are not recorded: only its cost could be read.
- [x] 7.3 Hand over: `vocab`'s auth with Cognito is the next work item, run up to a reviewed pull request that the owner merges and archives by hand. The change stays active until M4 exits.

  Result (28 November to 4 December 2026, `vocab` #34, recorded in `design.md`, "Auth run"): one execution, six tasks, approved in review round 1 with three minor findings (one a false alarm), $3.64 in total. The owner merged pull request [#35](https://github.com/miklospocsaji/vocab/pull/35), deployed it to `test` by hand, and archived the change ([#37](https://github.com/miklospocsaji/vocab/pull/37)). One bug got past the tests and the reviewer: signing out ended on a 400 from Cognito. It was found by hand on `test` and fixed outside the factory in [#36](https://github.com/miklospocsaji/vocab/pull/36).
