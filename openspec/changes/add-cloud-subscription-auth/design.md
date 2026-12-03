# Design

## Context

See `proposal.md` for the motivation. What exists:

- **The runner is ready.** `factory/roles/src/runner.ts` maps each mode to its credential and the `apiKeySource` the session must report. `FACTORY_AUTH_MODE` overrides the role configs, which all say `subscription`. A mismatch fails the attempt before any tool runs.
- **The stack is fixed to `api-key`,** in two places in `infra/factory-stack.ts`: the worker's container settings (shared with the boundary check) and the build's (shared with the build boundary check). Both inject `ANTHROPIC_API_KEY` from `/factory/anthropic-api-key`.
- **The build container is ready.** `factory/worker/src/build.ts` redacts both credentials' values, and its refusal list holds neither.
- **Comments and pull requests are ready.** The summary's cost line prints the recorded mode, and the pull request's cost note has a wording for `subscription`, `api-key` and a mix.
- **Three test files assume `api-key`:** the two cloud boundary tests, and `build-image.container.test.ts`, which runs inside the build container both locally and on Fargate.

Anthropic's rules, read on 3 December 2026:
- With a plan login, Agent SDK use [draws from the plan's usage limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). The separate "Agent SDK credit" ADR 0006 mentions is paused.
- [`claude setup-token`](https://code.claude.com/docs/en/authentication) issues a one-year token for CI and scripts. It needs a paid plan.
- [Products built for others must use API keys](https://code.claude.com/docs/en/legal-and-compliance). The factory serves only its owner.

## Goals / Non-Goals

**Goals:**
- One setting decides the mode of every cloud task, and the tasks hold only that mode's credential.
- Going back to the API key is one value and a deploy.

**Non-Goals:**
- Both credentials in one task, or choosing the mode at run time.
- Any change under `factory/*/src`.

## Decisions

### D1. One context value, `factory:authMode`

`infra/cdk.json` gets `"factory:authMode": "subscription"`, beside the GitHub App's settings. `factoryContext` validates it and `FactoryStackProps` gains `authMode`. There is no default: a missing or unknown value fails synthesis, as the other settings do, so a typo can never choose how runs are billed. `-c factory:authMode=api-key` overrides it for one deploy, but the next deploy without the flag goes back to the committed value.

- **Replacing the API key outright** would be a little less code, but going back would be a code change. Going back is likely: when the plan's limits get in the way, if Anthropic changes the rules, or if the factory ever serves someone else.
- **A setting in `target.yaml`** was rejected: how the factory pays is not a property of the repository it works on.
- **Switching at run time,** through a parameter the worker reads, would avoid the deploy. It would need both credentials in every task, or new read permissions for the build task's role.

### D2. Each mode names its secret and its parameter

A table in the stack maps the mode to the container's secret and the SSM parameter:

| Mode | Secret | Parameter |
|---|---|---|
| `subscription` | `CLAUDE_CODE_OAUTH_TOKEN` | `/factory/claude-code-oauth-token` (new) |
| `api-key` | `ANTHROPIC_API_KEY` | `/factory/anthropic-api-key` |

Both containers take `FACTORY_AUTH_MODE` and the one secret from it. ECS grants the execution role read access per referenced parameter, so the unused parameter is out of reach without further IAM work. The owner creates the parameter, as for the other three; the stack only references it.

The cloud gets its own token from a separate `claude setup-token` run, not a copy of the laptop's, so each can be replaced on its own.

### D3. Boundary checks follow the deployed mode

- The cloud tests read `FACTORY_AUTH_MODE` from the deployed task definition and derive the expected secret from it.
- `build-image.container.test.ts` reads it from its own environment and expects that mode's credential in the session, and no other.
- **The decoy is the other mode's credential.** The build check passes a fake `CLAUDE_CODE_OAUTH_TOKEN` today. In `subscription` mode that name is the real secret, so the decoy must be `ANTHROPIC_API_KEY`.
- The credential names are compared without regard to order.
- `build-container.live.test.ts`, the local Docker run of the same file, stays in `api-key` mode. Between it and the cloud run, both modes are covered.

### D4. Usage limits

Nothing new handles a plan's usage limit. From reading the code, not from a run:
- A session that hits it ends as `error`. The state retries at once, so the remaining attempts probably fail the same way, and the work item escalates.
- After the limit resets, `/resume` continues it where it stopped, with fresh retries and no finished task built again.
- For a build session, the escalation says only that the attempt failed with `error` before its gates ran. The cause is in that attempt's `messages.jsonl` in the artifact bucket. `CLAUDE.md` will say so.

A `usage-limit` failure reason, escalating at once with the reset time, would be clearer. It touches the runner, the artifact schema and every state's retry rule, so it is a change of its own if limits turn out to matter. The SDK already reports what it needs (`rate_limit_event`).

### ADRs

No new ADR. ADR 0006 is amended: cloud runs use the mode the deployment sets, now `subscription`, with the reason, the accepted risk and the paused Agent SDK credit. ADRs 0008 and 0011 get short amendments, since both name the spend-limited API key as what a cloud leak exposes.

## Risks / Trade-offs

- **The token leaks from the build container** → accepted by the owner. Nothing new limits it. If it happens, revoke the token in the Claude account and store a new one.
- **Cloud runs use up the owner's own Claude limits, or the other way round** → `/resume` after the reset, or deploy in `api-key` mode.
- **The token expires after a year** → every session then fails with an authentication error and the work item escalates. `CLAUDE.md` gets the renewal steps. A new value needs no deploy, because ECS reads the parameter when a task starts.
- **The estimated cost is no longer money** → the summary and the pull request already name the mode. The budgets still act on the estimate, so a work item can still be refused a command at its $5 budget although nothing is charged.
- **Estimates of the two modes differ slightly** → the SDK caches prompts for 1 hour on a subscription and 5 minutes on an API key, and prices the writes differently. Compare tokens, as ADR 0006 says.
- **Anthropic changes the terms or the billing** → the setting goes back to `api-key`.

## Migration Plan

1. The owner runs `claude setup-token` and stores the token as the SecureString `/factory/claude-code-oauth-token` in eu-central-1, with the value kept out of the shell history. This comes first: tasks cannot start while the parameter is missing.
2. Check that no execution is running or paused. One that is would continue on the new task definitions and mix both modes, which the records handle but which would blur the check in step 5.
3. `pnpm infra:diff`. Expect the four task definitions, the execution roles' parameter access, and new images, since tests are in the build context.
4. `pnpm infra:deploy`, with the owner's confirmation, then `pnpm test:cloud`.
5. One small `vocab` issue to a pull request. Every attempt shows `subscription`, and the factory's workspace in the Anthropic console shows no new spend.

**Rollback:** set `factory:authMode` to `api-key` and deploy. The API key's parameter is never removed.
