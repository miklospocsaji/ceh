# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory. It starts once `add-test-defect-route` is merged to `master` and `master` is merged into this branch.

Read first, in this order:
1. `CLAUDE.md` and `openspec/config.yaml`
2. `proposal.md`, `specs/roles/spec.md` and `design.md` of this change
3. ADR 0001 (SDK upgrades), ADR 0007 (what was found about the SDK's sandbox) and ADR 0015 (the budget check)
4. The files a task names, with their tests

Setting up the worktree: `pnpm install`, then `.env.local`, copied from another checkout (git-ignored; it holds `CLAUDE_CODE_OAUTH_TOKEN`). Then `pnpm db:up`, or the ledger another worktree already runs on port 54329.

How it is built:
- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.
- A test that names a scenario quotes its title: `it("Scenario: <title>", …)`.
- Live tests use the plan's usage limits. Run single files while working, and the whole suite only where a task says so.

## 1. The Agent SDK

- [x] 1.1 Upgrade `@anthropic-ai/claude-agent-sdk` from 0.3.310 to 0.3.357 with `--save-exact` in `factory/roles`, `factory/ledger` and `factory/worker`, with every role still on its old model (design, decision 7). No scenario is new: the existing ones must stay green.
  - Before the upgrade, run `pnpm test:live` once and record which tests pass, so that a failure afterwards can be told from an old one.
  - Mend what the typecheck and the unit tests show. The test messages in `fake-session.ts`, `runner.test.ts` and `factory/ledger/test/messages.ts` say that they follow 0.3.310: compare them with the new `sdk.d.ts`, then change the version they name. ADR 0007 and archived changes tell the past and stay.
  - Verify with `pnpm check`, `pnpm test:docker` and `pnpm test:live`, and record the results here. If a boundary test fails, stop and tell the owner. Don't loosen it.
  - Recorded on 24 December 2026, before the upgrade: `pnpm test:live` passed but for two tests whose setup was stale. `question.live.test.ts` read the folder of `add-approval-feedback`, archived since; `qa-browser-tools.live.test.ts` passed `node …` to a QA image that has an entry point by now. Both setups are mended, with no assertion changed.
  - Recorded on 24 December 2026, on 0.3.357: `pnpm check` passes (2097 tests in 105 files), `pnpm test:docker` passes (27 tests in 4 files) and `pnpm test:live` passes (43 tests in 14 files, the two mended ones included). The lockfile moved only the SDK and its platform packages, and no source file changed. The fake messages' `claude_code_version` is now 2.1.357, the version the SDK bundles.

## 2. Effort

- [x] 2.1 Write failing tests in `factory/roles/test/config.test.ts` and `runner.test.ts`, then the required `effort` in `RoleConfigSchema`, its use in `runner.ts`, and `yamlLimits` in `testing.ts` returning it too (design, decision 2). Give each role YAML the effort of the proposal's table, with a short comment where it is `medium`. Test helpers that build a config by hand get an effort. Scenarios:
  - Config without a known effort is refused
  - Session gets the effort of its role
  - A changed effort line changes the session
- [x] 2.2 Write failing tests in `factory/roles/test/question.test.ts` and beside the existing tests of the revision mode, then `effort` in `overlays/question.yaml`, `questionLimits`, `questionRole` and `reviewerRevisionRole` (design, decisions 2 and 4). Scenarios:
  - Question session has its own effort
  - Revision mode keeps the reviewer's effort
  - Question session has only read tools (exists; stays green)
  - Question limits come from their YAML (exists; stays green)
- [x] 2.3 Added on 24 December 2026 by the owner. Write a failing test in `runner.test.ts`, then `onFailure: "block"` on the path guard's and the read guard's matcher in `runner.ts` (design, decision 10). Prove it with a live test on a throwaway role whose guard is replaced by one that throws, once for `Write` and once for `Read`. Scenario:
  - Guard that throws blocks the call
  - Recorded on 24 December 2026: both live tests pass on Haiku 5.5. In a control without `onFailure`, the same throwing guard let the file be written, and the file's content reached the session.

## 3. Models and budgets

- [x] 3.1 Write a failing test in `factory/roles/test/config.test.ts` that finds the role YAMLs by listing the folder, so that a new role is not missed. Then set `model: claude-opus-5-6` and the budgets of the proposal's table in the nine role YAMLs (design, decisions 1 and 5).
  - Tests that repeat a real role's model read it from the YAML: `build-roles.test.ts`, `classifier.test.ts`, `proposal-author.test.ts`, `config.test.ts` (the QA explorer), `proposal-author.live.test.ts` and `qa-image.docker.test.ts`. Throwaway roles and sample messages keep their models.
  - Update the comments that give a reason for the old model or budget, such as those in `qa-explorer.yaml`.
  - Verify with `pnpm test`, and with `grep -rnE "(sonnet|haiku|opus)-5-5" factory --include=*.ts --include=*.yaml --exclude-dir=node_modules`, each hit read. Scenarios:
  - Every role runs Opus 5.6
  - Three attempts stay within the work-item limit (exists; stays green)
- [x] 3.2 Raise `budgetUsd.subscription` to 80 in `targets/vocab/target.yaml`, with its comment, and in `factory/target/src/testing.ts` (design, decision 6). First change `factory/target/test/target.test.ts`, which pins 50. No scenario names the amount. Verify with `target.test.ts` and `factory/orchestrator/test/feedback.test.ts`.

## 4. Live proof

- [x] 4.1 Write a live test in `factory/roles/test/` that runs one short session on Opus 5.6 with a `Read` call, and reads `effort.level` from the `PreToolUse` hook (design, decision 8). If the hook reports no effort, record that here and find another reading before going on. `LIVE_CAP_USD` stays at $0.50 (decision 9). Scenario:
  - Real session runs at the stated effort
  - Recorded on 24 December 2026: the hook reports the effort. It said `high` for a role at `high` ($0.026) and `low` for one at `low` ($0.010), on `claude-opus-5-6`.
- [x] 4.2 Run `pnpm test:live` on the new models. Build the QA image and run `qa.live.test.ts` on it, as task 5.3 of the archived `fix-qa-run-gaps` describes. Record each role's turns and cost here, and compare the cost with its budget.
  - If a role fails because of its prompt, change the prompt as little as possible, and say here what changed and why.
  - `classifier.live.test.ts` holds #53's three failures since `add-test-defect-route`: all three must come back as `test-defect`.
  - Recorded on 24 December 2026: every live test passes on the new models, and no prompt changed. All three failures of #53 came back as `test-defect`, and the control as `bug`.

    | Session | Turns | Cost | Budget | On the old models (SDK 0.3.357) |
    | --- | ---: | ---: | ---: | ---: |
    | proposal author | not printed | $0.74 | $3 | $0.38 |
    | architect | 14 | $0.20 | $3 | $0.21 |
    | design reviewer | 8 | $0.09 | $2 | $0.04 |
    | planner | 9 | $0.10 | $3 | $0.04 |
    | test author | 17 | $0.19 | $4 | $0.05 |
    | test author, returned task | 10 | $0.07 | $4 | $0.04 |
    | implementer | 17 | $0.13 | $6 | $0.04 |
    | reviewer | 12 | $0.09 | $3 | $0.03 |
    | QA explorer | 15 | $0.25 | $5 | $0.26 |
    | failure classifier (5 sessions) | 2 each | $0.013 to $0.020 | $0.30 | under $0.001 |
    | question session | not printed | $0.34 | $0.60 | $0.29 |

    One run each, on small fixtures: the figures show that the roles' budgets are far from reached, not what a `vocab` task costs. The question session is the closest to its budget, at 57%. The planner, architect, design reviewer and first classifier session ran under the live cap of $0.50.
  - `proposal-author.live.test.ts` and `question.live.test.ts` load the role from a worktree at `HEAD`, so before this change was committed they were run from a scratch clone that held it as a commit.

## 5. Documents and gates

- [x] 5.1 Write ADR 0021 and update the documents listed in `design.md`, "Documents to change". Verify with `grep -rnEi "sonnet|haiku|opus 5\.5|opus-5-5|cheapest|principle 10|0\.3\.310|\\\$50" CLAUDE.md docs`, each hit read: those that tell the past stay.
- [x] 5.2 Run `pnpm check`, `pnpm gates coverage --change upgrade-role-models --tests factory` and `pnpm test:docker`. Verify that all three pass, and record the results here.
  - Recorded on 24 December 2026: `pnpm check` passes (2104 tests in 105 files; `openspec validate` 4 of 4), the coverage gate finds no scenario without a test, and `pnpm test:docker` passes (27 tests in 4 files). A review by a session that wrote none of the code found no blocker; its small findings are mended, and `pnpm check` was run again afterwards.

## 6. Deploy

- [x] 6.1 Ask the owner to run `AWS_PROFILE=ceh pnpm infra:diff -c budgetEmail=<address>`, then the same with `infra:deploy`, from the commit to be deployed. No execution may be running or paused. Verify that the diff shows new image tags in the task definitions and nothing else. Record the commit and the time here.
  - Deployed by the owner on 24 December 2026 at 15:44 CET from `a9a3631`, which holds `master` with the image permissions fix (`448ba9b`). The diff showed new image tags in the eight task definitions and nothing else. `vocab` issue #60 was aborted first, so no execution was running or paused. Before the deploy, `pnpm check` (2,105 unit tests) and `pnpm test:docker` (28) passed on that commit.
- [x] 6.2 With the owner's yes, run `AWS_PROFILE=ceh pnpm test:cloud`, since the SDK changed under the boundaries on Fargate. Record the result here.
  - Run on 24 December 2026. The full suite: 14 of 16 tests passed. The two others passed when their files were rerun alone, with no change in between:
    - "Unsigned webhook is rejected" got its 401s, but counted an execution that appeared during the test, of issue #62, which another test of the suite had opened.
    - "QA boundaries hold on Fargate" failed at the last sign-in step: the signed-in page of `vocab`'s `test` did not appear within 30 seconds. The cause is not known.

## Workflow follow-up

- Archive this change after 6.2 (`pnpm exec openspec archive upgrade-role-models --yes`).
- Follow the next `vocab` issue, one at a time until `add-spend-limits` ships. Add to the archived `design.md`, under "Proof run", next to #53's figures: attempts per task, `test-defect` returns, review and QA rounds, escalations and their cause, sessions stopped on a limit, the time of the build sessions and the cost per role.
