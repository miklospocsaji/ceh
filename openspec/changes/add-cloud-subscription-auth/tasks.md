# Tasks

M4, a support change beside `add-reviewer`. Built by a local Claude Code session in `ceh`; no factory role changes the factory. Each task's tests are written first and fail for the right reason before its code. `pnpm check` is green after every task that writes code. Every deploy and AWS or GitHub write is confirmed with the owner first. The token's value never appears in a file, a command line, a log or this change.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests: Execution waits for approval, Proposal result is stored in the ledger.

## 1. Stack

- [ ] 1.1 Auth mode setting, tests first: `factoryContext` reads `factory:authMode`, `FactoryStackProps` gains `authMode`, and `infra/cdk.json` sets `subscription`. Verify with `infra/test/factory-stack.test.ts`. Scenario: Unknown auth mode is refused at synthesis.
- [ ] 1.2 Model credential per mode, tests first: the mode's secret and parameter (design, D2) in the worker and build containers, and the new name in `PARAMETERS`. The tests synthesise the stack once per mode; the existing assertions on `ANTHROPIC_API_KEY` and `FACTORY_AUTH_MODE` follow the mode. Verify with `infra/test/factory-stack.test.ts`. Scenarios:
  - Subscription deployment holds no API key
  - API key deployment holds no subscription token
  - Build task cannot reach the factory's secrets

## 2. Tests that assume the API key

- [ ] 2.1 Extend the summary test to both auth modes, and add a stand-in subscription token to the values the execution history test looks for. No source change is expected; if one is needed, record why here. Verify with `pnpm test`. Scenarios:
  - Summary shows the cost
  - Execution history holds no artifacts or secrets
- [ ] 2.2 Make `build-image.container.test.ts` follow `FACTORY_AUTH_MODE`, with the other mode's credential as the decoy (design, D3). Verify with the local Docker run, `build-container.live.test.ts`, in `api-key` mode (about $0.01; confirm with the owner).
- [ ] 2.3 Make `boundaries.cloud.test.ts` and `build-boundaries.cloud.test.ts` read the mode from the deployed task definition and derive the expected secret and the decoy from it. Verify with `pnpm typecheck` and `pnpm lint` here; they run in 4.3. Scenarios:
  - Boundaries hold in Fargate
  - Build boundaries hold in Fargate

## 3. Documents

- [ ] 3.1 Amend ADR 0006 (the decision, the accepted risk, the paused Agent SDK credit), and ADRs 0008 and 0011 (what a cloud leak exposes). Update the brief: the Agents row of the stack table, the egress paragraph of section 5, and a dated decision in section 8. Verify that no document still says cloud runs always use the API key: `grep -rniE "api.key" docs CLAUDE.md`, each hit read.
- [ ] 3.2 Update `CLAUDE.md`: the build task's credential, reading cloud cost in each mode, switching the mode, renewing the token, and a run that hit the plan's usage limit (how to recognise it, then `/resume`). Verify that each command in it matches the code.
- [ ] 3.3 Run `pnpm check` and `pnpm gates coverage --change add-cloud-subscription-auth --tests factory --tests infra`; both are green.

## 4. Deploy and proof

- [ ] 4.1 The owner creates the token with `claude setup-token` and stores it as the SecureString `/factory/claude-code-oauth-token` in eu-central-1. Verify with `aws ssm describe-parameters`, which shows the name and type and never the value.
- [ ] 4.2 With no execution running or paused, run `pnpm infra:diff`, compare it with the design's migration plan, and deploy once the owner confirms. Verify that the deployed worker and build task definitions name `CLAUDE_CODE_OAUTH_TOKEN` and not `ANTHROPIC_API_KEY`.
- [ ] 4.3 Run `pnpm test:cloud` against the deployed stack, and record the result in `design.md`. Scenarios:
  - Boundaries hold in Fargate
  - Build boundaries hold in Fargate
- [ ] 4.4 Run one small `vocab` issue, filed and labelled by the owner, to a pull request. Verify that the summary shows the auth mode `subscription`, the pull request's cost note says no money was charged per token, and the factory's workspace in the Anthropic console shows no spend for the run. Record the execution, tokens and estimated cost in `design.md`.

## Workflow follow-up

- Archive the change when M4 exits, with `add-reviewer`.
