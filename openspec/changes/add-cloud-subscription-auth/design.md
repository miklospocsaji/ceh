# Design

## Context

See `proposal.md` for the motivation. What exists:

- **The runner is ready.** `factory/roles/src/runner.ts` maps each mode to its credential and the `apiKeySource` the session must report. `FACTORY_AUTH_MODE` overrides the role configs, which all say `subscription`. A mismatch fails the attempt before any tool runs.
- **The stack is fixed to `api-key`,** in two places in `infra/factory-stack.ts`: the worker's container settings (shared with the boundary check) and the build's (shared with the build boundary check). Both inject `ANTHROPIC_API_KEY` from `/factory/anthropic-api-key`.
- **The build container is ready.** `factory/worker/src/build.ts` redacts both credentials' values, and its refusal list holds neither.
- **Comments and pull requests are ready.** The summary's cost line prints the recorded mode, and the pull request's cost note has a wording for `subscription`, `api-key` and a mix.
- **Two kinds of budget,** both on the SDK's estimate. A session's `maxBudgetUsd` (role YAML) stops that session. The target's `budgetUsd` is read in one place, `budgetRefusal` in `factory/orchestrator/src/commands/handle.ts`, before a `/revise` or `/question`; it never stops a run. A rule and its test tie the two: three Proposal attempts must fit the work-item budget.
- **Three test files assume `api-key`:** the two cloud boundary tests, and `build-image.container.test.ts`, which runs inside the build container both locally and on Fargate.

Anthropic's rules, read on 3 December 2026:
- With a plan login, Agent SDK use [draws from the plan's usage limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). The separate "Agent SDK credit" ADR 0006 mentions is paused.
- [`claude setup-token`](https://code.claude.com/docs/en/authentication) issues a one-year token for CI and scripts. It needs a paid plan.
- [Products built for others must use API keys](https://code.claude.com/docs/en/legal-and-compliance). The factory serves only its owner.

## Goals / Non-Goals

**Goals:**
- One setting decides the mode of every cloud task, and the tasks hold only that mode's credential.
- Going back to the API key is one value and a deploy.
- Budgets that leave room for real work items on the subscription, without raising the work-item budget that guards real money.

**Non-Goals:**
- Both credentials in one task, or choosing the mode at run time.
- Any change to how a session is run or authenticated.
- Enforcing the work-item budget during a run (M6).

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
- `build-image.container.test.ts` reads it from its own environment. In `api-key` mode it expects the API key in the environment of the session's Bash commands, and no other credential. In `subscription` mode it expects no model credential there: the Claude Code CLI withholds `CLAUDE_CODE_OAUTH_TOKEN` from the processes it starts, but not `ANTHROPIC_API_KEY`. The first run of 5.3 showed this (2026-12-04); the test had expected the token. This is the CLI's behaviour, not a boundary of the factory, so the accepted risk in ADRs 0008 and 0011 stays as it is.
- **The decoy is the other mode's credential.** The build check passes a fake `CLAUDE_CODE_OAUTH_TOKEN` today. In `subscription` mode that name is the real secret, so the decoy must be `ANTHROPIC_API_KEY`.
- The credential names are compared without regard to order.
- `build-container.live.test.ts`, the local Docker run of the same file, stays in `api-key` mode. Between it and the cloud run, both modes are covered.

### D4. Usage limits

Nothing new handles a plan's usage limit. From reading the code, not from a run:
- A session that hits it ends as `error`. The state retries at once, so the remaining attempts probably fail the same way, and the work item escalates.
- After the limit resets, `/resume` continues it where it stopped, with fresh retries and no finished task built again.
- For a build session, the escalation says only that the attempt failed with `error` before its gates ran. The cause is in that attempt's `messages.jsonl` in the artifact bucket. `CLAUDE.md` will say so.

A `usage-limit` failure reason, escalating at once with the reset time, would be clearer. It touches the runner, the artifact schema and every state's retry rule, so it is a change of its own if limits turn out to matter. The SDK already reports what it needs (`rate_limit_event`).

### D5. `budgetUsd` holds one amount per mode

```yaml
budgetUsd:
  api-key: 5
  subscription: 20
```

- Both are required, so a target cannot leave one out by accident. `vocab` is the only target, so the old single number is not accepted as well.
- `budgetRefusal` picks the amount for the mode the session would run in: `FACTORY_AUTH_MODE` if set, otherwise the author's `authMode`. That is the runner's own rule, `effectiveAuthMode`, which is exported and reused, so the check and the session cannot disagree. The command context carries the environment, so tests set the mode without touching `process.env`.
- The cost so far counts every attempt, whatever its mode. After a switch to `api-key`, a work item that used $12 on the subscription is refused `/revise` and `/question`. Counting per mode would need a new ledger query for a rare case.

### D6. Session budgets double, in both modes

| Role | Now | New |
|---|---|---|
| proposal-author, architect, implementer | $1.50 | $3.00 |
| test-author | $1.00 | $2.00 |
| planner, reviewer | $0.75 | $1.50 |
| design-reviewer | $0.50 | $1.00 |
| failure-classifier | $0.05 | $0.10 |
| question sessions | $0.30 | $0.60 |

- **One value for both modes** keeps "one line per limit" (M4, D9). These caps stop a runaway session, which hurts on a subscription too.
- **Turn caps stay.** A larger session may now stop on `maxTurns` first; the escalation then names that line.
- **The proposal rule holds for `subscription` only.** Three attempts at $3.00 are $9: within $20, not within $5. The alternatives were to raise the `api-key` budget to at least $9, or to leave the proposal author at $1.50. Both go against the owner's decision (4 December 2026), and `api-key` is now the fallback.
- **In `api-key` mode a `/revise` is refused once the work item has cost over $2.00,** since $3.00 must still fit in $5. If that mode becomes the normal one again, revisit its budget.

### ADRs

No new ADR. ADR 0006 is amended: cloud runs use the mode the deployment sets, now `subscription`, with the reason, the accepted risk and the paused Agent SDK credit. ADR 0015 is amended for the budget check per mode and the question budget. ADRs 0008 and 0011 get short amendments, since both name the spend-limited API key as what a cloud leak exposes.

## Risks / Trade-offs

- **The token leaks from the build container** → accepted by the owner. Nothing new limits it. If it happens, revoke the token in the Claude account and store a new one.
- **Cloud runs use up the owner's own Claude limits, or the other way round** → `/resume` after the reset, or deploy in `api-key` mode.
- **The token expires after a year** → every session then fails with an authentication error and the work item escalates. `CLAUDE.md` gets the renewal steps. A new value needs no deploy, because ECS reads the parameter when a task starts.
- **The estimated cost is no longer money** → the summary and the pull request already name the mode. The budgets still act on the estimate, so a command can be refused at $20 although nothing is charged. That is the guard against a loop that uses up the plan.
- **Estimates of the two modes differ slightly** → the SDK caches prompts for 1 hour on a subscription and 5 minutes on an API key, and prices the writes differently. Compare tokens, as ADR 0006 says.
- **Doubled session budgets cost real money in `api-key` mode** → the workspace's $20 monthly limit stays the hard stop.
- **Larger sessions reach the plan's usage limit sooner** → as above; the turn caps and retry limits are unchanged.
- **Anthropic changes the terms or the billing** → the setting goes back to `api-key`.

## Migration Plan

1. The owner runs `claude setup-token` and stores the token as the SecureString `/factory/claude-code-oauth-token` in eu-central-1, with the value kept out of the shell history. This comes first: tasks cannot start while the parameter is missing.
2. Check that no execution is running or paused. One that is would continue on the new task definitions and mix both modes, which the records handle but which would blur the check in step 5.
3. `pnpm infra:diff`. Expect the four task definitions, the execution roles' parameter access, and new images, which carry the role and target configs.
4. `pnpm infra:deploy`, with the owner's confirmation, then `pnpm test:cloud`.
5. One small `vocab` issue to a pull request. Every attempt shows `subscription`, and the factory's workspace in the Anthropic console shows no new spend.

Local runs need `pnpm image:build` after the change, since the build image holds the role and target configs.

**Rollback:** set `factory:authMode` to `api-key` and deploy. The API key's parameter is never removed. The budgets need no rollback: the $5 applies again by itself.

## Cloud results

Times are UTC, 2026-12-04. The owner ran both deploys, with no execution running.

- **First deploy** (16:58). All four task definitions hold `CLAUDE_CODE_OAUTH_TOKEN` and not `ANTHROPIC_API_KEY`, with `FACTORY_AUTH_MODE=subscription`: worker and boundary check at revision 16, build and build boundary check at revision 10.
- **First run of 5.3** (16:59): 4 of 5 tests passed. "Build boundaries hold in Fargate" failed because the test expected the token in the environment of the session's Bash commands, and the CLI withholds it (D3). The session itself succeeded on the token. The test and the scenario were corrected, and the corrected test passed in the build image on local Docker in `subscription` mode.
- **Second deploy** (20:11), with the corrected test in the images: revisions 17 and 11, the same credentials.
- **Second run of 5.3** (20:13): 3 files, 5 tests passed in 131 s, including "Boundaries hold in Fargate" and "Build boundaries hold in Fargate". The files were `boundaries.cloud.test.ts`, `build-boundaries.cloud.test.ts` and `webhook.cloud.test.ts`; `resume.cloud.test.ts` and `stop.cloud.test.ts` were not run.

### Proof run (task 5.4)

`vocab` issue [#39](https://github.com/miklospocsaji/vocab/issues/39), "List the words looked up more than once" (change `add-list-the-words-looked-up-more-than`, `small`, one task), ended in pull request [#41](https://github.com/miklospocsaji/vocab/pull/41).

- **Execution:** `issue-39-13915638-f020-11f1-9799-e55df5c4d8c3`, 20:20:00 to 20:42:39, `SUCCEEDED`, with about 4 minutes of it waiting for the approval. Every role needed one attempt, and Review approved in round 1 with no findings.
- **Auth mode:** the proposal summary says `subscription`. The pull request's cost note says "Every attempt ran in `subscription` mode, so no money was charged per token." Both build sessions' `messages.jsonl` report `apiKeySource: none`, so neither used an API key.
- **Anthropic console:** the factory's workspace shows no spend for the run (checked by the owner).
- **Tokens:** 321,312 (input 40, output 11,790, cache read 220,454, cache write 89,028).
- **Estimated cost:** $0.63, of the $20 `subscription` budget.

| Role | Attempts | Estimated cost |
|---|---:|---:|
| proposal-author | 1 | $0.25 |
| planner | 1 | $0.08 |
| test-author | 1 | $0.15 |
| implementer | 1 | $0.09 |
| reviewer | 1 | $0.06 |
| **Total** | 5 | **$0.63** |
