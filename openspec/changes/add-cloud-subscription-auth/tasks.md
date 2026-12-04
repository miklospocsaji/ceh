# Tasks

M4, a support change beside `add-reviewer`. Built by a local Claude Code session in `ceh`; no factory role changes the factory. Each task's tests are written first and fail for the right reason before its code. `pnpm check` is green after every task that writes code. Every deploy and AWS or GitHub write is confirmed with the owner first. The token's value never appears in a file, a command line, a log or this change.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests: Execution waits for approval, Proposal result is stored in the ledger, Revise without text is refused, Sixth revision is refused, Question without text is refused, Question while another is answered gets the busy reply, Eleventh question is refused, Failed answer can be asked again.

## 1. Stack

- [x] 1.1 Auth mode setting, tests first: `factoryContext` reads `factory:authMode`, `FactoryStackProps` gains `authMode`, and `infra/cdk.json` sets `subscription`. Verify with `infra/test/factory-stack.test.ts`. Scenario: Unknown auth mode is refused at synthesis.
- [x] 1.2 Model credential per mode, tests first: the mode's secret and parameter (design, D2) in the worker and build containers, and the new name in `PARAMETERS`. The tests synthesise the stack once per mode; the existing assertions on `ANTHROPIC_API_KEY` and `FACTORY_AUTH_MODE` follow the mode. Verify with `infra/test/factory-stack.test.ts`. Scenarios:
  - Subscription deployment holds no API key
  - API key deployment holds no subscription token
  - Build task cannot reach the factory's secrets

## 2. Tests that assume the API key

- [x] 2.1 Extend the summary test to both auth modes, and add a stand-in subscription token to the values the execution history test looks for. No source change is expected; if one is needed, record why here. Verify with `pnpm test`. Scenarios:
  - Summary shows the cost
  - Execution history holds no artifacts or secrets
- [x] 2.2 Make `build-image.container.test.ts` follow `FACTORY_AUTH_MODE`, with the other mode's credential as the decoy (design, D3). Verify with the local Docker run, `build-container.live.test.ts`, in `api-key` mode (about $0.01; confirm with the owner).
- [x] 2.3 Make `boundaries.cloud.test.ts` and `build-boundaries.cloud.test.ts` read the mode from the deployed task definition and derive the expected secret and the decoy from it. Verify with `pnpm typecheck` and `pnpm lint` here; they run in 5.3. Scenarios:
  - Boundaries hold in Fargate
  - Build boundaries hold in Fargate

## 3. Budgets

- [x] 3.1 Budget per auth mode in the target config, tests first: the schema of `budgetUsd`, `targets/vocab/target.yaml` ($5 and $20), the test target and the budget check that reads it, kept compiling with the `api-key` amount until 3.2. Verify with the tests of `factory/target`. Scenario: Budget without both auth modes is refused.
- [x] 3.2 Budget check per mode, tests first: export `effectiveAuthMode`, use it in `budgetRefusal`, and name the mode in `overBudgetReply` (design, D5). Verify with `factory/orchestrator/test/feedback.test.ts`. Scenarios:
  - Subscription budget lets a revision through
  - Question over the subscription budget is refused
  - Revision over the budget is refused
- [x] 3.3 Double the session budgets (design, D6): the eight role configs and `overlays/question.yaml`, with the comment in `proposal-author.yaml`. The proposal rule's test reads the `subscription` budget, and `proposal-author.live.test.ts` reads its limit from the YAML instead of repeating $1.50. Verify with `pnpm test`, and that `git diff` shows no changed `maxTurns`. Scenario: Three attempts stay within the work-item limit.

## 4. Documents

- [x] 4.1 Amend ADR 0006 (the decision, the accepted risk, the paused Agent SDK credit), ADR 0015 (the budget check per mode, the question budget), and ADRs 0008 and 0011 (what a cloud leak exposes). Update the brief: the Agents row of the stack table, the egress paragraph of section 5, and dated decisions in section 8 on the auth mode and the budgets. Update the reviewer's budget and the cost paragraph in `docs/m4-review-preview-qa-release.md`. Verify that no document still says cloud runs always use the API key: `grep -rniE "api.key" docs CLAUDE.md`, each hit read.
- [x] 4.2 Update `CLAUDE.md`: the build task's credential, the question budget, the work-item budget per mode, reading cloud cost in each mode, switching the mode, renewing the token, and a run that hit the plan's usage limit (how to recognise it, then `/resume`). Verify that each command in it matches the code.
- [x] 4.3 Run `pnpm check` and `pnpm gates coverage --change add-cloud-subscription-auth --tests factory --tests infra`; both are green.

## 5. Deploy and proof

- [x] 5.1 The owner creates the token with `claude setup-token` and stores it as the SecureString `/factory/claude-code-oauth-token` in eu-central-1. Verify with `aws ssm describe-parameters`, which shows the name and type and never the value.
- [x] 5.2 With no execution running or paused, run `pnpm infra:diff`, compare it with the design's migration plan, and deploy once the owner confirms. Verify that the deployed worker and build task definitions name `CLAUDE_CODE_OAUTH_TOKEN` and not `ANTHROPIC_API_KEY`.
- [ ] 5.3 Run the boundary and webhook files of `pnpm test:cloud` (`resume.cloud.test.ts` and `stop.cloud.test.ts` test nothing this change touches, and write to GitHub and IAM) against the deployed stack, and record the result in `design.md`. Scenarios:
  - Boundaries hold in Fargate
  - Build boundaries hold in Fargate
- [ ] 5.4 Run one small `vocab` issue, filed and labelled by the owner, to a pull request. Verify that the summary shows the auth mode `subscription`, the pull request's cost note says no money was charged per token, and the factory's workspace in the Anthropic console shows no spend for the run. Record the execution, tokens and estimated cost in `design.md`.

## Workflow follow-up

- Archive the change when M4 exits, with `add-reviewer`.
