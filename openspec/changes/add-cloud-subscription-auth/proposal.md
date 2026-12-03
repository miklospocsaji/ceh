# Proposal

## Why

Cloud runs are billed per token on the factory's API key, and testing the factory on small changes costs the owner more than expected. The owner already pays for a Claude subscription, which local runs use (ADR 0006). The role runner supports both modes; only the stack ties the cloud to the API key.

## What Changes

- **The cloud's auth mode becomes one deployment setting,** `subscription` or `api-key`. It is committed as `subscription`. Changing it takes a deploy and no code change.
- **In `subscription` mode** the worker and build tasks receive the owner's long-lived Claude token (from `claude setup-token`) as their only model credential, from a new SSM SecureString parameter. They do not receive the API key.
- **In `api-key` mode** the tasks are as they are today. The API key's parameter stays, so the factory can go back.
- **The boundary checks on Fargate** run in the deployed mode, whichever it is.
- **Records:** ADR 0006 is amended, reversing its choice of the API key for cloud runs. ADRs 0008 and 0011, the brief and `CLAUDE.md` follow.

Accepted risk (owner, 3 December 2026): agent-written code in the build container can read the subscription token and, with no egress control, send it anywhere. The token has no spend limit of its own and lasts a year. The brief already accepts this for local runs.

Out of scope:
- Recognising a plan's usage limit. A session that hits it fails with `error`, uses up its retries and escalates, as any failure does today; `/resume` continues the work item with fresh retries (design, "Usage limits").
- Falling back from one mode to the other, or a mode per role or per work item in the cloud.
- Renewing the token automatically.
- Cost caps: `maxBudgetUsd` and the target's budget keep applying to the SDK's estimate in both modes.
- Cheaper models or prompts for any role.
- Local runs, which already use the subscription.

## Capabilities

### New Capabilities

### Modified Capabilities
- `orchestration`: the stack's auth mode setting, the model credential the worker and build tasks receive, and the auth mode in the proposal summary and the execution history's exclusions.
- `roles`: the Fargate boundary checks run in the deployed auth mode instead of always in `api-key` mode.

## Impact

- `infra`: `factory-stack.ts` (a parameter name, a stack property, both containers), `cdk.json` (one context value), and their tests.
- Tests that assume `api-key`: `factory/worker/test/build-boundaries.cloud.test.ts`, `factory/worker/test/build-image.container.test.ts`, `factory/roles/test/boundaries.cloud.test.ts`.
- No change to the role runner, role configs, ledger, worker or state machine.
- AWS: one new SecureString parameter, created by the owner. The execution roles read it instead of the API key's. No new resource, network rule or task role permission.
- Usage: cloud runs share the plan's usage limits with the owner's own Claude use.
- Tagged `large`: it changes which credential the cloud tasks hold.
