# Proposal

Rewritten on 20 December 2026, after QA failed three times on `vocab` issue #53. The first version (17 December) knew only the run of that day. The last two sections, "Evidence" and "Handoff", hold what the design needs to know and what was left open.

## Why

**QA has to work without the owner testing by hand.** That is what the factory was built for, and the owner's decision of 20 December 2026: the factory comes before `vocab`, so QA is fixed first and #53 waits for it.

QA has had four sessions on #53 (browse a trajectory's words; 59 scenarios on two viewports, so 118 results, called *cells* here):

| QA attempt | Verdict and result | pass | skipped | unchecked | Turns | Estimated cost |
| --- | --- | --- | --- | --- | --- | --- |
| 2 (17 December) | `clean`, accepted | 41 | 77 | (no such status yet) | 37 of 60 | $0.38 |
| 3 (19 December) | `clean`, refused | 48 | 3 | 67 | 91 of 100 | $0.67 |
| 4 (19 December) | `clean`, refused | 18 | 1 | 99 | 32 of 100 | $0.26 |
| 5 (19 December) | `clean`, refused | 39 | 55 | 24 | 69 of 100 | $0.56 |

No cell failed in any of them. `add-release-checks` added the `unchecked` status and the rule that refuses a `clean` report holding one. The rule works: it stopped three incomplete reports. But nothing makes the next attempt any better, so #53 escalated. The causes:

1. **QA never read what to check.** In all four sessions the explorer opened only `scenarios.json` (titles), and in two of them `README.md`. It never opened a delta spec, so it never saw a WHEN or a THEN. The prompt tells it to start with those two files and names the specs after them.
   - Its passes were therefore judged from titles.
   - It called "API refusal of the table shows its message" `cannot-arrange`. The WHEN says how: open the page's address with a page past the last one, or an unknown sort.
   - It left "Default table matches the fixture" unchecked with "Fixture values not available to me". The THEN lists them.
2. **It is asked about scenarios that are not for a browser.** 26 of the 59 scenarios are about the API and have only API or infrastructure tests. They still take 52 of the 118 cells, and the explorer decides by itself what to call them: `unchecked` in attempts 3 and 4, mostly `not-observable` in attempt 5.
3. **Every attempt starts from zero.** The 33 browser scenarios are 66 cells. Attempts 3, 4 and 5 passed 35, 18 and 39 of them, 41 together, on the same deployed commit. A refused report is thrown away with its passes.
4. **One session does not hold a large change.** The explorer stops by itself with turns left, while "work economically: you have a limited number of turns" doesn't say how many. And its last message is the whole report: 118 entries, 10,000 to 13,000 output tokens.
5. **Some situations can't be arranged with what QA has.** No QA file holds a lookup without a sentence, or adds only lookups to another file. The browsers have no set time zone, while two scenarios need Europe/Budapest.

## What Changes

### The factory decides what QA checks

- **A browser scenario** is one that a test under the target's browser test paths names. The paths are a new list in `target.yaml`, `qa.browserTests` (`vocab`: `app/web/test/**`). A scenario with tests both there and elsewhere is a browser scenario, and so is one that no test names.
- **Every other scenario is covered by its tests.** The coverage gate has already proved that a test names it, and the unit gate that it passes. QA is not asked about it, and the QA report and the acceptance comment count it as "covered by tests".
- The worker decides this when the QA run starts, at the reviewed head, and stores it in the attempt's input. The explorer has no say in it. It may still report a finding about anything it sees.
- A change with no browser scenario runs no QA session. It goes to acceptance, and the comment says that QA had nothing to check in a browser.

### The explorer gets each scenario in full

- The prompt holds every scenario of the session with its requirement, WHEN and THEN, fenced as untrusted data. No file has to be opened first. The input folder stays, for the issue, the proposal and the full specs.
- A target's QA file says which of the repository's fixtures it is a copy of, since the specs use those names. `kindle.db` is `app/fixtures/vocab.db`, and `kindle-older.db` is `app/fixtures/vocab-older.db`.
- The prompt names the session's real turn cap instead of "work economically", and asks for the scenarios one by one, on both viewports.
- A `pass` needs a note that says what was seen. CheckQA refuses the cell without one.

### QA runs in batches and keeps its progress

- **Batches.** A QA run is a list of cells to check. Each session gets a batch small enough for its turns, about 10 scenarios on both viewports, grouped by requirement so that they share their set-up. #53 would take 3 or 4 batches.
- **Progress is kept.** CheckQA merges each session's results into the QA run. A cell that passed is not checked again in the same run. The next session gets the next batch, then what is still open.
- **A report is judged cell by cell.** A cell with a missing screenshot, a missing note or a one-sided skip stays open, and the rest of the report counts. Only a report that can't be read, or that names scenarios it was not given, is refused as a whole.
- **Passes belong to one deployed commit.** A fix round or another deploy starts a new QA run that checks every browser scenario again.
- **Failures are collected.** A `fail` doesn't stop the run: the other batches run first, so one fix round gets everything QA found, since there are only 2 QA rounds. A session in which every cell is `blocked` ends the run at once and is classified as today, because the app is down.

### Limits

- A session that settles no open cell is a failed attempt. 3 in a row escalate, as 3 failed attempts do today.
- A QA run has a session limit: the number of batches plus 4.
- A session that stops on its turn cap or budget loses its report, since the report is its last message. Today it escalates at once. It now counts as a failed attempt, and its batch is split in two.
- **An escalation lists the exact cells still open**, with the last note on each.

### Skips

- A browser scenario may still be skipped as `cannot-arrange` or `missing-file`, but not at the first word. Its cell stays open once, and the next session gets it with the note and is asked to try what the WHEN says. Skipped a second time, it counts as "covered by tests only", and the report and the acceptance comment name it.
- `not-observable` is treated the same way. `other-viewport` is accepted at once, as today, if the scenario was checked on the other viewport.

### CheckQA sets the verdict

- The explorer's report has no verdict any more. CheckQA derives it from the merged cells and the findings:
  - `issues`: a cell is `fail` or `blocked`, or a finding is a `blocker` or `major`
  - `clean`: every cell of every browser scenario is settled, and none of the above
- **There is no `incomplete` that goes to the owner.** The first version of this proposal sent such a run to acceptance, with a list for the owner to try by hand. A run that is not complete now continues up to its limit, then escalates.

### Test data for `vocab`

- New QA files: one with a lookup that has no sentence, and one that is `kindle-older.db` plus a single new lookup of a stored word. They hold made-up or anonymised data only (`vocab`'s ADR 0005).
- A lookup at 2021-03-02T23:30:05Z, which the time zone scenarios name, in one of those files.
- The target names its browsers' time zone, `qa.timezone` (`vocab`: `Europe/Budapest`).

### Reporting

- The QA report on the pull request is one comment per QA run, not per session. It shows the browser scenarios per viewport, the ones covered by tests, the skips with their reasons, and the sessions with turns and cost.
- The acceptance comment says how many browser scenarios QA checked, how many are covered by tests, and which browser scenarios it could not check.
- `/status` names the QA run's progress, such as "41 of 66 checks settled, session 3".

### A stronger model for QA

- The QA explorer runs Opus 5.5 (`claude-opus-5-5`) instead of Sonnet 5.5. This is the owner's decision of 21 December 2026, to make QA more capable.
- Its session budget goes from $1.50 to $5.00. Opus costs twice as much per token, and earlier runs ran short of budget. Cloud runs use the subscription, so the budget is an estimate, not money charged. The turn cap stays at 100.

## Out of scope

- **A guarantee that QA never escalates.** Real defects start fix rounds, and an outage still stops a run.
- **Dropping the owner's `/approve`.** Auto-merge stays postponed until QA's verdict has proved itself (brief, section 8).
- **The e2e gate,** where the repository itself holds browser tests.
- **Parallel sessions.** They would share one QA user and its data.
- **Judging a note's wording,** with a pattern or a model.
- **A second QA login** for scenarios about another user's data.
- **A command that re-runs only QA.** `/resume` still goes through Review and the `test` deploy.
- **The route back to the test author** (`add-test-defect-route`), which comes after this change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: choosing the browser scenarios, batches and merged progress in a QA run, its limits and escalation, what CheckQA accepts, the verdict, and the report, acceptance comment and `/status`
- `roles`: the QA explorer's prompt and report schema, and the target's browser test paths, time zone and QA files

## Impact

- **Code:**
  - `factory/orchestrator`: `qa-run.ts` (`startQa` builds the plan, `openQaAttempt` the batch), `check-qa.ts` (`reportProblem`, `retryOrEscalate`, `route`, the posted report), `acceptance.ts`, `commands/handle.ts` (`/status`), and `resume.ts` and `intake.ts` where they read QA reports
  - `factory/artifacts`: `qa.ts` (`QaInput`, `QaReport`)
  - `factory/roles`: `qa-explorer.md`, `qa-explorer.yaml` (the model and the budget), and `renderQaPrompt` in `src/prompt.ts`
  - `factory/worker`: `qa.ts` (the input folder, the prompt's data, the time zone in `serverConfig`)
  - `factory/gates`: `coverage.ts`, whose scan for test names this reuses per path
  - `factory/target`: the schema
- **Config:** `targets/vocab/target.yaml` and `targets/vocab/qa-files/`.
- **Documents:** amendments to ADR 0019 and ADR 0014, the brief (sections 3, 7 and 8), the M4 document and `CLAUDE.md`. The brief says that M4.5 is `add-release-checks` alone; with this change and `add-test-defect-route` it has three.
- **Expected not to change:** task definitions, IAM, secrets and `vocab`. CheckQA already answers 23, "run the QA task again on the next attempt's input", so batches fit the state machine as it is. The design confirms this, and whether the ledger needs a migration. The new images need a deploy.
- **Cost:** about 3 to 5 sessions for a change like #53. A Sonnet session has cost $0.26 to $0.67 so far, so an Opus session should cost about $0.50 to $1.35. A small change still takes one.
- **Complexity:** `large`, since it changes two capabilities and the report's schema.

## Questions for the design

Each has the recommendation this proposal assumes.

1. **How is the batch size set?** Attempts 3 and 5 settled about one cell in two turns, set-up included, without reading the specs. Start at 10 scenarios (20 cells, perhaps 50 turns) and measure in the local run. A constant in code, not per target.
2. **Is a twice-skipped browser scenario accepted?** Yes, and named to the owner. Escalating instead would stop a whole change for one scenario that only a component test can reach. The risk is that the model skips too easily. The second try and the named list are the defence.
3. **Where is the merged progress kept?** In the artifact store beside the attempts, written by the worker, so that no QA task can forge it, or in the attempts' ledger results. Prefer what needs no migration.
4. **What do readers of the stored report do?** The fix round, acceptance, `/status`, `/question` and Adopt read one attempt's result today. They need the merged one.
5. **How does one session's leftover data affect the next?** Each session signs in afresh, creates its own entries and deletes them at the end. A session that dies leaves some behind, as today.

## Evidence

Read from the artifact bucket and the code on 20 December 2026.

**The sessions.** `s3://factory-artifacts82dd59a1-jharb4dcgffq/qa/add-browse-a-trajectory-s-words/<n>/` (`AWS_PROFILE=ceh`, eu-central-1), with `input.json`, `check.json`, `output/report.json` and `output/messages.jsonl` for `<n>` 2 to 5. Attempts 3 to 5 tested commit `019d21dbd7e2a885546c76b665f52f8cbafe07f1`. Attempt 1 failed before a report. The sessions lasted 113, 208, 100 and 178 seconds. Objects expire after 180 days.

**The split of #53's 59 scenarios,** by which test files name `Scenario: <title>` at the reviewed head `a7fae9cba19f6f2443f604d75fb4690feb7c3820`: 33 under `app/web/test/`, 26 only elsewhere, none without a test.

**Two traps in matching titles to tests:**
- `testNames` scans source text, so a title with an apostrophe can appear escaped (`Word\'s lookups …`).
- `missingScenarios` matches by `includes`, so a title that is the start of another would match both. #53 has no such pair.

**Browser scenarios that no session has passed on either viewport,** attempt 2 included. These are the ones to watch in the first run:

| Scenario | What it needs |
| --- | --- |
| Back link returns to the list | Only to be tried |
| Stem differing only in case is not shown | `kindle.db` has such words, for example "Amid" with the stem "amid" |
| Default table matches the fixture | `kindle.db`, and the values in the THEN |
| API refusal of the table shows its message | An address with a page past the end, or an unknown sort |
| Sentences follow the chosen book | A word looked up in two books, and the book filter |
| Last lookup date uses the browser's time zone | The time zone, and a lookup at the named time |
| Sentence time uses the browser's time zone | The same |
| Lookup without a sentence says so | A new QA file: neither Kindle file has such a lookup |
| Upload that adds only lookups refreshes the page | A new QA file |

**One finding so far,** minor, in attempts 2 and 3: on a 390 px phone the word buttons wrap in the middle of a word ("untenabl / e").

**What limits the design:**
- The delta specs are agent-written, so in the prompt they must be fenced as untrusted data, as `untrusted()` does for retry evidence. `renderQaPrompt`'s comment says that nothing of the input folder is in the prompt; that changes. The explorer still gets no code and no test: the worker passes on which scenarios to check, not the test files.
- The QA image refuses a file named `vocab.db` anywhere, to keep the owner's original out.
- These requirements say otherwise today: "QA attempts are retried with evidence" (a turn cap escalates at once), "QA reports are checked before they count", "QA reports follow their schema", and, in `add-release-checks`' deltas, "An incomplete QA report does not count", "A skip must agree with the other viewport", "The QA report on the pull request names each skip's reason" and "The acceptance comment says what to try and how to answer".

## Handoff

**State on 20 December 2026.**
- `vocab` #53 is `escalated`, stopped in `qa` since 19 December 10:58 CET. Pull request #54 is open, green and mergeable, with head `a7fae9c`. **Don't merge it:** a hand merge releases the change to production at once, without QA.
- `test` is free and still runs #53's version, at https://test.vocab.logtion.app, until another work item deploys.
- `vocab`'s pull requests #55 (longer test timeouts) and #56 (migrations wait up to 2 minutes for a paused Aurora) are merged. The deploy that passed on 19 December includes both.
- `add-release-checks` is deployed and has one open task, 4.3: the proof on a real issue. The template check on `test` is proven. An accepted QA report, the acceptance comment's count and the production deploy are open. Its `design.md` ("Proof run") and `tasks.md` (4.2 ticked) have uncommitted edits in the worktree `m45-or-m6`.

**The way to #53's release.**
1. Design, specs and tasks for this change, reviewed by the owner. Then build it.
2. Try it before any deploy: run the new QA session in the local QA image, with #53's stored `input.json`, against the `test` environment. `factory/worker/test/qa.live.test.ts` and `qa-fixture/harness.ts` show how the image runs locally. This needs the QA login (`/ceh/targets/vocab/qa-login`), so ask the owner first. It creates and deletes entries as the QA user.
3. Deploy the factory, with the owner's approval and with nothing running or paused. `add-release-checks` also asked for no work item stopped in `qa`, because stored reports no longer parsed. #53 is stopped there, so the new code must read or ignore its old reports and inputs, and a test must prove that its `/resume` works.
4. The owner comments `/resume` on #53. It goes through Review, the `test` deploy and the new QA, and then asks for acceptance.
5. The owner's `/approve` releases it. The same run completes task 4.3 of `add-release-checks` if its production deploy passes the template check.

**Order of archiving.** `add-release-checks` first, then this change, because this one modifies requirements that `add-release-checks` adds. Its deltas must be written against the text as it is after that archive.

**Order of work.** This change, then `add-test-defect-route`.

**Found on #53, and belonging to neither this change nor a task yet:**
- A `/resume` was lost on 19 December at 09:20 CET: the command task crashed with Postgres error 57P01 while the ledger was pausing. It posted no reply and nothing retried it. The second one worked.
- A failed migration left `VocabApp-test` in `UPDATE_ROLLBACK_FAILED`, where every further deploy is refused. It took `continue-update-rollback` by hand. The factory deployed again instead of naming that state.
- A review fix round ended with no change to the code and still counted as done, and the next review approved what the one before had refused.
- `vocab`'s `app/web/src/config.ts` ships a retry that only serves wrong test stubs. To remove it, fix the base-less `new URL()` in the stubs of the TrajectoryTable, TrajectoryFilters and TrajectoryUpload tests. It suits a small `vocab` issue after #53.
