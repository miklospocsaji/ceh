# Proposal

Written on 21 December 2026, at the end of the session that proved `add-qa-skip-check` on `vocab` issue #53. The design, specs and tasks were written the same day, in a fresh session, and corrected this text where they decided otherwise. The last three sections, "Evidence", "Where the code is" and "Handoff", hold what it needs from that session.

## Why

The new QA works: #53's run ended `clean`, and the change was released to production. But the run came close to stopping for reasons that had nothing to do with `vocab`. It would then have escalated, and the owner's `/resume` would have started QA again with all 66 checks open.

1. **A sign-in lost what it typed.** Attempt 9 failed at the last step, with the message "Missing email address". The screenshot shows the password filled in and the email field empty. The same login and steps worked in the six other attempts of the run. The likely cause is that the script typed the email before Cognito's page had finished loading, and the page then cleared the field. This is inferred from the screenshot and has not been reproduced.
2. **That failure used up the run's only spare sign-in.** A second failed sign-in in the same QA run escalates. The rule is from when a run had one session. #53's run signed in seven times, so the same small failure rate now stops far more runs.
3. **A check can stay open for ever.** "Upload on the page shows the same messages" needs "Uploading…" to be seen while the API has not answered. The browser tool returned only after the upload had finished, so the explorer never saw it. Attempt 10 called the check `unchecked`, which never settles, however often it is repeated. The run ended only because attempts 11 and 12 happened to call it `skipped` (`cannot-arrange`) instead.
4. **The explorer could not use data it had.** "Stem differing only in case is not shown" was skipped twice, since no QA file holds the word "Rocky", which the scenario names. But `kindle.db` holds 28 words of exactly this kind, such as "Amid" with the stem "amid". The explorer saw "Amid" shown without a stem, and could not know what its stem was: the page does not show it, and nothing in its prompt says so.
5. **One session came within one turn of the cap.** Attempt 10 (8 upload scenarios) took 99 model responses, and `maxTurns` is 100. If the cap counts responses, which fits all the evidence, one more would have lost the report and split the batch. The other sessions took 20 to 55.

## What Changes

### The sign-in checks what it typed

- Before each `click` step, the sign-in reads back every field it has filled since the click before. If one no longer holds its value, it is filled again, at most 3 times, and then the click follows.
- **Checking right after typing is not enough:** the page may clear the field later, while the next one is being filled. The check belongs just before the click.
- If a field still does not hold its value, the sign-in fails as `login-failed`, naming the step and the field. The message never holds the value, or any part of it. The task's log names each field that had to be filled again.
- The target's sign-in steps do not change.

### Two failed sign-ins in a row escalate, not two in a run

- A session that ran, whatever came of it, proves that the login works, so it starts the count again. A task that left no outcome proves nothing, so it does not.
- This cannot loop: after a failed sign-in comes either a session or a task without an outcome, which count toward the session limit, or a second failure, which escalates.
- A failed sign-in still counts toward no session limit, and neither counts toward nor resets the failed sessions in a row.
- The escalation comment says how many sign-ins failed in a row.

### The explorer is told what to do with a moment it cannot catch

- Its prompt says that the browser tools return only once the page has settled. A state that lasts only until the server answers, such as a loading message, may therefore never be seen.
- If it tried and could not see such a state, the check is `skipped` as `cannot-arrange`, with a note of what it did see, and never `unchecked`. `unchecked` stays for what it did not get to.
- The rest of the THEN is still checked. If that part is wrong, the check is a `fail`.
- The rule that a skip needs two sessions stays, and so does the rule that `unchecked` never settles.

### QA's files say what the page cannot show

- `target.yaml`'s `about` line of `kindle.db` also says that some of its words differ from their stem only in case, and names a few, such as "Amid" with the stem "amid".
- No new word and no changed file. A general scenario can be checked on another word of the same kind, and the prompt says so: a word or number a WHEN names is an example, if the explorer's data has another that brings about the same situation.

### The turn cap

- `maxTurns` of `qa-explorer` goes from 100 to 150. The $5.00 budget still bounds a session: attempt 10 cost an estimated $2.18.
- The owner confirmed this on 21 December 2026.

## Out of scope

- **Settling `unchecked` after some number of sessions.** It would let a session that stops early pass for a finished one, which is what `add-qa-skip-check` removed.
- **Slowing the API down for QA,** by a proxy, request interception or a throttled network. It would make states such as "Uploading…" visible, but it is a new tool with its own risks.
- **Judging a note's wording,** as before.
- **Retrying the sign-in inside one QA task.** The retry is a new task, which takes about a minute and a half. If the read-back does not help, that is the next step.
- **A QA user of its own.** Published screenshots show the owner's email address, which the owner accepted on 6 December 2026.
- **`vocab`'s seven minor findings** from the run. They suit a small `vocab` issue: words breaking mid-word on a phone, "1 books", the not-found page with no link back and about 5 seconds before it shows, and a small touch target for "<<<".
- **`add-test-defect-route`,** which is a change of its own.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: "A failed sign-in runs no session" (two in a row), and a new requirement that a sign-in that worked starts the count again
- `roles`: the scripted sign-in reads its fields back; the QA explorer's prompt on states too brief to see and on examples in a WHEN; what `vocab`'s QA file `kindle.db` says of itself; and "QA explorer is told its limits and its order", whose scenario no longer holds the number of turns

## Impact

- **Code:** `factory/worker/src/qa-browser.ts` and `qa.ts` (the sign-in), `factory/orchestrator/src/qa-progress.ts` and `check-qa.ts` (the limit and its comment), `factory/roles/qa-explorer.md` and `qa-explorer.yaml`
- **Config:** `targets/vocab/target.yaml`, one line, and the same line in `factory/target/src/testing.ts`; no file under `qa-files/`
- **Documents:** ADR 0019 (an amendment, and its line "is retried once, and escalates"), `CLAUDE.md` ("The second failed sign-in of a run escalates"), the M4 document's section 5, and the brief. The brief and `CLAUDE.md` say that M4.5 has three changes; this makes four.
- **Not expected to change:** the state machine, task definitions, IAM, secrets, the ledger, the formats of a QA input and report, and `vocab`. A deploy brings new images only.
- **Cost:** none for the fixes. A higher cap lets a session cost more, up to its $5.00.
- **Complexity:** `large` by the rule in `openspec/config.yaml`, since it touches two capabilities. In size it is small: about four short tasks and a proof.

## Questions for the design

Each has the recommendation this proposal assumes. `design.md` follows all four, and the owner confirmed the first on 21 December 2026.

1. **Raise `maxTurns` to 150?** Yes. The alternative is smaller batches, but the other three full batches fitted easily, and it would add a session and a sign-in to every large run. Leaving it at 100 is also safe, since a stop on the cap splits the batch, but it throws away a whole session's work. The owner said yes.
2. **How many times is a field filled again?** Three, with a short wait between them. The step's 30-second timeout still holds.
3. **Can the lost email be reproduced?** Make the fixture's sign-in page clear its email field when the password field gets its first input, which gives a failing docker test first. Clearing it shortly after the page loads would depend on timing. Real proof on Cognito is only statistical.
4. **Should a second kind of `about` be structured data?** No. One line of text is enough, and it is already in the prompt.

## Evidence

Read from the artifact bucket on 21 December 2026.

**The run.** `s3://factory-artifacts82dd59a1-jharb4dcgffq/qa/add-browse-a-trajectory-s-words/<n>/` (`AWS_PROFILE=ceh`, eu-central-1), attempts 6 to 12, on commit `9780811`. Objects expire after 180 days. The report is on `vocab` pull request #54 (comment 7923406152). The same run is described in `add-qa-skip-check`'s `design.md`, "Proof run" (archived as `2026-12-21-add-qa-skip-check`).

| Attempt | Scenarios | Model responses | Turns as reported | Estimated cost | Result |
| --- | --- | --- | --- | --- | --- |
| 6 | 10 | 52 | 110 | $1.54 | 20 of 20 checks settled |
| 7 | 8 | 55 | 92 | $1.36 | 14 of 16; "Rocky" skipped |
| 8 | 7 | 38 | 111 | $1.18 | 14 of 14 |
| 9 | 8 | none | none | $0 | `login-failed` |
| 10 | 8 | 99 | 125 | $2.18 | 14 of 16; "Uploading…" `unchecked` |
| 11 | 2 | 36 | 81 | $0.88 | "Rocky" settled as skipped; "Uploading…" skipped once |
| 12 | 1 | 20 | 43 | $0.45 | "Uploading…" settled as skipped |

**Turns.** The SDK's `num_turns` is the number of tool calls plus one. `maxTurns` does not cap that: attempts 6, 8 and 10 reported more than 100 and were not stopped. Model responses are the distinct `message.id`s of the `assistant` messages in `messages.jsonl`. No session has been seen to stop on the cap since batches exist, so that it counts responses is a conclusion, not an observation.

**The failed sign-in.** `9/output/outcome.json` says "the sign-in failed at step 5 (wait for the origin https://test.vocab.logtion.app and the text "{username}"): page.waitForURL: Timeout 30000ms exceeded". Its screenshot is `9/output/login/failed.png`. The steps are `qa.login` in `targets/vocab/target.yaml`: click "Sign in", fill "Email address", fill "Password", click "Sign in", wait.

**What the explorer tried for "Uploading…":**
- Attempt 11 called `browser_wait_for` with the text "Uploading…" for 0.2 and 0.1 seconds right after the click.
- Attempt 12 submitted by keyboard. Its note: "by mouse click and by keyboard Enter alike, the browser tool waits until the API answers before it returns".

`vocab`'s own tests cover the state (`app/web/test/Upload.test.tsx` and `TrajectoryPage.test.tsx`).

**The words.** In `kindle.db`, 28 words differ from their stem only in case, and 23 in `kindle-older.db` and `kindle-one-more-lookup.db`. `kindle-rare-lookups.db` has none, and no file has "Rocky" as a word. Among the 28 are Amid, Beads, Colon, Grace, Triage and Vat, all with a lowercase stem; "taffy" goes the other way.

## Where the code is

- **The sign-in:** `signIn` in `factory/worker/src/qa.ts` walks the target's steps on a `SignInBrowser`. The real one is `PlaywrightSignIn` in `qa-browser.ts`, whose `Locator` interface lists the few Playwright methods it uses and has no way yet to read a field's value (`inputValue` in Playwright). `qa.test.ts` has a fake browser and pins the calls in order.
- **The fixture:** the sign-in page is in `factory/worker/test/qa-fixture/site.ts` (`GET /login`). `qa-image.docker.test.ts` drives it with no model, and `qa.live.test.ts` with one.
- **The limit:** `MAX_QA_LOGINS` in `factory/orchestrator/src/qa-run.ts`. It is applied in `ending` in `qa-progress.ts`, which counts every `login-failed` of `progress.sessions`. `failedInARow` beside it shows how a count in a row is done. `escalateRun` in `check-qa.ts` counts them again for its comment.
- **Tests that say the old rule:** "gives the same batch after a failed sign-in, and escalates on the run's second" in `qa-progress.test.ts` fails a sign-in, runs a session and fails again, so it must change. "Scenario: Second failed sign-in escalates" in `check-qa.test.ts` has two in a row and stays.
- **The prompt:** `factory/roles/qa-explorer.md`, sections "How to work" and "Statuses". `qa-explorer.test.ts` checks its wording. The files' `about` lines reach the prompt through `renderQaPrompt` in `factory/roles/src/prompt.ts`.
- **The config:** `targets/vocab/target.yaml` and `testTarget()` in `factory/target/src/testing.ts` must be equal, and a test compares them.

## Handoff

**State on 21 December 2026.**
- `vocab` #53 is `released` (production runs `1447360`), `test` is free, and no execution runs. `test` still runs `9780811` until the next work item deploys.
- `add-release-checks` and `add-qa-skip-check` are archived. `ceh`'s deployed code is commit `3aee431` on the branch `m45-or-m6`; the commits after it change documents only.
- Both open changes, this one and `add-test-defect-route`, have their specs, design and tasks, and `openspec validate --all --strict` is green.

**Order.** This change before `add-test-defect-route`: it is small, and the next `vocab` issue would meet all of this. The owner confirmed the order on 21 December 2026, and with it that M4.5 has four changes: `add-release-checks` and `add-qa-skip-check`, both done, then this one, then `add-test-defect-route`.

**Proving it.**
1. Unit tests, then `pnpm test:docker` with the fixture page that clears its field.
2. `qa.live.test.ts` on Opus, about $0.13. Run it with `--reporter=default --silent=false`, or Vitest hides its figures.
3. The proof run before the deploy (task 6.1): one session in the local QA image against `test`. The owner agreed on 21 December 2026 to the use of the QA login for it. The commands are in `design.md`, "Running the proof".
   - Build it: `docker build --platform linux/amd64 -f factory/worker/Dockerfile --target qa -t ceh-qa:local .` It goes stale with every change under `factory/` or `targets/`.
   - Give it a store folder, writable by the container's user, that holds `qa/<change-id>/next.json` and `1/input.json`. `writeFixtureInput` in `qa-fixture/harness.ts` shows how to make the input with `planQa`, and `advanceFixture` how to judge the report.
   - Run it with `--cap-drop ALL`, the store at `/store`, `FACTORY_STORE_DIR=/store`, `FACTORY_AUTH_MODE=subscription`, and `FACTORY_QA_LOGIN` and `CLAUDE_CODE_OAUTH_TOKEN` passed by name, never on the command line.
   - It creates and deletes entries as the QA user. The address it tests comes from `target.yaml` in the image, not from the input.
4. The next `vocab` issue that goes through QA. There is no work item left to resume for it, so the archive does not wait for it.

**Practical notes.**
- The ledger's tests need `pnpm db:up` and `FACTORY_DATABASE_URL=postgres://factory:factory@localhost:54329/factory`. The value in `.env.local` works when the shell reads the file (`set -a; . ./.env.local; set +a`), not when read with `cut`.
- The full unit suite takes about 100 seconds. Splitting it with `--shard` was slower.
- The owner runs `pnpm infra:diff` and `pnpm infra:deploy`, since both need the budget email. The diff should show one new image tag in each of the 8 task definitions and nothing else. The deploy can be checked in AWS: every task definition of the stack on its newest revision, with the image tag of the diff.
- `https://api.test.vocab.logtion.app/health` answers 500 on the first call after a pause, then recovers. This is probably Aurora waking up.
