# Proposal

## Why

In M3.5 a work item ends at a pull request that no one but the owner has looked at. No agent reviews the whole diff against the specs, the design and the contracts. `vocab`'s ADR 0006 accepts that `test` and `prod` share an account only because a review comes before any test deploy (`docs/m4-review-preview-qa-release.md`, section 3). This is M4's first change (section 12, row 1). After it, `vocab`'s first M4 work item, auth with Cognito, can run up to a reviewed pull request that the owner merges and archives by hand.

## What Changes

- **The `reviewer` role** (section 3):
  - `claude-sonnet-5-5`, with Read, Grep and Glob only. It runs in the worker and has no writable paths.
  - Its limits are one line each in `factory/roles/reviewer.yaml`: `maxTurns` and `maxBudgetUsd`, starting at 25 and $0.75 (D9).
  - Its prompt takes the target's paths as placeholders.
  - It runs in the change branch's worktree at its head, so it can read the whole repository, the change's proposal, delta specs, design and tasks, and the contracts.
  - What the worktree cannot show is written as files into a read-only folder beside the clone:
    - the diff from the merge base with the default branch to the branch head
    - `tasks.json`, the live plan
    - each task's last `gates.json`
    - the issue
- **Review findings name their task and kind.** A new result schema, `code-review-result`, gives each finding a `task` (a task id from the plan, or `null`) and a `kind` (`code` or `test`). The design reviewer keeps `review-result` unchanged.
- **A Review state after BuildTasks**, with the work item `reviewing`. An approving review goes on to OpenPullRequest. On `changes-requested`, the failure classifier labels the review:
  - `bug`: a **fix round**.
    - The named tasks are reopened: unticked in `tasks.md` in one commit, and set back to pending in the ledger.
    - They are rebuilt through Step with the findings as evidence: the test author first if a finding for the task is `kind: test`, then the implementer, then the gates.
    - A finding with no task reopens the plan's last task. Nothing is appended to the plan. Then Review runs again.
  - `design-flaw`: the named tasks are reopened, and the change goes back to Design with the findings as evidence, then Plan re-plans the unfinished tasks. This counts toward the existing design-flaw limit.
  - `spec-ambiguity`: escalates to the owner with the findings.
  - At most 2 review rounds per work item; the third `changes-requested` escalates.
- **Fix-round red gate.** In a fix round, the task's tests may already pass, since its code exists. The red gate still needs every scenario of the task to have a test, no test file to fail to load, and every other test to pass.
- **The pull request opens after Review approves** (D1). The approving review's findings are posted on it as one review with the event `COMMENT`. Its body summarises each review round. Each `changes-requested` round also gets one issue comment with its findings, its label and the tasks it reopened, since no pull request exists yet.
- **Resuming after Review:**
  - A work item stopped in `reviewing` resumes at Review.
  - An escalation that followed a `changes-requested` review (a spec ambiguity or the round limit) resumes as a fix round on that review's findings. The `/resume` text goes to the first build role, and the review rounds start again.
  - That `/resume` must carry text. Without text it is refused, with a reply that asks what to change.
- **Commands while reviewing** (section 11):
  - `/approve`, `/revise` and `/question` get the busy reply.
  - `/abort` stops the review.
  - `/resume` answers "running".
  - `/status` names the review rounds.
- **Ledger** (migration `0008_review.sql`):
  - the work item state `reviewing`
  - `work_items.review_rounds`
  - `tasks.reopened_by`, the review attempt that reopened the task
  - reviewer attempts in state `review`, with `review.json` as their result and their input folder in the artifact store
- **Locally,** `pnpm factory run --until pr` now builds, reviews, runs the fix rounds, and opens the pull request only when Review approves. The name `pr` stays (owner, 27 November 2026). Local runs never go past that point (D7).
- **Role limits live only in the role YAML** (D9):
  - Every `maxTurns` and `maxBudgetUsd` is one line in its role's YAML, and nothing else holds it.
  - The question sessions' 10 turns and $0.30 move from code into `factory/roles/overlays/question.yaml`.
  - Tests read the YAML instead of repeating numbers.
  - When a session stops on a limit, the escalation and `/status` name the role, the limit, its value and the file that sets it.
- **`vocab`'s target config** follows `add-app-foundations`' layout (section 8):
  - The implementer may write `app/*/src/**` except `app/contracts/**`, plus `infra/src/app-stack.ts` and `infra/src/app/**`.
  - The test author may write `app/*/test/**` and `infra/test/**`.
  - `unitTestPath` and `coverageTestsDir` become lists (`app/`, `infra/`). The gates pass every unit test path to the unit command, and coverage looks in every listed directory.
- **`CLAUDE.md`:** the Review state, `--until pr` with Review, and how to follow a review in a cloud run.

Out of scope (changes 2 to 4 and M4.5):
- test deploys and the `test` environment's lock
- QA and the QA container
- acceptance, release and archiving by the factory
- the `pull_request` webhook events
- auto-merge
- inline review comments on diff lines
- `/question` answered by the reviewer (comes with acceptance in change 4)
- the e2e gate and `app/e2e/` in the test author's paths (M4.5)

## Capabilities

### New Capabilities

### Modified Capabilities
- `orchestration`:
  - the Review state, its verdict routing and fix rounds that reopen tasks
  - review rounds and their limit
  - the pull request opened after Review, with the review posted on it
  - resuming in and after Review, and commands while reviewing
  - `--until pr` with Review
  - role limits named on escalation
- `roles`:
  - the reviewer and its input folder
  - findings with task and kind
  - the classifier's review mode
  - findings in the build input
  - role limits only in YAML, including the question overlay's
  - vocab's new writable paths
  - list-valued test paths in target configs
- `gates`: the fix-round red check, and lists of unit test paths and coverage directories.

## Impact

- `factory/roles`: `reviewer.yaml` and `reviewer.md`, the read guard's extra root, the classifier's review overlay, `overlays/question.yaml`, findings in the build prompt.
- `factory/artifacts`: `CodeReviewResult`, `reviewFindings` and `fixRound` in the build input, `fixRound` in `GatesResult`.
- `factory/orchestrator`:
  - `review.ts` (new): the Review handler, the reviewer's input, rounds and fix rounds
  - reopening tasks in Step
  - `open-pr.ts` after Review, with the review and its summary
  - the `review` entry and the review-escalation resume in Adopt
  - commands while reviewing, and `/status`
  - limit messages
  - the local run loop
  - `state-machine.ts`
- `factory/gates`: the fix-round red check; lists of unit test paths and coverage directories.
- `factory/target` and `targets/vocab/target.yaml`: list-valued test paths, vocab's new globs.
- `factory/forge`: `createReview` and `listReviews`, in `GitHubForge` and `FakeForge`.
- `factory/ledger`: migration `0008_review.sql` and its queries.
- `factory/worker`: `factory-worker review --issue <n>`; the build container passes `fixRound` and the findings on.
- `infra`: the state machine through `definition()`; no new IAM, task definition or image.
- Docs:
  - ADR 0017 (review and fix rounds)
  - amendments to ADR 0002 (the state machine), ADR 0003 (the ledger), ADR 0014 (test path lists) and ADR 0016 (resuming in and after Review)
  - `docs/m4-review-preview-qa-release.md` (`--until pr` keeps its name)
  - `CLAUDE.md`
- Tagged `large`: three capabilities, a ledger migration, a state machine change and a new role.
