# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory. It is the third of M4.5's four changes, and is archived before `add-test-defect-route` is merged.

Read first, in this order:
1. `CLAUDE.md` and `openspec/config.yaml`
2. `proposal.md` of this change, above all "Evidence" and "Where the code is"
3. `specs/orchestration/spec.md` and `specs/roles/spec.md` of this change
4. `design.md` of this change
5. `docs/adr/0019-qa-in-its-own-container.md`, the Decision and the amendment of 21 December 2026
6. The files a task names, with their tests

Setting up a worktree: `pnpm install`, then `.env.local`, which is git-ignored and so must be copied from another checkout. It holds `CLAUDE_CODE_OAUTH_TOKEN`. Then `pnpm db:up`. If port 54329 is already taken by another worktree's ledger, use that one: it is the same Postgres, and each test makes its own schema. Unit tests run as `FACTORY_DATABASE_URL=postgres://factory:factory@localhost:54329/factory pnpm test [<file>]`.

How it is built:
- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first. The owner has agreed to one use of the QA login, for the one session of task 6.1 (21 December 2026). Any other use is asked for.
- A test that names a scenario quotes its title: `it("Scenario: <title>", …)`.
- A bullet marked "exists" is a scenario whose test is already there.

If `add-test-defect-route` is built at the same time, in another worktree:
- This change still merges, deploys and archives first. The other then takes in the result.
- Both edit `factory/orchestrator/src/check-qa.ts` and `factory/orchestrator/test/check-qa.test.ts`: here only the header comment, `escalateRun` and task 2.2's tests. Keep to those. The other also edits `check-test.test.ts` and `factory/roles/test/prompt.test.ts`, which this change leaves alone.
- Both edit `CLAUDE.md`, the brief and the M4 document. This change edits them first.
- The image tag `ceh-qa:local` is shared by all worktrees. Build the image again just before 5.3 and 6.1 if the other may have built it since.

## 1. The sign-in

- [x] 1.1 Make the fixture's sign-in page lose the email address: in `factory/worker/test/qa-fixture/site.ts`, a script on `GET /login` empties the email field on the first `input` event of the password field, once per load (design, decision 12). In `qa-image.docker.test.ts`, in the `beforeAll` of "QA browsers as factory-qa configures them", check that the attempt's `outcome.json` is `{ passed: true }` before `drive.json` is read, so that a failed sign-in is named, and keep the probe's output. Add a test that this output says that "Email address" was filled again. Run `pnpm test:docker factory/worker/test/qa-image.docker.test.ts` and verify that the new check fails with `login-failed` at step 5, the wait. Record the failure here. It stays red until 1.2 is done.
  - Recorded on 21 December 2026: 1 suite failed on the new check, with 2 tests passed and 11 skipped. The outcome was `login-failed`: "the sign-in failed at step 5 (wait for the origin http://app.test:8080 and the text "{username}"): page.waitForURL: Timeout 30000ms exceeded."
- [x] 1.2 Write failing tests in `factory/worker/test/qa.test.ts`, then the read-back (design, decisions 1 to 4). In `qa.ts`: `value(element)` on `SignInBrowser`, the list of filled fields and the check before a click in `signIn`, the log line, the failure message, and `sleep` in `QaDeps`. In `qa-browser.ts`: `inputValue({ timeout })` on `Locator`, used by `value` with `STEP_TIMEOUT_MS`. `sleep` is optional and defaults to a timer, so `qa-main.ts` and `probe.ts` need no change.
  - `FakeSignIn` gets fields that a test can clear or change, and records its readings. The test "signs in by the declared steps under the origin limits…" pins the calls in order, so it gets the two readings before the second click.
  - For the password scenario, search `outcome.json`, `out` and `err` for the password and for the part the fake field held.
  - Verify with `qa.test.ts`, then with 1.1's docker test, which must pass, with one `POST /login` in the fixture's log. Scenarios:
  - Cleared field is filled again before the click
  - Field cleared by the second filling is caught
  - Field that stays empty fails the sign-in
  - Field the page rewrites fails the sign-in
  - Part of a password is not shown
  - Field of an earlier page is not looked for
  - Failed sign-in names its step (exists; stays green unchanged)

## 2. The count of failed sign-ins

- [x] 2.1 Write failing tests in `factory/orchestrator/test/qa-progress.test.ts`, then `failedSignInsInARow` in `factory/orchestrator/src/qa-progress.ts` and its use in `ending` (design, decisions 5 and 6). Update the comments that state the old rule: `MAX_QA_LOGINS` in `qa-run.ts`, `QaEscalationReason` in `qa-progress.ts`, step 4 of `check-qa.ts`'s header, and "the first sign-in failed" in `state-machine.ts`'s diagram.
  - The test "gives the same batch after a failed sign-in, and escalates on the run's second" states the old rule: rewrite it as the first scenario below. "escalates at the session limit…" and "does not count a failed sign-in among the failures in a row…" stay unchanged.
  - Add a test with no scenario title: a run that alternates failed sign-ins and sessions ends at its session limit, after at most twice that many attempts.
  - Verify with `qa-progress.test.ts`. Scenarios:
  - Session between two failed sign-ins starts the count again
  - Failed session shows that the login works
- [x] 2.2 Write failing tests in `factory/orchestrator/test/check-qa.test.ts`, then the comment in `escalateRun` in `check-qa.ts` (design, decision 7): "failed 2 times in a row", in the comment and in the recorded reason. The `session-limit` comment keeps the total of failed sign-ins; test it with a run that had two that were not in a row. Verify with `check-qa.test.ts`, where the third scenario starts a second run after a deploy as "Scenario: New deploy checks everything again" does in the same file, with a failed sign-in as the first run's last result. CheckQA opens attempt 2 after it, so close that one as `aborted`, as `/abort` does, before the deploy: `startQa` returns an open attempt instead of planning a new run. Scenarios:
  - Second failed sign-in escalates (exists; gets the words "2 times in a row")
  - Task without an outcome says nothing of the login
  - New QA run forgets the last run's failed sign-in

## 3. What the explorer is told

- [x] 3.1 Write failing tests in `factory/roles/test/qa-explorer.test.ts`, then the prompt, `factory/roles/qa-explorer.md`, sections "How to work" and "Statuses" (design, decisions 8 and 9). Name no target's words or messages in it. "Uploading…" and "Rocky" are `vocab`'s. Verify with `qa-explorer.test.ts`, whose other tests stay unchanged. Scenarios:
  - QA explorer knows a state too brief to see
  - Brief state does not hide a failure
  - Missing word is replaced by one of its kind
  - Named file or limit is not an example
  - QA explorer knows a pass needs a note (exists; stays green unchanged)
- [x] 3.2 Write a failing test in `factory/target/test/target.test.ts`, then the `about` line of `kindle.db` in `targets/vocab/target.yaml` and, the same, in `factory/target/src/testing.ts` (design, decision 10). The test reads the number and the words with their stems from the line, and compares them with the `WORDS` table through `node:sqlite`, as the tests on `kindle-rare-lookups.db` do. No file under `qa-files/` changes. Verify with `target.test.ts` and `factory/roles/test/prompt.test.ts`. In `prompt.test.ts`, check that "QA prompt names the turn cap" reads the cap from the role; it does today, so it needs no change. Scenarios:
  - Line on kindle.db agrees with the file
  - QA prompt names the turn cap (exists; stays green unchanged)

## 4. The turn cap

- [x] 4.1 Raise `maxTurns` of `qa-explorer` from 100 to 150, as the owner decided on 21 December 2026 (design, decision 11):
  - First change `factory/roles/test/config.test.ts`, the test "runs the repository's qa-explorer on Opus…", which pins 100 and 5: it keeps the model, and compares the limits with `yamlLimits("qa-explorer.yaml")` of `factory/roles/src/testing.ts`.
  - Then set `maxTurns: 150` in `factory/roles/qa-explorer.yaml`, with its comment saying why.
  - Change the number in the M4 document's section 5 (the role) and in the brief's section 4 (the QA explorer's row).
  - Verify that `pnpm test` passes with no other file changed, and with `grep -rn "100 turns\|100 per session" docs`, each hit read: those that tell the past stay.

## 5. Documents and gates

- [x] 5.1 Update the documents (design, "Documents to change"):
  - ADR 0019: an amendment for this change with decisions 1 to 6, 8, 9 and 11 and what was rejected, the status line, and the consequence that says a broken sign-in "is retried once, and escalates".
  - `CLAUDE.md`: M4.5 is four changes in the order `add-release-checks`, `add-qa-skip-check`, `fix-qa-run-gaps`, `add-test-defect-route`, and closes when all four ship; in the QA paragraph, two failed sign-ins in a row escalate, and the QA task's log names a field that had to be filled again.
  - The M4 document: section 5 (the sign-in reads its fields back; the limit on failed sign-ins) and section 12 (M4.5's count and list).
  - The brief: section 7 (its first paragraph, and M4.5's heading, "Three OpenSpec changes", list and which are done) and section 8 (the items "Closing M4.5" and "QA before `vocab`", which get a note rather than new history).
  - Verify with `grep -rnE "three changes|all three|Three OpenSpec|M4\.5|sign-in" CLAUDE.md docs`, each hit read.
- [x] 5.2 With the ledger up and `FACTORY_DATABASE_URL` set as above, run `pnpm check`, `pnpm gates coverage --change fix-qa-run-gaps --tests factory` and `pnpm test:docker`. Verify that all three pass, and record the results here.
  - Recorded on 21 December 2026: `pnpm check` passes (2020 tests in 103 files; `openspec validate` 5 of 5), the coverage gate says "Every scenario has a test", and `pnpm test:docker` passes (27 tests in 4 files).
- [x] 5.3 Build the QA image and run the live test on it. The test loads `CLAUDE_CODE_OAUTH_TOKEN` from `.env.local` by itself: `docker build --platform linux/amd64 -f factory/worker/Dockerfile --target qa -t ceh-qa:local .`, then `FACTORY_QA_IMAGE=ceh-qa:local pnpm test:live factory/worker/test/qa.live.test.ts --reporter=default --silent=false`. Verify that both scenarios pass on both viewports, although the fixture clears the email field. Record its turns and cost here (about $0.13 last time).
  - Recorded on 21 December 2026: passed on image `784dcdee9cf5`, with both scenarios `pass` on both viewports. 14 turns as reported, an estimated $0.26 on `claude-opus-5-5`, 27 seconds.

## 6. Proof and deploy

- [x] 6.1 The proof run: one session in the image of 5.3 against `test`, by the commands in `design.md`, "Running the proof". The owner has agreed to the use of the QA login for this one session. First check that `https://api.test.vocab.logtion.app/health` still answers with a commit that starts with `9780811`; it may answer 500 once after a pause.
  - Done on 22 December 2026, as expected on every point: `design.md`, "Proof run".
  - The batch is the two scenarios of #53's attempt 11: "Upload on the page shows the same messages" and "Stem differing only in case is not shown". The store folder stays outside the repository, and nothing of it is committed.
  - Verify that the sign-in works. Verify that the stem scenario passes on both viewports, with a note that names the word used. Verify that no check on the upload is `unchecked`: each is `skipped` as `cannot-arrange` with a note of what was tried, or `pass` if the message was seen. Compare the screenshots with the results. Verify that the session deleted its own entries.
  - If a sentence of the prompt did not work, change it, run 3.1's tests, build the image, and ask the owner before running again: that session needs a new yes. So does one after a failed sign-in.
  - Record the results, the turns, the cost and any "filled … again" line in `design.md`, under a new heading "Proof run".
  - If `test` runs another commit, say so here and don't run it. The next `vocab` issue is then the only proof.
- [x] 6.2 Ask the owner to run `AWS_PROFILE=ceh pnpm infra:diff -c budgetEmail=<address>`, then the same with `infra:deploy`, from the commit to be deployed; only the owner has the address. Nothing may run or be paused: `AWS_PROFILE=ceh aws stepfunctions list-executions --region eu-central-1 --state-machine-arn <arn> --status-filter RUNNING` lists both kinds, with the ARN of `factory-work-item` from `aws stepfunctions list-state-machines`. Verify that the diff shows one new image tag in each of the 8 task definitions and nothing else, and after the deploy that every task definition of the stack is on its newest revision with that tag. Record the commit and the time here.
  - Deployed by the owner on 22 December 2026 at 19:52 (+01:00) from `ce43cc6`, together with `add-vocab-translation-model` (`vocab`'s translation model parameters in `target.yaml`). Checked afterwards: the stack is `UPDATE_COMPLETE`, its 8 task definitions were the only resources updated, the newest revision of each has the image tag that a synth of `ce43cc6` gives, and no execution was running or paused.

## Workflow follow-up

- Archive this change after 6.2 (`pnpm exec openspec archive fix-qa-run-gaps --yes`), before `add-test-defect-route` is merged, and update `CLAUDE.md` and the brief to say so.
- Follow the QA run of the next `vocab` issue, and add to the archived `design.md`, "Proof run": its sign-ins, any that failed, any field filled again (the `qa/qa/<task-id>` streams of the worker log group), and the checks that were skipped or stayed `unchecked`.
