# Tasks

The last part of M4.5 worth doing before `vocab`'s features (design, decision 9). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.

## 1. The template check

- [x] 1.1 Write failing tests, then `environments.resourceTypes` and `parameters` of `test` and `prod` in the target schema, `vocab`'s lists and the test target's. Amend ADR 0014. Verify with `factory/target/test/target.test.ts`. Scenarios:
  - vocab's template lists load
  - Target without template lists is refused
  - Wildcard resource type is refused
- [x] 1.2 Add both of `vocab`'s real templates as fixtures, from `pnpm infra:synth --env test` and `--env prod` at a recorded `master` commit, and say in the fixture's README how to regenerate them. Verify that neither holds a secret or an email address, and that the existing assembly tests still pass.
- [x] 1.3 Write failing tests, then the types, parameters and references rules in `factory/worker/src/template.ts` (design, decisions 2 to 4). Scenarios:
  - Unlisted resource type is refused
  - Other environment's secret is refused
  - Dynamic reference is refused
  - Stack import is refused
- [x] 1.4 Write failing tests, then the trust and access rules (design, decision 5). Cover `NotAction`, `NotResource`, `NotPrincipal`, an unresolved intrinsic and a Lambda permission for an account. Scenarios:
  - Trust outside the account is refused
  - Public bucket is refused
  - Denial for everyone passes
  - Access to every secret is refused
  - Access to a literal resource is refused
  - Administrator policy is refused
  - Policy on another stack's role is refused
- [x] 1.5 Write failing tests, then call the check from `checkAssembly` with the deployed environment's lists. Amend ADR 0018. Verify with `assembly.test.ts`, `deploy.test.ts` and `test-deploy.test.ts`. Scenarios:
  - vocab's templates pass
  - Refused template deploys nothing

## 2. QA reports

- [x] 2.1 Write failing tests, then `unchecked` and `skipReason` in `factory/artifacts/src/qa.ts`, with every fixture report updated. Verify with `factory/artifacts/test/qa.test.ts`. Scenarios:
  - Clean verdict with a failed scenario is refused
  - Skipped scenario needs a reason
  - Checked scenario has no skip reason
- [x] 2.2 Write failing tests, then both refusals in `reportProblem` (design, decisions 7 and 8). Verify with `factory/orchestrator/test/check-qa.test.ts`. Scenarios:
  - Clean report with unchecked scenarios is refused
  - Issues with unchecked scenarios still count
  - Scenario checked on one viewport only is refused
  - Phone-only scenario is skipped on desktop
- [x] 2.3 Write failing tests, then the skip reasons in the report's table and the coverage line of the acceptance comment. Scenarios:
  - Skipped cell names its reason
  - Acceptance comment says what QA covered
  - Repeated acceptance comment is posted once
- [x] 2.4 Write failing tests, then the `qa-explorer` prompt (statuses, skip reasons, its own data, what to return), and `maxTurns: 100`. Amend ADR 0019. Scenarios:
  - QA explorer knows unchecked from skipped
  - QA explorer does not rely on leftover data

## 3. Gates

- [x] 3.1 Run `pnpm gates coverage --change add-release-checks --tests factory`, `pnpm check` and `pnpm test:docker`. Verify that all three pass, and record the results here.
  - Run on 2026-12-14: coverage passed (every scenario has a test); `pnpm check` passed (1,864 tests in 100 files, 4 of 4 OpenSpec items valid); `pnpm test:docker` passed (24 tests in 4 files).
- [x] 3.2 Run the QA explorer's live test (`factory/worker/test/qa.live.test.ts`). Verify that its report parses and is accepted, and record its turns and cost here.
  - Run twice on 2026-12-14, since the first run's output was hidden; both passed. The second: verdict `clean`, the one scenario `pass` on `desktop` and `mobile` with `skipReason` null, 9 turns, an estimated $0.03. The test parses the report with the schema; it does not run CheckQA, whose rules (nothing `unchecked`, no one-sided skip) this report meets. One scenario does not exercise the skip reasons or the 100-turn cap; 4.3 does.

## 4. Documents and the cloud

- [x] 4.1 Confirm decision 9 with the owner, then update the brief (section 7: M4.5 closed and M5 after M6's workload; section 8: the auto-merge item and a dated decision), section 12 of the M4 document and `CLAUDE.md` (the target's lists, what a refused template needs, the QA statuses). Verify with `grep -rn "M4\.5" docs CLAUDE.md targets`, each hit read.
- [x] 4.2 Run `pnpm infra:diff` with the owner, with nothing running, paused or stopped in `qa`, then deploy once the owner confirms. Verify that the diff shows new images only.
- [x] 4.3 Prove it on the next real `vocab` issue. Verify that its test and production deploys pass the template check, that the accepted QA report has no one-sided skip but `other-viewport`, and that the acceptance comment's count matches the report. Record QA's attempts, turns and cost in `design.md`.
  - 21 December 2026: proven on `vocab` #53, released to production as `1447360`. See `design.md`, "Proof run".

## Workflow follow-up

- Archive the change once task 4.3 is recorded.
