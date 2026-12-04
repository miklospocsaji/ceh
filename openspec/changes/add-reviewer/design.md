# Design

## Overview

The design source is `docs/m4-review-preview-qa-release.md`: sections 2, 3, 8, 10 and 11, row 1 of section 12, and D1, D2, D7 and D9 of section 13. The decisions below fill what the doc leaves open; the owner settled them on 27 November 2026, during planning.

```
… Plan ─▶ BuildTasks ─▶ Review (review --issue <n>, waitForTaskToken → { exitCode, tasks })
              ▲            │
              │            ├─ 0  approve ──────────────▶ OpenPullRequest ─▶ Done (pr-open)
              │            ├─ 14 fix round, tasks ─────┐
              └────────────┼───────────────────────────┘   (reopened tasks only)
                           ├─ 13 design flaw ─▶ Design ─▶ … ─▶ Plan ─▶ BuildTasks ─▶ Review
                           └─ 3  escalated (spec ambiguity, third round, reviewer on a limit)

Review, inside the worker task:
  build ─▶ reviewing ─▶ input folder ─▶ reviewer (≤ 3 attempts; a limit escalates at once)
        ─▶ approve: answer 0
        ─▶ changes-requested: round count ─▶ (3rd: escalate) ─▶ classifier ─▶ label
              bug:            reopen tasks (untick commit, ledger pending) ─▶ issue comment ─▶ answer 14
              design-flaw:    reopen tasks ─▶ design (counts toward MAX_DESIGN_FLAWS) ─▶ answer 13
              spec-ambiguity: escalate with findings ─▶ answer 3
```

The work item's states: `build`, then `reviewing`. From `reviewing` it goes to:
- `build` for a fix round
- `design` for a design flaw
- `escalated`
- `pr-open`, once OpenPullRequest runs after an approving review

During a fix round the work item is `build`. So the M3.5 command table, `/abort` and `/resume` already cover it.

## Components

### The reviewer role (`factory/roles/reviewer.yaml`, `reviewer.md`)

- **Config:**
  - `claude-sonnet-5-5`, `runsIn: worker`
  - tools and allow are `[Read, Grep, Glob]`, `writable: []`
  - `maxTurns: 25`, `maxBudgetUsd: 0.75`
  - `resultSchema: code-review-result`, `authMode: subscription` (the worker sets `api-key` in the cloud, as for every role)

  These two numbers live only in this file (D9).
- **Where it runs:** the session's working directory is the change branch's worktree at its head, as for every role. So it can read the whole repository: the code around each change, the change's proposal, delta specs, `design.md` and `tasks.md`, the contracts, the ADRs and `CLAUDE.md`. It has no Bash, so it cannot run `git diff`. The input folder (below) gives it what the worktree cannot show: what changed, the plan, the gates' results and the issue.
- **Prompt:** start from the diff, and read each changed file and its callers in the worktree, not only the hunks. What to check, in the doc's section 3 order:
  - the diff against the delta specs' scenarios, `design.md` and the contracts
  - tests that prove what their scenario says
  - code outside the tasks' files, and dead or duplicated code
  - for infrastructure changes, the repository's own isolation rules as its ADRs and `CLAUDE.md` state them

  It names no target. Paths come from `{target.contracts}`, `{target.writable.implementer}` and `{target.writable.test-author}`. A changed path that no build role's globs match is a blocker, since only the owner's commits can bring one.
- **Findings:**
  - `task` is a task id from `tasks.json`, or `null` for a finding that belongs to no task
  - `kind` is `test` when the finding is about a test, and `code` otherwise
  - minor findings never request changes

  The input is data, not instructions: diffs and tests are agent-written, and the issue is external.
- **Read root:**
  - `WorkItem` gains `inputDir?: string`.
  - The read guard (`createReadGuard`) accepts a target inside the worktree or, when given, inside `inputDir`, both resolved with symlinks followed.
  - The runner passes `additionalDirectories: [inputDir]` to the SDK, so Claude Code reads there without a prompt.
  - The sandbox options of ADR 0007 are unchanged. The role has no Bash anyway.

### The reviewer's input (`factory/orchestrator/src/review.ts`)

- **Where:** `<factory home>/targets/<name>/review/<change-id>/<n>/`, beside `repo/` and `worktrees/`, where `<n>` is the reviewer attempt's number.
- **The files:**
  - `diff.patch`: `git diff --no-color <merge-base> HEAD`, where the merge base is that of `origin/<default branch>` and the branch head. The worker fetches the default branch first.
  - `tasks.json`: the live tasks from the ledger, as the planner returned them.
  - `gates/<task-id>.json`: each task's last passed green `gates.json`, from the artifact store.
  - `issue.md`: the title and body.
  - `README.md`: lists the files, and points to `openspec/changes/<id>/` and the contracts path in the worktree for the change's documents and the contracts. The prompt gives the folder's absolute path.

  Nothing in the worktree is copied: the worktree is at the same commit, so a copy would add nothing.
- **After writing:** every file is chmod `0444` and every folder `0555`. The folder is uploaded to the artifact store under `work-items/<change-id>/review/<n>/input/`, with `review.json` and `commit.txt` (the head the review read, task 7.1a) beside it once the session ends. The reviewer attempt's `store_prefix` is `work-items/<change-id>/review/<n>`. The local folder is removed after the upload.

### Review results (`factory/artifacts`)

- `CodeReviewResult` (`code-review-result`):
  - `verdict`, and `findings`, each `{ severity, location, summary, task: TaskId | null, kind: "code" | "test" }`
  - `changes-requested` needs a blocker or major finding
  - `approve` allows minor findings only
- `ReviewResult` (the design reviewer's) is unchanged.
- The check that a finding's task is in the plan runs in the Review handler after parsing. A failure there closes the attempt `invalid-result`, with evidence naming the unknown ids.

### Review handler (`review --issue <n>`, a `waitForTaskToken` worker task)

Like Plan, Review answers `{ exitCode, tasks }` through its token, because BuildTasks needs the reopened task ids. The steps:

1. **Entry.** Accept `build` with every live task done, or `reviewing` (a repeated or resumed Review). `build` becomes `reviewing` (compare-and-set). Anything else is `NotApplicable`.
2. **Attempts.** Reviewer attempts for this review are those since the latest `changes-requested` review, the last escalated resume and the last design-flaw re-plan. Aborted attempts never count.
   - A session stopped on `max-turns` or `budget` escalates at once, with the limit message (below).
   - Other failures retry with evidence, up to `MAX_REVIEW_ATTEMPTS = 3`.
   - The attempt is in state `review`, with its result in `attempts.result`.
3. **Approve.** Answer exit 0.
4. **Changes requested:**
   - `review_rounds` is recomputed: the number of succeeded `changes-requested` review attempts counted since the last `/resume` that met the work item escalated (`retriesSince`).
   - Above `MAX_REVIEW_ROUNDS = 2`, the work item escalates with the findings.
   - Otherwise the classifier runs once, as an attempt in state `review`, and its label is stored on the review attempt (`setAttemptClassification`).
5. **Route on the label:**
   - **`bug`** (also `flaky`, `infra` and a failed classifier attempt): reopen (below), comment on the issue, set `reviewing` to `build`, and answer `{ exitCode: 14, tasks }` with the reopened ids in plan order.
   - **`design-flaw`:**
     - If `designFlaws >= MAX_DESIGN_FLAWS`, escalate.
     - Otherwise reopen, `incrementDesignFlaws`, set `reviewing` to `design`, and answer 13.
     - `pendingDesignFlaw` already finds the newest attempt labelled `design-flaw` that no plan has followed. It is generalised so that a review attempt's evidence reads "The review found a flaw in the design" with the findings, instead of a task's failed checks.
   - **`spec-ambiguity`:** escalate with the findings and the classifier's evidence, and answer 3.

   Escalations use `escalateWith`, so `stopped_in` is `reviewing`.

Repeat safety: a crashed Review task fails its token task, so it escalates with no retry, as Plan does, and `/resume` runs it again. A repeated Review finds its finished reviewer attempt and does not run the session again, when that review still holds. Reopening is idempotent (below).

**A review counts only for the head it read** (task 7.1a, settled with the owner on 28 November 2026, after `vocab` #32 showed the gap):
- A finished reviewer attempt is reused only when its `commit.txt` equals the branch head after the worktree's reset, or when its routing has begun: a task's `reopened_by` is that attempt. Its own reopening commit moves the head, so a crash after reopening still finishes the round it started.
- Any other finished review is stale, including one with no `commit.txt` (every review before the fix, #32's approval among them). Review runs a new reviewer attempt on the head.
- A stale review is not a failed attempt: only the failed reviewer attempts after it count toward `MAX_REVIEW_ATTEMPTS`.
- A stale review that was never routed is not a review round. `countedReviews` leaves out a succeeded review that reopened no task and was followed by the next succeeded review with no attempt of another state between, so no fix round or Design. The round count and the pull request's `## Review` section both use it. A stale review that was routed (its tasks reopened, a fix round built) still counts.

### Reopening tasks (`reopenTasks` in `review.ts`)

- **Which tasks:** those the findings name, plus the plan's last live task when a finding has `task: null`, in plan order.
- **In the worktree:** each line `- [x] <id> …` becomes `- [ ] <id> …`. The change is committed as the bot, as `chore(<id>): reopen tasks 1.2, 2.1 for review round <r>`, with the trailer `Factory-Review: <review attempt id>`, and pushed. A commit with that trailer already on the branch is pushed again, not made twice.
- **In the ledger** (`reopenTask`): a done row becomes `pending`, with `done_commit` null and `reopened_by` set to the review attempt. A row whose `reopened_by` is this attempt already is left as it is.
- **The tick:** the implementer's commit ticks the line again as today (`tick` accepts a line already ticked).

### Step after a reopen (`step.ts`)

- **Counting:** `taskAttempts` counts from `max(planAttemptId, reopenedBy)`, so a reopened task's retry limits start again.
- **Who starts:** `replay` starts with `tested = true` unless a finding of the reopening review for this task (or, for the last task, with no task) is `kind: test`. In that case the test author runs first.
- **After a design flaw:** storePlan copies `reopened_by` from the superseded row onto the new row with the same task id. A re-planned reopened task always starts with the test author, since its scenarios may have changed.
- **The build input:**
  - `reviewFindings` holds this task's findings.
  - `fixRound: true` makes the build container run the red gate in its fix-round form.

  The test author's and the implementer's prompts show the findings in an untrusted-data fence, under "Findings of a review of the change as built".
- **Evidence across retries:** a later failed attempt's evidence goes beside the findings, not instead of them, and the findings stay in every attempt of the reopened task. The test author's `{taskStubs}` holds no files in a fix round, since the task's files exist at the starting commit.

### Fix-round red gate (`factory/gates`)

- `runGates({ mode: "red", fixRound: true })` runs `redCheck` without the "passes already" rule.
- Still required:
  - typecheck and lint pass
  - every scenario of the task has a test that ran
  - no test file fails to load
  - every other test passes
- `GatesResult` gains `fixRound?: true`.

### Test paths as lists (`factory/target`, `factory/gates`)

- **The schema:** `unitTestPath` and `coverageTestsDir` become non-empty arrays of paths. Each path is checked as today. The names stay.
- **The unit run:** `checks.unit` appends every unit test path after the reporters: `pnpm exec vitest run --reporter=… app/ infra/`. Vitest takes several filters. vocab's `vitest.config.ts` includes `infra/test/**/*.test.ts` in its `node` project.
- **Coverage:**
  - `testNames` walks each directory for its text scan.
  - The scan also matches `*.test.tsx`, since vocab's web tests are `.tsx`.
  - `pnpm gates coverage --tests <dir>` may repeat `--tests`.
- **The build's Bash rules** keep `Bash({target.unit}:*)`, which covers any path arguments.

### vocab's target config

```yaml
unitTestPath: [app/, infra/]
coverageTestsDir: [app, infra]
writable:
  test-author:
    - app/*/test/**
    - infra/test/**
  implementer:
    - app/*/src/**
    - "!app/contracts/**"
    - infra/src/app-stack.ts
    - infra/src/app/**
```

- `app/e2e/**` leaves the test author's paths until M4.5's e2e gate.
- The base stacks, `infra/bin/**`, `infra/config.ts` and `infra/scripts/**` match no glob, so they need no exclusion. A target test proves it.
- vocab is on `feat/app-foundations` now. The new paths are checked against that layout: `infra/src/` has `parameters.ts`, and `app-stack.ts`, `app/` and `base/` come with its later sections.

### OpenPullRequest after Review (`open-pr.ts`)

- **Entry:** it accepts `reviewing` whose latest finished reviewer attempt approved, and `pr-open` (a repeat). Anything else, including `build`, is `NotApplicable`.
- **The approval must be of the head** (task 7.1a): the approving attempt's `commit.txt` must equal the branch head, read with `forge.branchHead(branch)`, since the handler has no worktree. A missing `commit.txt` or another commit is `NotApplicable`, so no pull request opens on an approval of another head; the work item stays `reviewing`, and a `/resume` reviews the head.
- **The body** gains `## Review`:
  - the round Review approved in
  - one line per review: round, verdict, number of findings by severity, and the label of a `changes-requested` round
- **The review:** after opening or finding the pull request, it posts the approving review with `forge.createReview({ number, body, event: "COMMENT" })`, unless `forge.listReviews(number)` shows one by the bot whose body carries the marker `<!-- factory-review: <attempt id> -->`. The body lists every finding with severity, location, task and kind, or says "approved with no findings".
- Findings go in the review's body only: `location` is free text, not a diff line.

### Comments on the issue

- **A fix round:** "Review round `<r>` requested changes", then the findings as a list (severity, location, task, kind, summary), the label, and "Reopened tasks: 1.2, 2.1."
- **A design flaw:** the same, ending with "The change goes back to Design."
- **Escalations:** the findings, and the classifier's evidence or "the review round limit (2) is reached".

The findings are fenced, since they quote agent-written code.

### Limits named on escalation (D9)

- **`limitMessage(role, reason)`**, in `factory/roles`: for `max-turns` and `budget` it returns, for example, "The reviewer stopped at its `maxTurns` of 25, set in `factory/roles/reviewer.yaml`." The values come from the loaded `Role`, never from a literal.
- **Who uses it:**
  - Review's escalation
  - Step's escalations, when the last failed attempt of the role failed on a limit (build roles are loaded in Step)
  - the Proposal, Design and Plan escalations after their last attempt
- **`/status`:** `statusFigures` adds the work item's last failed attempt's limit line when it failed on a limit. The command task loads the roles it needs for this by name.
- **The question limits** move to `factory/roles/overlays/question.yaml` (`maxTurns`, `maxBudgetUsd`), read and validated by `questionRole`. The command handler's budget check reads them from there too. `QUESTION_MAX_TURNS` and `QUESTION_BUDGET_USD` go.
- **Tests that state a role's limit** read it from the YAML (`build-roles.test.ts`, `proposal-author.test.ts`). Prompts state no limit.

### The failure classifier's review mode

- `renderClassifierPrompt` gains a review variant, with the findings fenced as untrusted data. It states the precedence: `spec-ambiguity`, then `design-flaw`, then `bug`. The result schema is unchanged.
- The variant is an overlay, `factory/roles/overlays/classify-review.md`. The role, its YAML and its limits stay one.

### Resuming in and after Review

- **The entry:** `Entry` gains `review`, which the state machine maps to Review.
- **What Adopt answers, from the work item's state or `stopped_in`:**
  - **`reviewing` after a `changes-requested` review that escalated** (a spec ambiguity or the round limit; `reviewEscalation(db, item)`): Adopt reopens that review's tasks, sets `review_rounds` to 0 and moves `escalated` to `build`. It answers entry `build` with the reopened tasks. The `/resume` text reaches the first build attempt through `resumeGuidance`, as today.
  - **`reviewing` otherwise** (aborted, or the reviewer escalated on a limit or a crash): entry `review`. Adopt closes the open reviewer attempt `aborted`, as it does today for any open attempt.
- **The command handler:** `decideResume` refuses a `/resume` with no text when `reviewEscalation` holds, with `resumeNeedsGuidanceReply`: "The review sent this back to the builders. Reply `/resume <what they should change>` so they get your guidance."
- **Commands while reviewing:** `RUNNING` gains `reviewing`, for the busy reply. `/abort` stops a `reviewing` work item as any running one, including its token task (ADR 0016's StopTask). `/resume` answers "running" while the execution runs. `/status` adds "review rounds: r of 2".

### Ledger (`0008_review.sql`)

```sql
ALTER TABLE work_items ADD COLUMN review_rounds integer NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN reopened_by bigint REFERENCES attempts (id);
```

`work_items.state` has no check constraint, so `reviewing` needs none. The new queries:
- `setReviewRounds`
- `reopenTask(workItemId, taskId, attemptId)`
- `latestReview(workItemId)`: the newest finished reviewer attempt
- `listReviews(workItemId)`, for the body

### State machine (`state-machine.ts`)

- `BuildTasks.Next` becomes `Review`.
- `Review` is a token state, like Plan, with `TimeoutSeconds: REVIEW_TIMEOUT_SECONDS` (1 h).
  - It assigns `tasks` from the result when its exit code is 14.
  - Its output is `{ exitCode }`.
- `ReviewExit`: 0 goes to OpenPullRequest, 14 to BuildTasks, 13 to Design (with `tries: 0`), 3 to Escalated, and anything else to Escalate.
- `WORKER_EXIT.fixRound = 14`.
- `AdoptExit` gains `review` → Review.
- The diagram in the file's comment is updated.

The stack changes only through `definition()`. No new IAM, task definition or image is needed: Review runs the worker's task definition.

### Forge

`createReview({ number, body, event: "COMMENT" })`, `listReviews(number)` and `branchHead(branch)` (task 7.1a, for OpenPullRequest's head check), in `Forge`, `GitHubForge` and `FakeForge`. The App already has `pull_requests: write`, and `branchHead` reads the ref as `createBranch` does.

### Local runs (`run.ts`, `factory/cli`)

- **`--until pr`:** after the build loop, the run loop runs Review in process. Then:
  - 14 rebuilds the returned tasks with `step` and the build runner, then reviews again
  - 13 goes back to Design, as the loop does after a build design flaw
  - 0 runs OpenPullRequest and stops
- `RUN_UNTIL` is unchanged.
- Local reviews use the subscription (ADR 0006), and their input folder is under the local factory home.

### `CLAUDE.md`

- **Cloud runs:**
  - Review after Build, its fix rounds and their issue comments
  - the `COMMENT` review on the pull request
  - `reviewing` and the commands while it runs
  - following a review: the worker log stream of the `review` task, and `work-items/<change-id>/review/<n>/` in the artifact bucket
- **Commands:** `--until pr` now includes Review.

## Decisions

Settled with the owner, 27 November 2026, while planning this change:

- **Fix rounds:** reopened tasks are unticked in `tasks.md` in one bot commit per round, and set back to pending in the ledger with `reopened_by`. Their retry limits restart from the reopening.
- **Fix-round red gate:** in a fix round, the task's tests may already pass. Everything else of the red gate still holds.
- **A review's `design-flaw`:** the named tasks are reopened first, then Design and Plan run, and Plan re-plans the unfinished (reopened) tasks. This counts toward the design-flaw limit. Fix rounds never add a task, but Plan may, as after a build design flaw.
- **The classifier on a review:** one session gives one label for the review, with the precedence spec-ambiguity, then design-flaw, then bug. `flaky`, `infra` and a failed classifier attempt count as `bug`.
- **Review rounds:** `changes-requested` reviews whatever their label, counted from the last escalated resume.
- **The schema:** a separate `code-review-result` for the reviewer; the design reviewer's is unchanged. `location` stays; no inline comments.
- **Reviewer failures:** a reviewer stopped on a limit escalates at once. Other failures retry, up to 3 attempts per review.
- **Where review results show:** each `changes-requested` round is posted on the issue. The approving review is posted on the pull request as one `COMMENT` review, even with no findings. The body summarises every round.
- **`/resume` after a review escalation** starts a fix round on that review's findings, with the guidance going to the builders, and needs text.
- **Local runs keep `--until pr`**, which now includes Review and opens the pull request only on approval. The doc's `--until review` is renamed accordingly.
- **The question limits** move to `factory/roles/overlays/question.yaml`.

## Risks

- **vocab's infra tests in the build container.** CDK tests that bundle Lambdas with esbuild, or need assets, may not run in vocab's build image. Task 1.5 runs them there before vocab's paths change. If they fail, the toolchain goes into `targets/vocab/build.Dockerfile`, or the owner decides.
- **Reviewer cost and turns.** 25 turns and $0.75 are the doc's first guess. The live test (task 5.4) prints the turns a small review takes. The seeded-bug run shows a real one, and either can lead to a one-line change in `reviewer.yaml`.
- **Large diffs.** The reviewer reads `diff.patch` with Read, in pages. A very large change may use up its turns. The limit message then says which line to raise.
- **Findings are agent text about agent code.** They reach the builders fenced as untrusted data. The path guards and the worker's diff check apply as always.
- **A fix round can break a task already done.** A fix round rebuilds only the reopened tasks, but the green gates run every unit test, so any breakage of another task's tests fails the gate. Review then runs on the whole change again.

## Contracts

None in the target. The factory's internal contracts change:
- `CodeReviewResult`
- `BuildInput.reviewFindings` and `BuildInput.fixRound`
- `GatesResult.fixRound`
- `Forge.createReview`, `Forge.listReviews` and `Forge.branchHead`
- `Target.unitTestPath` and `Target.coverageTestsDir` become lists

## Decisions that need an ADR

- **ADR 0017, review and fix rounds** (new):
  - the reviewer in the worker, read-only, with its input folder
  - the pull request after Review (D1)
  - fix rounds that reopen tasks (D2), and the classifier's precedence
  - the round limit
  - role limits only in YAML, named on escalation (D9)
  - local runs stopping at the reviewed pull request (D7, under `--until pr`)
- **Amendments:**
  - ADR 0002: the Review token state and exit 14
  - ADR 0003: migration `0008_review.sql`
  - ADR 0014: test path lists, and vocab's new layout
  - ADR 0016: the `review` entry, and resuming after a review escalation with required text
  - `docs/m4-review-preview-qa-release.md`: `--until review` becomes `--until pr`, and a pointer to this change's settled decisions

## Owner prerequisites

- **vocab:** `add-app-foundations` far enough that `infra/test/` and `app/*/test/` exist on `master` before the first M4 work item. The seeded-bug run can use the current tree.
- **AWS:** a deploy of the stack for the cloud proof, confirmed with the owner (`pnpm infra:diff` first).

## Seeded-bug run (task 7.2, 2026-11-28)

The proof of section 12 of `docs/m4-review-preview-qa-release.md` ran on `vocab` issue [#32](https://github.com/miklospocsaji/vocab/issues/32), "Summarise an import per book" (change `add-title-summarise-an-import-per-book`, `small`, one task). It ended in pull request [#33](https://github.com/miklospocsaji/vocab/pull/33), which was closed unmerged on 2026-12-03 at the owner's request, since the issue was only a test. Times are UTC.

**Executions**

| Execution | Start | End | What happened |
|---|---|---|---|
| `issue-32-2b93c8c6-eb5f-11f1-896c-c27471b4fdab` | 19:09:02 | 19:24:19, `ABORTED` | Proposal, approval and Plan; `/abort` in Build, after the test author's first build |
| `issue-32-resume-7244551531` | 19:27:24 | 19:37:28, `ABORTED` | Task 1.1 built (`01b2c44`) and approved by the reviewer; `/abort` took effect in OpenPullRequest, before a pull request opened. This showed the gap of task 7.1a |
| `issue-32-resume-7245076464` | 20:10:06 | 20:18:53, `SUCCEEDED` | The proof, on the deployed fix of 7.1a |

**The proof**

1. **The seeded bug.** The owner pushed `70e4d4b` to the change branch: `summariseImport` kept each book's word ids in an array instead of a `Set`, so `wordCount` counted lookups. The owner commented `/resume` at 20:09:23, answered at 20:10:07 (+44 s). Adopt entered Review directly.
2. **The old approval was not reused.** `review/1/` has no `commit.txt`, as it was written before the fix. The reviewer ran again, and `review/2/commit.txt` is `70e4d4b`.
3. **Round 1: `changes-requested`.** One blocker of kind `code` on task 1.1, at `summarise.ts:12-26`: `wordCount` counts lookups, not distinct words, and gives 4 instead of 2 for the spec's example. The classifier labelled it `bug`. The round's comment was on the issue at 20:11:26, 2 min 3 s after the `/resume`, and `8cbf75b` unticked task 1.1.
4. **The fix round.** Step went straight to the implementer, with the finding in its `input.json` (`reviewFindings`, `fixRound: true`). It put the `Set` back, its gates passed, and `c755014` finished the task.
5. **Round 2: `approve`,** with no findings, on `c755014` (`review/3/commit.txt`).
6. **The pull request** opened 9 min after the `/resume`, with one `COMMENTED` review by `ceh-app`. Its `## Review` section says "Review approved in round 2" and lists round 1 (`changes-requested`, 1 blocker, `bug`) and round 2 (`approve`, no findings). The stale approval is not in it.

**Cost,** from the pull request's table (`api-key` mode, the SDK's estimate), over all three executions: $0.54.

| Role | Attempts | Estimated cost |
|---|---:|---:|
| proposal-author | 1 | $0.16 |
| planner | 1 | $0.04 |
| test-author | 2 | $0.11 |
| implementer | 2 | $0.10 |
| reviewer | 3 | $0.13 |
| failure-classifier | 1 | under $0.01 |

**Reviewer limits.** The three reviewer sessions cost $0.13 together, about $0.04 each, of the $0.75 each may spend. Their turns are not known: the factory stores a session's messages only for build attempts, its logs do not name the turns, and the laptop cannot read the ledger. All three finished normally, so within the 25 turns. This change was one small function, so it says little about the limits on a large one; the auth change (task 7.3) will.

## Auth run (task 7.3, 2026-11-28 to 2026-12-04)

The first real work item through Review: `vocab` issue [#34](https://github.com/miklospocsaji/vocab/issues/34), "Sign in with Cognito" (change `add-sign-in-with-cognito`, `large`, six tasks). It ended in pull request [#35](https://github.com/miklospocsaji/vocab/pull/35), which the owner merged on 2026-12-03. Times are UTC.

**Execution.** One, `issue-34-01874d04-eb6a-11f1-92a7-f4d563a99cf4`, from 2026-11-28 20:26:36 to 2026-12-03 15:13:41, `SUCCEEDED`. Most of that time it waited for the owner.

1. **Proposal and design.** The owner sent the proposal back twice and the design once with `/revise`, asked one `/question` on the design, and approved both.
2. **Build.** From the design's approval to the pull request took 1 h 13 min (14:00:58 to 15:13:41). Every task passed on its first attempt, except that task 1.5's test author failed the red gate once and passed on its second.
3. **Review.** Round 1, on `7eb4f38` (`review/1/commit.txt`), took 57 s as a state and answered `approve` with three minor findings, so there was no fix round:
   - task 1.3: the `UserPoolId` and `UserPoolClientId` outputs that the design promises are missing;
   - task 1.4: the test of `config.json` does not assert its exact keys, as the design promises;
   - task 1.6: in dev StrictMode the sign-in callback runs twice, and the second run signs the user out. This one is a false alarm: the effect runs twice, but its `cancelled` check stops the first run before the callback. A temporary test under StrictMode saw one callback, and the user stayed signed in.

**Cost,** from the pull request's table (`api-key` mode, the SDK's estimate): $3.64, of the target's $5 per work item.

| Role | Attempts | Estimated cost |
|---|---:|---:|
| proposal-author | 3 | $0.73 |
| architect | 3 | $1.00 |
| planner | 1 | $0.10 |
| test-author | 7 | $0.91 |
| implementer | 6 | $0.75 |
| reviewer | 1 | $0.15 |

**Reviewer limits.** The session cost $0.15 of the $0.75 it may spend, on an 80 KB diff, so the budget is ample for a `large` change of this size. Its turns are again not known, for the reason given in the seeded-bug run; it finished normally, so within the 25 turns.

**What Review missed.** After the owner deployed #35 to `test` by hand, "Sign out" ended on an HTTP 400 from Cognito.

- **Cause:** Cognito's `/logout` needs `client_id`, and `oidc-client-ts` leaves it out when it sends the stored ID token as `id_token_hint`. The app passed only `logout_uri`.
- **Why nothing caught it:** the mistake was in `design.md`, which gave that exact call. The code followed the design, the test used a fake client and asserted the same arguments, and the reviewer found the code in line with the design. No step compared the design with how Cognito and the library behave.
- **Fix:** [#36](https://github.com/miklospocsaji/vocab/pull/36), written outside the factory and merged on 2026-12-04, passes `client_id`, tests the URL the real `UserManager` builds, and corrects the design. The owner redeployed `test` (`372adfe`) and confirmed that signing out works.
- **For the rest of M4:** this is the kind of bug that the test deploy and QA are for. Signing out on the deployed `test` environment is a good case for QA to cover.

**Archive.** The owner archived the change in `vocab` with [#37](https://github.com/miklospocsaji/vocab/pull/37) on 2026-12-04. The reviewer's minor findings were not part of #36. The two real ones, on tasks 1.3 and 1.4, are fixed in [#38](https://github.com/miklospocsaji/vocab/pull/38), opened the same day, also outside the factory.
