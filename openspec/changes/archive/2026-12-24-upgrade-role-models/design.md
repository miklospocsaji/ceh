# Design

## Context

See `proposal.md` for the motivation. What shapes the approach:

- **Model and limits are already configuration.** Each is one line in `factory/roles/<role>.yaml`, validated by `RoleConfigSchema` in `config.ts` and passed to `query()` in `runner.ts`.
- **Three places build a role from another:** `questionRole` (`question.ts`) and `reviewerRevisionRole` (`reviewer-modes.ts`) list the fields they copy and parse them with the same schema. A new required field that they leave out fails at once.
- **The SDK takes `effort`** as an option of `query()`: `low`, `medium`, `high`, `xhigh` or `max`. Pinned 0.3.310 has it already.
- **A session's real effort can be read in a hook.** `PreToolUse` input has `effort.level`, which is the level after any silent downgrade for the model. The init message has a similar field, but the SDK's types say that not every host sends it.
- **The session's environment is an allowlist** (`childEnv`), so an effort variable of the container cannot reach the CLI.

Checked while writing this, on 23 December 2026:

- Prices per million tokens, input and output: Opus 5.5 and 5.6 $4 and $20, Sonnet 5.5 $2 and $10, Haiku 5.5 from $0.10 and $0.50.
- `claude-opus-5-6` is in the CLI of SDK 0.3.354 and 0.3.357, and not in that of 0.3.310. Whether 0.3.310 would run it anyway was not tried.
- Opus 5.6 needs 30-day data retention. An organisation with standard retention has nothing to do.

## Goals / Non-Goals

**Goals:**
- Every role runs Opus 5.6 at an effort that its YAML states.
- A later change of a role's model, effort or limit is one line in its YAML, plus the requirement and its test for a model.
- A role is not stopped on its budget only because its model costs more.

**Non-Goals:** those in the proposal's "Out of scope". No role's tools, writable paths, turn cap, prompt or result schema changes.

## Decisions

1. **All nine roles run `claude-opus-5-6`, with one requirement and one test for it.** The model name stays in each role's YAML. One test loads every role and compares its model. The other tests read the model from the YAML, as they do the limits.
   - *Rejected:* keeping the implementer on Sonnet at first, to see the effect of better tests and labels alone. The owner wants it moved now.
   - *Rejected:* one default model in code, with exceptions in the YAMLs. The YAML would no longer say what a role runs.
   - *Rejected:* Opus 5.5. It costs the same and is the older model.

2. **`effort` is required, with no default.** A missing line would bring back what this change removes: an effort that depends on the model.
   - The schema accepts the five levels the SDK names. An unknown one is refused when the role is loaded, before any session.
   - `reviewerRevisionRole` copies the reviewer's effort.

3. **`high` for the roles that write or judge, `medium` for the rest.**
   - *High:* the proposal author, architect, design reviewer, planner, test author, implementer and reviewer. An error of theirs costs whole attempts or rounds later.
   - *Medium:* the QA explorer, whose Opus 5.5 runs were clean and which sets no effort today, so that this change does not also make its sessions longer. The failure classifier has one short decision and 3 turns.
   - Anthropic's guide for Opus 5.6 says to start at `medium` and to test other levels. The owner chose `high` for effectiveness. If the proof run shows sessions that stop on their budget, `medium` for that role is the first thing to try.
   - *Rejected:* `xhigh`. Nothing measured asks for it, and it uses more of the plan's limits.

4. **Question sessions have their own effort, `medium`, in `overlays/question.yaml`.** They answer a short question in at most 10 turns and $0.60. At their author's `high`, an answer could stop on that budget. `questionLimits` reads and validates the new line with the other two.

5. **Budgets of the roles that come from Sonnet double, since the price does.** The cost of #53 at Opus prices, with the same tokens:

   | Role | In #53 | At Opus prices |
   | --- | ---: | ---: |
   | proposal author, architect, QA explorer | $13.59 | $13.59 |
   | test author | $4.10 | $8.20 |
   | implementer | $8.46 | $16.92 |
   | planner, reviewer | $1.70 | $3.40 |
   | failure classifier | $0.06 | about $1.20 |
   | **Total** | **$27.91** | **about $43** |

   - `high` effort can add tokens, and better first attempts can save some. Neither is in the sum.
   - The classifier's 20 calls would have cost about $0.06 each, too close to its $0.10. It gets $0.30.
   - Three Proposal attempts are $9 at most, well within $80, so "Proposal attempts fit the work-item budget" holds.

6. **`vocab`'s `subscription` budget becomes $80.** At $50, an issue somewhat larger than #53 would have its `/revise` refused at acceptance. The `api-key` amount stays $5. In that mode a work item of this size already passes it, and it needs another look if the mode becomes the normal one (ADR 0015).

7. **The SDK goes to 0.3.357 as the first task, on the old models.** A failure then points to the SDK and not to the model. It is 47 releases, so these checks run again:
   - the unit tests and the typecheck, which cover the message shapes
   - `pnpm test:live`: the path and read guards, the denied tools, isolation from local settings, structured output
   - `pnpm test:docker`: the images, the boundaries in a container with no added capabilities, the QA browsers
   - `pnpm test:cloud` after the deploy: the boundaries on Fargate

   If 0.3.357 fails a boundary check, the task stops and the owner is told. No boundary is loosened to make it pass. The first version known to have the model is 0.3.354.

8. **A live test reads the effort a session really runs at.** It starts a role with a `Read` call and compares `effort.level` in the `PreToolUse` hook with the YAML. A unit test alone would show only what the runner asks for.

9. **The live tests' cap stays at $0.50** (owner, 24 December 2026; the first plan was $1). `LIVE_CAP_USD` holds a real role's session to it. The dearest session under it cost $0.20 on Opus 5.6.

10. **A guard that fails blocks the call** (owner, 24 December 2026, found while upgrading the SDK). The types of 0.3.357 document what 0.3.310's did not: when a hook throws or returns an invalid answer, the tool call goes ahead by default (`onFailure: "continue"`). Both guards can throw, for example when the worktree's real path cannot be read, and the path guard on a symlink loop.
   - `runner.ts` sets `onFailure: "block"` on both matchers. The guards themselves do not change.
   - A unit test shows that both matchers state it, and a live test that a real session's call is blocked when its guard throws.
   - A control on 0.3.357 without the option showed the gap: with a guard that throws, `Write` created the file and `Read` returned its content. A guard that answers invalidly let `Write` through as well. No real guard was seen to throw. Whether 0.3.310 behaved the same is not known.

## Decision that needs an ADR

**ADR 0021, "Most effective model first":** principle 10's new text, one model for every role, the stated effort, what was rejected in decisions 1 and 3, and when a cheaper model may replace it: when a benchmark or several work items show equal results.

## Risks / Trade-offs

- **The plan's usage limit is reached sooner.** Sessions then fail with `error`, use up their retries, and the work item escalates. → Run one `vocab` issue at a time until `add-spend-limits` ships, and build that change next. After the limit resets, `/resume` continues.
- **Nothing stops an expensive run.** With `add-test-defect-route`, a task can take 9 implementer and 9 test-author sessions before it escalates: $90 at the new caps, more than the work item's whole budget, against $45 before. That needs every session to reach its cap. In #53 an implementer attempt cost $0.28 on average. → `/status` shows the cost, `/abort` stops the run, and `add-spend-limits` enforces a budget.
- **Three things change at once:** the SDK, the models and the effort. → Decision 7 separates the SDK. The model and the effort are not told apart, which is accepted: the goal is a better factory, and M7 compares.
- **The comparison with #53 is rough.** The issues differ, and `add-test-defect-route` changes the numbers too. → The proof run records attempts per task, escalations and cost per role, and claims no more than that.
- **Sessions may take longer.** Anthropic lists Opus 5.6 as slower than the current Sonnet, and `high` thinks more. → The proof run records the time of the build sessions.
- **Opus 5.6 can decline a request** in areas such as biology, cryptography and LLM development. `vocab` is in none of them. A refusal fails the attempt, as any result other than success does.
- **A target's project settings can lower the effort.** Worker and build roles load them, and the SDK clamps the effort to a `maxEffortLevel` there. `vocab` sets none. → Nothing checks for it; the hook of decision 8 would show it.

## Documents to change

- **The brief:** section 2, principle 10; section 4, the models in the table, "Models are starting defaults", the list of what the runner sets (add `effort`, and that a guard that fails blocks the call), and the runner sketch with its SDK version; section 7, a short entry for this change between M4.5 and M6; section 8, a new item "Most effective model (23 December 2026)", with notes on "Budgets per auth mode" and on "QA before `vocab`", which says "against principle 10".
- **ADR 0021,** new. Dated notes in ADR 0007 (a guard that fails blocks the call), ADR 0015 (the $80), ADR 0006 (the budget it names), ADR 0017 (the reviewer's model) and ADR 0019 (the QA explorer's).
- **The M4 document:** the models and budgets of the reviewer (section 3) and the QA explorer (section 5), and the budget per work item in section 9's "Cost".
- **`CLAUDE.md`:** the budget in "Cloud runs", and `effort` beside `maxTurns` and `maxBudgetUsd` in the repo map.
- Text that tells the past stays as it is.

## Migration Plan

1. Merge `master` into this branch once it holds `add-test-defect-route`, then build the tasks.
2. The owner deploys, with no execution running or paused: a paused one would continue on the new models.
3. The next `vocab` issue is the proof run.

**Going back:** a role's model, effort and budget are lines in its YAML, so one role can go back with one deploy. The SDK can stay.

## Open Questions

None.
