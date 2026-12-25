# 0006 Model billing and auth modes

Status: accepted (2026-10-27; owner decision of 2026-10-27); amended 2026-11-02 (`FACTORY_AUTH_MODE`) and 2026-12-04 (cloud runs on the subscription)

## Context

Agent roles run on the Claude Agent SDK, which authenticates in one of two ways:
- with an Anthropic API key (`ANTHROPIC_API_KEY`), billed per token
- with a Claude subscription login (an OAuth token), which draws on the subscription's Agent SDK credit (paused since; see the amendment of 2026-12-04)

M1 runs every role locally on the owner's laptop. From M2, roles run unattended in Fargate. Subscription runs report no exact price per call. The SDK's `total_cost_usd` and `modelUsage` are estimates in both modes. The ledger must still show cost per role, per task and per work item (brief, section 4).

## Decision

- Local runs (M1) use subscription auth, through `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. The token lives in the git-ignored `.env.local`, never in the repo, prompts or logs. The interactive `claude` login is not used, so tests can point `HOME` and `CLAUDE_CONFIG_DIR` at throwaway directories.
- Cloud runs use the auth mode the deployment sets, now `subscription` (amendment of 2026-12-04). From M2 until then they used an Anthropic API key.
- Each role config has `authMode: api-key | subscription`. The runner builds the SDK child's environment explicitly:
  - it passes only the credential for the configured mode
  - it scrubs every inherited `ANTHROPIC_*` and `CLAUDE_CODE_*` variable, so a parent Claude Code session or a stray key cannot change the mode
- A deployment can override the mode for every role with `FACTORY_AUTH_MODE` (`api-key` or `subscription`), and the factory stack sets it from its `factory:authMode` setting. Role configs then keep their local default, and one config serves both environments. Any other value fails the attempt before a session starts.
- The runner verifies the mode from the init message's `apiKeySource`. A mismatch fails the attempt with `auth-mode-mismatch` before any tool runs, and the work item escalates without a retry.
- The ledger records, per attempt:
  - the auth mode the SDK reported
  - the token counts per message, including cache reads and writes
  - the SDK's estimated cost in USD

  Cost is always an estimate. Tokens are kept so cost can be recomputed when prices change.
- Budgets (`maxBudgetUsd` per attempt, and later per work item) apply to the estimate in both modes.

## Alternatives

- **API key everywhere:** exact billing from day one, but M1 experiments would cost money that the subscription already covers.
- **Subscription everywhere:** no API bill, but unattended cloud runs on a personal subscription login are fragile (token expiry, interactive re-login) and tie the factory to one person's account. Rejected in October 2026; the amendment of 2026-12-04 reverses that.
- **Trusting the configured mode without checking:** simpler, but an inherited `ANTHROPIC_API_KEY` would silently switch a local run to paid billing.

## Consequences

- Local and cloud cost figures are comparable only as estimates. The benchmark (M7) compares tokens as well as dollars.
- The setup token expires. When it does, runs that use it fail at once with an auth error instead of falling back to another mode.
- Moving a role between modes is a one-line config change.

## Amendment 2026-12-04: cloud runs use the mode the deployment sets

Owner decisions of 3 and 4 December 2026 (add-cloud-subscription-auth). Cloud runs on the API key cost the owner more than expected while the factory is tested on small changes, and the owner already pays for a Claude subscription. The runner supported both modes; only the stack tied the cloud to the key.

- **One setting decides the mode of every cloud task:** `factory:authMode` in `infra/cdk.json`, `subscription` or `api-key`, committed as `subscription`. There is no default: a missing or unknown value fails synthesis, so a typo never chooses how runs are billed. Changing it takes a deploy and no code change.
- **A task holds only its mode's credential.** The stack injects `CLAUDE_CODE_OAUTH_TOKEN` from the SecureString `/factory/claude-code-oauth-token`, or `ANTHROPIC_API_KEY` from `/factory/anthropic-api-key`. The execution roles can read only the one the mode uses. The API key's parameter stays, so going back is one value and a deploy.
- **The cloud has its own token,** from a separate `claude setup-token` run, so it and the laptop's can be replaced on their own. The token lasts a year, with no interactive login in between. Renewing it is one parameter write and no deploy, since ECS reads the parameter when a task starts. That answers most of the fragility that ruled this out in October.
- **Budgets follow the mode.** A target's `budgetUsd` is $20 in `subscription` mode (for `vocab` $50 since 2026-12-21 and $80 since 2026-12-24), where the estimate is not money the owner pays, and $5 in `api-key` mode (ADR 0015, amendment of 2026-12-04). Session budgets (`maxBudgetUsd`) are one value for both modes, doubled on 4 December 2026: a runaway session uses up the plan's limits too.

Anthropic's rules, read on 3 December 2026:
- The separate "Agent SDK credit" is paused: with a plan login, Agent SDK use [draws from the plan's usage limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan), which cloud runs therefore share with the owner's own Claude use.
- [Products built for others must use API keys](https://code.claude.com/docs/en/legal-and-compliance). The factory serves only its owner. If that changes, the setting goes back to `api-key`.

Consequences:
- **Accepted risk (owner, 3 December 2026):** agent-written code in the build container can read the subscription token and, with no egress control, send it anywhere (ADR 0008, ADR 0011). The token has no spend limit of its own and lasts a year. If it leaks, the owner revokes it in the Claude account and stores a new one.
- A session that hits the plan's usage limit fails with `error`, uses up its retries, and the work item escalates. `/resume` continues it after the limit resets. The factory does not recognise the limit or fall back to the other mode.
- The estimate differs slightly between the modes: the SDK caches prompts for 1 hour on a subscription and 5 minutes on an API key, and prices the writes differently. Compare tokens.

Also considered:
- **Replacing the API key outright:** a little less code, but going back would be a code change, and going back is likely.
- **Switching at run time:** no deploy, but every task would need both credentials, or the build task's role new read permissions.
- **A setting in `target.yaml`:** how the factory pays is not a property of the repository it works on.
