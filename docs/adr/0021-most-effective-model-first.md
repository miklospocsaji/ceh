# 0021 Most effective model first

Status: accepted (owner decisions of 2026-12-23 and 2026-12-24, `upgrade-role-models`'s `design.md`, decisions 1 to 6; upgrade-role-models)

## Context

Principle 10 of the brief said "Cheapest model that passes": Haiku or Sonnet by default, and Opus for the spec, the architecture and, since 21 December 2026, QA. `vocab` issue #53 showed what that costs. It was released, but only after 92 attempts and several escalations before its last QA run, some of which the owner mended by hand:

- **The test author (Sonnet 5.5) wrote wrong tests.** Three tasks escalated in Build although their code was right.
- **The failure classifier (Haiku 5.5) misread the evidence.** It labelled a test that timed out every time `flaky`, twice, and blamed load.
- **The implementer (Sonnet 5.5) needed 30 attempts for 9 tasks.** Many of them were spent on the wrong tests, so this does not show how good it is on right ones.

The owner decided: "I want an effective factory, not cheap factory."

No role stated its effort either, so each session ran at its model's default. On the Claude API that is `high` for Sonnet 5.5 and `medium` for Opus 5.6, so a new model name alone could make a role think less.

## Decision

Numbers in brackets are the decisions of the change's `design.md`.

1. **Principle 10 becomes "Most effective model first".** Every role runs the strongest model that suits its work. A cheaper one replaces it only when measurements show equal results. Model choice per role stays configuration, not code.
2. **[1] All nine roles run `claude-opus-5-6`.** The name stays in each role's YAML, and one test loads every role and compares its model. The proposal author, the architect and the QA explorer come from Opus 5.5, the failure classifier from Haiku 5.5 and the other five from Sonnet 5.5. The retro role does not exist yet, and the brief gives it the same default.
3. **[2] Every role states its effort.** `effort` is a required line in the role's YAML: `low`, `medium`, `high`, `xhigh` or `max`. It has no default, and a config without it is refused before any session.
4. **[3, 4] `high` for the roles that write or judge, `medium` for the rest.**
   - *High:* the proposal author, architect, design reviewer, planner, test author, implementer and reviewer. An error of theirs costs whole attempts or rounds later.
   - *Medium:* the QA explorer, whose runs on Opus 5.5 were clean with no effort set, and the failure classifier, which makes one short decision.
   - *Question sessions* have an effort of their own, `medium`, in `factory/roles/overlays/question.yaml`. At their author's `high`, an answer could stop on its $0.60 budget.
5. **[5, 6] Budgets follow the price.** The session budgets of the five roles that come from Sonnet double, as their price per token does, and the classifier's goes from $0.10 to $0.30. The others and all turn caps stay. `vocab`'s work-item budget rises to $80 in `subscription` mode (ADR 0015, amendment of 2026-12-24).
6. **A cheaper model may replace it** when a benchmark (M7) or several work items show equal results. The change that moves the role names those measurements.

## Alternatives

- **Keeping the implementer on Sonnet at first,** to see the effect of better tests and labels alone. The owner wants it moved now.
- **One default model in code, with exceptions in the YAMLs.** The YAML would no longer say what a role runs.
- **Opus 5.5.** It costs the same and is the older model.
- **`xhigh` effort.** Nothing measured asks for it, and it uses more of the plan's limits.
- **`medium` for every role,** where Anthropic's guide for Opus 5.6 says to start. The owner chose `high` for effectiveness. If sessions stop on their budget, `medium` for that role is the first thing to try.

## Consequences

- **The benefit is expected, not measured:** fewer wrong tests, wrong labels and failed attempts. The next `vocab` issues will show it. They differ from #53, and a wrong test now goes back to its author (ADR 0017), so the comparison is rough. The effect of the model and that of the effort are not told apart; M7 compares.
- **A work item costs more.** At the same number of tokens, #53 would have cost an estimated $43 instead of $28. `high` effort can add tokens, and better first attempts can save some; neither is in the sum.
- **The plan's usage limits are reached sooner** in `subscription` mode, where nothing is charged per token. Sessions then fail with `error`, use up their retries, and the work item escalates. After the limit resets, `/resume` continues it.
- **Nothing stops an expensive run until `add-spend-limits`,** the next change. A task can take 9 implementer and 9 test-author sessions before it escalates: $90 if every one reached its budget, against $45 before. Until then one `vocab` issue runs at a time, `/status` shows the cost and `/abort` stops the run.
- **Sessions may take longer.** Anthropic lists Opus 5.6 as slower than the current Sonnet, and `high` thinks more.
- **Going back is cheap.** A role's model, effort and budget are lines in its YAML, so one role can go back with one deploy. The spec and its test name the model too, and change with it.
