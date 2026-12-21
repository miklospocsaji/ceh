# Design

## Context

See `proposal.md` for the motivation and the evidence. A *check* here is one scenario on one viewport (the proposal says *cell*). What shapes the approach:

- **The state machine already loops.** CheckQA answers 23, and the `QA` task runs again on whatever `next.json` names. No bound sits in the state machine, so batches need no new state or exit code.
- **The worker writes the input, and the QA task cannot.** IAM lets the QA task get `qa/*/next.json` and `qa/*/*/input.json` and put only `qa/*/*/output/*`. What the worker keeps in `input.json` cannot be forged by the browser session.
- **A failed attempt has no result.** The ledger keeps a `result` for a succeeded attempt only, and a failure reason for a failed one only.
- **Five places read one attempt's report:** the fix round (`step.ts`), acceptance, `/question`, `/status` with the pull request's body, and Adopt (`qaEscalation`, `qaReopener`). All look for the last succeeded `qa-explorer` attempt.
- **The split was recounted for this design,** from a clone of `vocab` at `a7fae9c` with exact titles: 33 browser scenarios and 26 others, as the proposal says. The 33 belong to requirements of 6, 8, 7, 4 and 8 scenarios. No test name there is escaped, so that trap needs a test of its own.

## Goals / Non-Goals

**Goals:**
- A large change gets through QA without the owner testing by hand, and one refused entry costs one check.
- When QA stops, the owner reads which checks are open and why.

**Non-Goals:** those in the proposal's "Out of scope". Also no change to how findings are classified, or to the 2 QA rounds.

## Decisions

1. **The worker chooses the browser scenarios in `startQa`,** from a detached worktree of its clone at the reviewed head. `factory/gates` gets `scenarioTests(worktree, testsDirs)`, which maps each scenario title to the test files that name it. It shares the file scan with `testNames`, undoes escapes and compares whole titles. `factory/target` gets the glob match, beside the one for writable paths.
   - A scenario no test names should not exist after the coverage gate. If one does, the browser is its only check, so QA gets it, and the plan records that no test names it.
   - `missingScenarios` keeps matching by `includes`: the coverage gate is not this change.
   - *Rejected:* reading the deciding files from a Vitest report. No report of the reviewed head reaches the worker.

2. **`input.json` carries the run's state.** `QaInput` gets `batch` (the scenarios in full, with the viewports and earlier notes) and `progress`, the run as it stood before this session:
   - the plan: the browser scenarios, the number of batches at the start, the titles covered by tests, and those no test names
   - every check: settled or open, its last status, skip reason, note, steps, screenshots, the attempt they came from, and how often it was skipped
   - the batches still to give, the findings, and the sessions so far, with the failed ones in a row

   One pure function, `advance(progress, batch, session)`, gives the state after a session. CheckQA writes that state into the next attempt's input, or ends the run with it. A repeated CheckQA reads the same input and report and gets the same answer.
   - *Rejected:* a `progress.json` beside the attempts. It would be a second copy to keep in step.
   - *Rejected:* the ledger results alone. A failed session has none, yet its notes, first skips and split batch must survive.

3. **A succeeded attempt's `result` is the run's report so far** (`QaRunReport`): the commit, the checks, the open ones, the titles covered by tests, and the findings. The session's own report stays in the artifact store. A session that settles nothing changes no check, so the run's last succeeded attempt always holds everything settled, even when a failed session ends the run. That attempt carries the classification, the pull request comment's marker and the `Factory-QA` trailer.
   - One function, `lastQaRun`, replaces the five lookups. A run has ended when it is `clean` or classified.
   - The verdict is derived where it is needed and not stored, so it cannot disagree with the checks.
   - No migration: `result` is JSONB, and `failure_reason` is free text. The ledger's `FailureReason` gets `no-progress`.

4. **A `blocker` or `major` finding counts as progress.** Otherwise a session that settles no check but finds a real defect would be a failed attempt, and decision 3 would lose the finding.

5. **Batches are packed by first fit.** Each requirement's scenarios go whole into the first batch with room for them, and a requirement with more than 10 is cut into tens. #53 gets 4 batches: 6 and 4, 8, 7, and 8. `QA_BATCH_SCENARIOS = 10` is a constant in `qa-run.ts`. At the half check per turn that attempts 3 and 5 managed on Sonnet, 20 checks need about 40 to 50 of the 100 turns. Task 7.1 measures the rate again on Opus (decision 16).
   - *Measured (task 7.1, 21 December 2026):* #53's first batch, 10 scenarios and 20 checks, run in the local QA image against `test` at `019d21d`. One Opus session settled all 20: 19 passes, and one skip as `other-viewport`. It took 159 seconds and 65 model responses with 94 tool calls. The size stays 10.
   - The SDK reported 95 turns, which is the tool calls plus one, as in attempts 2 to 5. The cap of 100 does not count those: three sessions of the proof run below reported 110 to 125 and were not stopped.
   - *Rejected:* filling every batch to 10 in order. It splits requirements, and each session would repeat their set-up.

6. **What comes next:**

   | The session | The next session gets |
   | --- | --- |
   | settled a check, or reported a `blocker` or `major` finding | the next batch. When none is left, the open checks, packed again |
   | failed without a limit | the same batch, with the evidence |
   | stopped on its turn cap or budget | the first half of the batch, then the other half. One scenario is not split |
   | failed its sign-in | the same batch. The second failed sign-in of the run escalates, as today |

7. **The run ends, in this order of precedence:**
   1. The wrong auth mode: escalate at once, as today.
   2. No check is open, or the session's checks are all `blocked`: end with the verdict.
   3. The third failed session in a row, or the session limit (batches at the start plus 4): end with `issues` if a check failed or a `blocker` or `major` finding is known. Otherwise escalate with the open checks.

   The proposal says only that a limit escalates. Escalating with a known defect would cost the owner a `/resume` and find the same defect again, while the fix round ends in a fresh run anyway. `add-release-checks` already accepts an incomplete report with issues for this reason.

8. **A skip counts only for its own check, in two different sessions.** The first leaves the check open with its note, and the second settles it. Two rules cut across that:
   - A check that a browser did on the other viewport is never settled by a skip, except as `other-viewport`. This keeps `add-release-checks`' rule. An explorer that insists therefore escalates the work item, naming that one check.
   - It is applied to the merged run, so a settled skip opens again if a later session checks the scenario on the other viewport.

   `other-viewport` settles at once if the other viewport was checked. If it was not, it needs its second skip like any other, so a scenario that neither browser can check cannot hold up the run.

9. **The schema checks shapes, and CheckQA checks meaning.** A rule between two fields, such as a skip without a reason, or a screenshot name with a folder in it, would otherwise fail a report of 20 entries in the runner. CheckQA checks a screenshot's name before it builds a key from it. A `fail` or `blocked` always counts, with its bad screenshots dropped: a defect is never lost to a formality. An entry on a check the session was not given is ignored, except a `fail`. A finding may name any scenario of the change.

10. **A change with no browser scenario still goes through the `QA` state.** `startQa` writes an input with an empty batch. The QA task sees it and writes a passed outcome before it signs in or starts a browser, and CheckQA ends the run as `clean`. The report, the ledger and acceptance then have one path.
    - *Rejected:* a branch from CheckTest to AwaitAcceptance. It saves about a minute of a Fargate task, for a change to the state machine and a second place that posts QA reports.

11. **The prompt holds the batch.** `renderQaPrompt` gets one fenced block per requirement: its text, then each scenario's title, WHEN, THEN, viewports and earlier notes. The specs and notes are agent-written, so they stay inside `untrusted()`. The runner's text outside says what the block is, the turn cap from the loaded role, the time zone, and how to treat an earlier skip. `scenarios.json` leaves the input folder, since a second list could disagree with the batch. The test files that decided the plan are in no input.

12. **Target config.** `qa.browserTests` and `qa.timezone` are required, so a new target has to decide them. `qa.files[].fixture` is optional. The time zone goes into the browser servers' `contextOptions.timezoneId`, and `Intl` checks the name when the target loads.

13. **`vocab`'s new files** come from a script beside them, `targets/vocab/qa-files/make.ts`, which a test runs to compare contents.
    - `kindle-rare-lookups.db` is small and made up: a lookup with a `NULL` sentence, and two words last looked up at 2021-03-02T23:30:00Z and 23:30:05Z, the two times the specs name.
    - `kindle-one-more-lookup.db` is `kindle-older.db` with one more lookup of a word and a book it has, under a new id.

14. **`/status` stays ledger-only.** Opening a session records a `qa-progress` event with the settled checks, the total and the session's number, as the release step does. `/status` reads the latest one while the work item is `qa`.

15. **One comment per run, within GitHub's 65,536 characters.** 66 checks now have notes. The table, the findings and the notes of failed, blocked and skipped checks come first. Notes on passes are cut first, then images of passes, and the comment says so.

16. **The QA explorer runs Opus 5.5, with $5.00 a session.** This is the owner's decision of 21 December 2026: QA should be more capable. `qa-explorer.yaml` gets `model: claude-opus-5-5` and `maxBudgetUsd: 5`; `maxTurns` stays 100. Opus costs twice what Sonnet does per token ($4 and $20 per million input and output tokens, against $2 and $10). At $1.50, an Opus session would have half the room, earlier runs already ran short of budget, and decision 6 splits a batch after every budget stop. Cloud runs use the subscription (ADR 0006), so the budget limits an estimate and charges nothing. No spec names a role's model, so no delta changes.
    - *Measured (task 7.1):* an estimated $1.42 for a full batch of 10, just above the $0.50 to $1.35 expected below, and well within the $5.00.
    - *Rejected:* keeping Sonnet and relying on this change's prompt and batches. They are still the main remedy, and the owner wants more capability on top of them.
    - *Rejected:* Opus only for a retried batch. That means two models in one run, costs and behaviour that are harder to compare, and more code.

**ADRs.** No new one. Amend 0019 (who chooses the checks, batches, the verdict, the second skip, the prompt holding specs) and 0014 (`qa.browserTests`, `qa.timezone`, `qa.files[].fixture`).

## Risks / Trade-offs

- **The model skips too easily,** and a second skip is accepted. → The second session gets the note and is told to do what the WHEN says. The report and the acceptance comment name every one.
- **A pass can still be wrong.** Nothing judges a note's wording. → The note and the screenshot are on the pull request, and the owner still approves.
- **"Covered by tests" trusts a test's name.** A web test that mocks the API never proves the two work together. → Such a scenario has a browser test path, so it goes to the browser. Only API and infrastructure scenarios are left out.
- **A run costs more.** #53 may have up to 8 sessions at the role's $5.00 cap, so $40 at worst. That is above the $20 per work item `vocab` had until 21 December 2026, which nothing enforces before M6. → Sonnet sessions have cost $0.26 to $0.67, so Opus sessions should cost about $0.50 to $1.35, and 4 or 5 sessions about $4 to $7. The report shows each one's cost.
  - In `subscription` mode, nothing is charged, but Opus sessions use up the plan's usage limits faster.
  - In `api-key` mode, one QA run can cost more than the $5 per work item.
  - `/revise` and `/question` are refused once the estimated cost so far plus their session's budget passes the target's budget. An expensive QA run can therefore leave the owner without them at acceptance. → #53 had reached $20.16 before its new QA run, so the owner raised `vocab`'s `subscription` budget from $20 to $50 on 21 December 2026 (ADR 0015); M6 revisits the budget.
- **`test` is held longer,** as sessions run one after another. → The four so far took 100 to 208 seconds each. Other work items wait, as today.
- **Ten scenarios may be the wrong size.** → A turn cap halves the batch by itself, and the local run measures it before any deploy.
- **Later sessions meet what a dead session left behind.** → As today: each works on entries of its own.

## Migration Plan

1. Archive `add-release-checks` first: this change modifies and removes requirements it adds. Its task 4.3 waits for #53, which waits for this change. So both are deployed before either is archived.
2. Try it locally in the QA image against `test`, with the owner's consent to use the QA login. `test` must still run #53's commit.
3. Deploy with nothing running or paused. #53 may stay stopped in `qa`: its old reports and inputs are ignored, its `/resume` enters at Review, and the next QA attempt is number 6.
4. No ledger migration, and no change to the state machine, task definitions, IAM, secrets or `vocab`. The diff should show new images only.
5. Rollback: deploy the previous commit with no work item in `qa` or `awaiting-acceptance`, and none escalated on a QA report. The old code cannot read the new results.

## Proof run (task 7.3)

`vocab` #53 (pull request #54), resumed on 21 December 2026 at 19:37 CET. Review, the `test` deploy and its template check passed. QA ran from 19:43 to 20:07 on commit `9780811` and ended `clean`, and the work item awaits acceptance. The old-format reports and inputs of attempts 1 to 5 did no harm.

| Attempt | Scenarios | Settled after it (of 66) | Reported turns | Estimated cost |
| --- | --- | --- | --- | --- |
| 6 | 10 | 20 | 110 | $1.54 |
| 7 | 8 | 34 | 92 | $1.36 |
| 8 | 7 | 48 | 111 | $1.18 |
| 9 | 8 | 48 | none: the sign-in failed | $0 |
| 10 | 8 | 62 | 125 | $2.18 |
| 11 | 2 | 64 | 81 | $0.88 |
| 12 | 1 | 66 | 43 | $0.45 |

Six sessions cost an estimated $7.59, and the work item stands at $27.91.

- **Coverage:** 31 of 33 browser scenarios checked, 26 more covered by tests. The report on the pull request and the acceptance comment say the same. The screenshots were compared with the results and agree.
- **The nine scenarios no session had passed:** eight passed on both viewports. "Stem differing only in case is not shown" was skipped twice, since no QA file holds the word "Rocky".
- **Also skipped twice:** "Upload on the page shows the same messages". The result messages matched, but the browser tool returns only once the API has answered, so "Uploading…" is never seen.
- **Findings:** 7, all minor.

Left for later:
- **The sign-in can lose what it types.** In attempt 9 the email field was empty when the form was sent, though the password was there. The likely cause is that the page was still loading. The sign-in should check each field after filling it.
- **Two failed sign-ins end a run,** a limit from when a run had one session. With 5 to 8, two in a row would fit better.
- **`unchecked` never settles.** Attempt 10 called "Uploading…" `unchecked`, and only a change to `skipped` in the next two sessions let the run end. The prompt should say that a state too brief for the browser tools is `cannot-arrange`.
- **A QA file with the word "Rocky" and the stem "rocky".**
