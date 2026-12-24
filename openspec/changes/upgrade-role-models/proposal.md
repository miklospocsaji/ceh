# Proposal

Written on 23 December 2026, after the owner decided that every role moves to Opus 5.6: "I want an effective factory, not cheap factory." It is a change of its own between M4.5 and M6. It is built after `add-test-defect-route` is merged to `master`.

## Why

Principle 10 of the brief says "Cheapest model that passes". `vocab` issue #53 showed what that costs. It was released, but only after 92 attempts and several escalations before its last QA run, some of which the owner mended by hand:

- **The test author (Sonnet 5.5) wrote wrong tests.** Three tasks escalated in Build although their code was right.
- **The failure classifier (Haiku 5.5) misread the evidence.** It labelled a test that timed out every time `flaky`, twice, and blamed load.
- **The implementer (Sonnet 5.5) needed 30 attempts for 9 tasks.** Many of them were spent on the wrong tests, so this does not show how good it is on right ones.
- **QA already moved to Opus 5.5** on 21 December 2026, because Sonnet skipped scenarios that a browser could check.

`add-test-defect-route` gives a wrong test a way back to its author. This change aims at fewer wrong tests, wrong labels and failed attempts in the first place. That stronger models bring this is expected, not measured: the next `vocab` issues will show it.

Two facts make it more than a new model name:

- **No role states its effort.** The factory passes none, so each session runs at a default that differs by model. On the Claude API it is `high` for Sonnet 5.5 and `medium` for Opus 5.6. A plain swap could make a role think less.
- **The pinned Agent SDK is older than Opus 5.6.** The CLI in 0.3.310 does not contain the name `claude-opus-5-6`. The one in 0.3.357 does.

## What Changes

- **Every role runs `claude-opus-5-6`.** The proposal author, the architect and the QA explorer come from Opus 5.5, at the same price. The design reviewer, planner, test author, implementer and reviewer come from Sonnet 5.5, at twice the price per token. The failure classifier comes from Haiku 5.5.
- **A role config states its effort.** `effort` is a new required field: `low`, `medium`, `high`, `xhigh` or `max`. The runner passes it to the session. A config without it is refused.
- **Session budgets follow the price.** A role that comes from Sonnet gets twice its budget. Turn caps stay.

  | Role | Effort | `maxBudgetUsd` |
  | --- | --- | --- |
  | proposal author, architect | `high` | 3 (unchanged) |
  | design reviewer | `high` | 1 → 2 |
  | planner | `high` | 1.50 → 3 |
  | test author | `high` | 2 → 4 |
  | implementer | `high` | 3 → 6 |
  | reviewer | `high` | 1.50 → 3 |
  | QA explorer | `medium` | 5 (unchanged) |
  | failure classifier | `medium` | 0.10 → 0.30 |
  | question sessions (`overlays/question.yaml`) | `medium` | 0.60 (unchanged) |

- **`vocab`'s work-item budget goes from $50 to $80** in `subscription` mode. It stays $5 in `api-key` mode. As today, only `/revise` and `/question` are checked against it.
- **The Agent SDK goes from 0.3.310 to 0.3.357,** in the three packages that pin it. The checks on its behaviour run again (ADR 0001).
- **A guard that fails blocks the call.** The new SDK documents that a tool call goes ahead when its hook throws. The path and read guards now state `onFailure: "block"` (owner, 24 December 2026).
- **Principle 10 becomes "Most effective model first".** Every role runs the strongest model that suits its work. A cheaper one replaces it only when measurements show equal results. ADR 0021 records it.

## Out of scope

- **Enforcing a budget during a run, and recognising the plan's usage limit.** This is the next change, `add-spend-limits`. This change makes it more urgent: see "Risks" in `design.md`.
- **Fable 5.2.** It costs twice what Opus 5.6 does. It can be tried where Opus falls short.
- **A different model or effort for a retry,** or per task size. M7's benchmark is the place to compare them.
- **Rewriting the role prompts for Opus 5.6.** A prompt changes here only if a live test fails because of it.
- **Raising turn caps.** An escalation names the cap if one is too low.
- **The boundary tests' throwaway roles.** They stay on Haiku 5.5: they test the runner and not a role's judgement.
- **The retro role.** It does not exist yet. The brief's table gives it the new default.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `roles`: a role config states its effort and the session runs at it; every role runs Opus 5.6; the effort is set in the role's YAML only, like its limits; question sessions have an effort of their own; a guard that fails blocks the call.

`orchestration` and `gates` do not change.

## Impact

- **Code:** `factory/roles/src/config.ts`, `runner.ts`, `question.ts`, `reviewer-modes.ts` and `testing.ts`; the nine role YAMLs and `overlays/question.yaml`; the SDK version in `factory/roles`, `factory/ledger` and `factory/worker`.
- **Target:** `budgetUsd.subscription` in `targets/vocab/target.yaml`, and the same value in `factory/target/src/testing.ts`.
- **Tests:** those that repeat a model name read it from the role's YAML instead.
- **Cost:** #53 would have cost an estimated $43 instead of $28, at the same number of tokens. `design.md`, decision 5, has the sum. In `subscription` mode nothing is charged per token, but the plan's usage limits are reached sooner.
- **Deploy:** new images for every task. No migration, no new AWS resource and no new secret.
