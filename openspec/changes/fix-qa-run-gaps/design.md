# Design

## Context

See `proposal.md` for the motivation, the evidence and where the code is. A *check* is one scenario on one viewport. What shapes the approach:

- **The sign-in is a walk over declared steps.** `signIn` in `factory/worker/src/qa.ts` calls a `SignInBrowser`; the real one, `PlaywrightSignIn` in `qa-browser.ts`, names elements by role or label only. A step that throws ends the sign-in, and the outcome's detail names that step and the first line of the error. The password is redacted from it as a whole value, so a part of the password would not be.
- **The run's record is `progress.sessions`,** one entry per QA attempt with its failure or `null`. It is in the worker's input, so a count in a row can be read from it with no new field. `planQa` starts every QA run with an empty list.
- **A crashed QA task is not a session that ran.** CheckQA records a missing or unreadable `outcome.json` as `no-outcome`. The task may have died before, during or after its sign-in. The proposal did not tell this case apart (decision 5).
- **The prompt is in two parts:** `qa-explorer.md` for what always holds, and `renderQaPrompt` for the session. A QA file's `about` line is already in the second, outside the fences.
- **Checked while writing this, on 21 December 2026:** `kindle.db` has 28 words that differ from their stem only in case. Amid, Grace and Triage are among them, are also in the two older files, and have a lookup in each. No file has "Rocky".

## Goals / Non-Goals

**Goals:**
- A field the page cleared costs a second, not a QA attempt.
- Bad luck with the sign-in does not stop a run whose login works. A broken login still stops it at the second try.
- Every check a session has really tried can settle.

**Non-Goals:** those in the proposal's "Out of scope". Also no change to the target's schema, to `advance`'s other rules, or to what `skipped` and `unchecked` mean.

## Decisions

1. **Fields are read back just before a click, all of them, exactly.** `SignInBrowser` gets `value(element)`, which is Playwright's `inputValue`. `signIn` keeps a list of the fields filled since the last click, each with its element, its value and its step number. A field filled twice is on it once, with the later value. Before a `click` step:
   1. Read every field on the list. If all hold their values, click.
   2. Otherwise fill the ones that do not, wait 500 ms, and read **every** field again, since a refill can make the page clear another.
   3. After the third refill, a field that still does not hold its value fails the sign-in.

   The first reading needs no wait: in the usual case the sign-in is as fast as today.
   - *Rejected:* checking right after each `fill`. Attempt 9's page cleared the email later, probably while the password was being typed.
   - *Rejected:* waiting for the page to be idle before typing. Playwright advises against it for tests, and it proves nothing about the field.
   - *Rejected:* a `verify` step in `target.yaml`. Every target needs the check, so none should have to ask for it.

2. **A click empties the list.** After it the page may be another one, where the field is gone or a field with the same label means something else. The proposal said "on that page", but the sign-in cannot tell a new page from a changed one, and a click is where the difference matters.
   - A target that clicks between two fields of one form, such as on a cookie banner, has the first field checked before that click only. `vocab`'s steps have no such click.
   - Fields filled before a `wait` stay on the list. Fields after which no click comes are not read: nothing submits them.
   - A field that is gone when it is read, since the page moved on by itself, fails the sign-in after the step's 30-second timeout. The message names the field.
   - *Rejected:* keeping the list and skipping fields that are gone. A field that is slow to appear would be skipped too.

3. **"Holds" means equal.** A page that trims, lowercases or formats what is typed never holds the value, so its sign-in fails, always and at the same field. That is found when a target is set up, and the message tells the two cases apart: the field "was empty" or "held something else". The remedy is to store the login in the form the page keeps.
   - *Rejected:* accepting any non-empty value. It would submit half an email address and then fail 30 seconds later at the wait, naming the wrong step.
   - Password fields are read like others: `inputValue` returns the real value, which is compared in memory only.

4. **What was read is never written down.** The new messages are built from the field's description, the step number, the count and one of the two phrases. They hold no value, no part of one, and no length.
   - The outcome reads: `the sign-in failed at step 4 (click the button "Sign in"): the field labelled "Email address", filled in step 2, was empty after it was filled 3 more times.` With several bad fields it names each.
   - Each refill writes one line to the task's log: `factory-qa: the sign-in filled the field labelled "Email address" again (1 of 3): it was empty`. Without it nobody could tell a sign-in that was saved from one that needed no help, and the cause stays a guess.
   - The screenshot of a failed sign-in is as today: a password field shows dots, the email address may be visible, and the picture is kept in the store and never published.
   - The wait of 500 ms is a dependency of `runQa` (`sleep` in `QaDeps`, with a default), so unit tests do not wait.

5. **Failed sign-ins are counted in a row; only a sign-in known to have worked starts the count again.** A new function beside `failedInARow` in `qa-progress.ts`, `failedSignInsInARow`, counts the `login-failed` entries after the last entry that is neither `login-failed` nor `no-outcome`. `ending` compares it with `MAX_QA_LOGINS`, which stays 2.

   | The entry between two failed sign-ins | The second one |
   | --- | --- |
   | a session that succeeded | is tried again |
   | a session that failed: turn cap, budget, `error`, no or a bad result, `no-progress` | is tried again: the task writes these only after its sign-in |
   | `no-outcome` | escalates: nothing shows that the login works |
   | none | escalates, as today |

   - A batch given again, whole or in halves, is a new attempt like any other and does not touch the count.
   - A new QA run starts with an empty list, so after a deploy, a fix round or a `/resume` the count is 0.
   - *Rejected:* letting `no-outcome` start the count again, as the proposal's words would allow. A login that is broken in a way that also kills the task would then get more tries than one that fails cleanly.
   - *Rejected:* a higher limit per run, such as 4. It would sign in 4 times with a broken login, which Cognito may answer by locking the user out for a while.

6. **It terminates.** Every entry but `login-failed` counts toward the session limit L (the batches at the start plus 4). Between two of them there is at most one failed sign-in, or the run escalates. So a run has at most 2L attempts: 16 for a change like #53, against the 9 or so of today. The extra ones cost a task of about a minute and a half each, and no model.

7. **The comment names the count in a row.** `escalateRun` says "failed 2 times in a row" from `failedSignInsInARow`. Its other use of the number, the sessions of the `session-limit` comment, needs the total and keeps it. ", so no QA session ran" stays for a run with nothing but failed sign-ins.

8. **The prompt names the state it cannot see, and what to call it.** Under "How to work": a browser tool returns only once the page has settled, so a state that lasts only until the server answers, such as a loading message, may be gone before it can be seen. Under "Statuses", at `cannot-arrange`: such a state, tried and not seen, belongs here, with a note of what was done and what was seen instead; it is never `unchecked`, which stays for what the session did not get to. The rest of the THEN is still checked, and a wrong rest is a `fail`.
   - No new skip reason. The report's schema, the comment and the settling rules stay as they are.
   - The second session still tries it, since a skip needs two. That costs about $0.50, as attempt 12 did.
   - *Rejected:* a note on the scenario from the worker, such as "may be too brief". The worker cannot tell from the text.

9. **A word a WHEN names is an example, with limits.** If the explorer's data has the word, it uses it. If not, it uses another that brings about the same situation, compares the THEN with that one, and names it in the note, so that the owner can judge the choice. Three things are not examples: a file, which stays `missing-file`; a limit or size; and a date or time. There the value makes the situation.

10. **One line of text on `kindle.db`, no data structure.** The `about` line gets: "28 of its words differ from their stem only in case, such as Amid (stem amid), Grace (grace) and Triage (triage)". The three named are in all three Kindle copies, so the line misleads nobody who uploads an older file. It has no full stop at its end, since `renderQaPrompt` adds one before the fixture. A test reads the file and compares, so the line cannot drift from it.
    - *Rejected:* a field of its own in `target.yaml`. One line is enough for one file.
    - *Rejected:* adding "Rocky" to a file. `kindle.db` is a copy of `vocab`'s fixture, and the next scenario will name another word.

11. **`maxTurns` goes from 100 to 150.** The owner confirmed it on 21 December 2026. Attempt 10 used 99 model responses on 8 scenarios, and a batch may have 10. The $5.00 budget bounds a session either way.
    - The spec scenario "QA prompt names the turn cap" held the number 100. This change takes it out, since limits live only in the role's YAML.
    - `factory/roles/test/config.test.ts` also pins 100, against the spec "Role limits are set only in the role's YAML". Task 4.1 makes it read the YAML.
    - *Rejected:* smaller batches. The other three large batches took 38 to 55 responses, and every large run would pay for another session and sign-in.
    - *Rejected:* staying at 100. It is safe but wasteful: a stop on the cap splits the batch and loses the session's work.

12. **The fixture's sign-in page clears the email on the first input in the password field.** The proposal's "shortly after it loads" depends on timing: too early and nothing is lost, too late and the click has gone. This way the docker test fails every time without the fix, and shows the same picture as attempt 9: password there, email empty. The page always does it, once per load, so the live test covers it too. It is a model of the fault, not proof of its cause on Cognito.

**ADRs.** No new one. Decisions 1 to 6, 8, 9 and 11 amend ADR 0019, whose line "is retried once, and escalates" is also corrected. ADR 0014 stays as it is: the login steps and the QA files keep their format.

## Risks / Trade-offs

- **The page clears the field after the reading and before the click lands.** Playwright waits for the button to be ready, so the gap is not zero. It cannot be closed without running a script on the sign-in page. → The sign-in fails as today, and the next attempt tries again. A run now stops only when that happens twice in a row.
- **The field holds its value but the page's own state does not,** as when a framework takes over a field that was filled before it started. → Not what attempt 9 showed, where the field was empty. It would fail at the wait, with every field shown filled in the screenshot. The next step then is to retry the sign-in in the same task.
- **The cause on Cognito is still inferred.** → The log line shows how often the fix was needed. No such line in many runs and still failed sign-ins would mean another cause.
- **A brief state seen on one viewport but not on the other cannot settle.** After a check on one viewport, only `other-viewport` settles a skip on the other, so the run would end at its session limit. → In #53 neither viewport ever showed it. The rule guards against skipping too easily, and stays.
- **The explorer may use the new sentences to skip more, or to swap a word that mattered.** → A skip needs two sessions and a note, the note names the word used, and the report and the acceptance comment name every skip.
- **More sign-ins per run on a login that works now and then.** → Bounded by decision 6, and the report's session table lists each failed one.

## Documents to change

- **ADR 0019:** the status line, a new amendment, and the consequence "is retried once, and escalates".
- **`CLAUDE.md`:** M4.5 has four changes, with this one third; "The second failed sign-in of a run escalates" becomes two in a row; what the sign-in log line means.
- **`docs/m4-review-preview-qa-release.md`:** section 5 (the sign-in, CheckQA's limits) and section 12 (M4.5's list).
- **`docs/brief.md`:** section 7 (its first paragraph, and M4.5's heading, count and list) and section 8 (the last items on M4.5).
- **The turn cap,** with task 4.1: the M4 document's section 5 and the brief's section 4. ADR 0019's amendment names it too.

## Migration Plan

1. Build it, then prove it in the local QA image against `test` (task 6.1), before anything is deployed. `test` still runs #53's commit `9780811`, whose two scenarios are the ones that went wrong.
2. The owner deploys, with nothing running or paused. The diff should show new images only. The formats of the QA input, outcome and report do not change, and neither do the state machine, the task definitions, IAM, secrets, the ledger and `vocab`.
3. Archive. `add-test-defect-route` waits for this change, so the archive does not wait for the next `vocab` issue. That issue's QA run is the proof in the cloud, and its figures are added here when it has run.
4. Rollback: deploy the previous commit. A run in progress can be read by both versions; the old one would only count its failed sign-ins as before.

## Running the proof (task 6.1)

Everything below runs from the repository's root, but for the `jq` lines. If your shell does not keep variables between calls, set `STORE` again to the path the first step prints. The store folder is outside the repository: its screenshots show the owner's email address.

**1. The store.** It holds one QA attempt's input: the two scenarios, planned from the delta specs of `vocab`'s change at `9780811`. That commit is the head of `vocab`'s `test` branch. `VOCAB` is any clone of `vocab` that has it (`git fetch origin test`). The script changes to `factory/worker`, where `@ceh/*` resolves; it was run on 21 December 2026 and printed both scenarios on `desktop` and `mobile`. The issue's text is a stand-in, since it is background only.

```bash
export VOCAB=<a clone of vocab> STORE=$(mktemp -d)
(cd factory/worker && node --input-type=module - <<'EOF'
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { QaInput } from "@ceh/factory-artifacts";
import { parseScenarios, planQa } from "@ceh/factory-orchestrator";
const change = "add-browse-a-trajectory-s-words";
const git = (...args) => execFileSync("git", ["-C", process.env.VOCAB, ...args], { encoding: "utf8" });
const commit = git("rev-parse", "9780811^{commit}").trim();
const show = (path) => git("show", `${commit}:openspec/changes/${change}/${path}`);
const specs = ["trajectories", "vocab-import"].map((capability) => ({ capability, content: show(`specs/${capability}/spec.md`) }));
const wanted = ["Upload on the page shows the same messages", "Stem differing only in case is not shown"];
// Every other scenario counts as covered by a test, so the batch holds only these two.
const tests = new Map(parseScenarios(specs).filter((s) => !wanted.includes(s.scenario)).map((s) => [s.scenario, ["other.test.ts"]]));
const plan = planQa({ specs, tests, isBrowserTest: () => false, viewports: ["desktop", "mobile"], batchSize: 10 });
const input = QaInput.parse({
  target: "vocab", changeId: change, attempt: 1, commit, web: "https://test.vocab.logtion.app",
  issue: { number: 53, title: "Browse a trajectory's words", body: "See proposal.md." },
  proposal: show("proposal.md"), specs, ...plan,
});
const dir = `${process.env.STORE}/qa/${change}`;
mkdirSync(`${dir}/1`, { recursive: true });
writeFileSync(`${dir}/next.json`, JSON.stringify({ attempt: 1 }));
writeFileSync(`${dir}/1/input.json`, JSON.stringify(input));
console.log(input.batch.map((s) => `${s.scenario}: ${s.viewports.join(", ")}`).join("\n"));
EOF
)
chmod -R a+rwX "$STORE"   # the container's user is not yours
echo "$STORE"
```

**2. The session,** in one shell call, so that the credentials live only in it. Neither is printed or on a command line: the model token comes from `.env.local`, the QA login from SSM, and Docker gets both by name. It takes a few minutes, so give the call a long timeout.

```bash
( set -a; . ./.env.local; set +a
  export FACTORY_QA_LOGIN="$(AWS_PROFILE=ceh aws ssm get-parameter --region eu-central-1 \
    --name /ceh/targets/vocab/qa-login --with-decryption --query Parameter.Value --output text)"
  docker run --rm --cap-drop ALL --volume "$STORE:/store" \
    --env FACTORY_STORE_DIR=/store --env FACTORY_AUTH_MODE=subscription \
    --env FACTORY_QA_LOGIN --env CLAUDE_CODE_OAUTH_TOKEN \
    ceh-qa:local --change add-browse-a-trajectory-s-words )
```

It prints one line per field filled again, and last the attempt's result. Exit 0 means that an outcome was written, passed or failed.

**3. Reading it.** Under `$STORE/qa/add-browse-a-trajectory-s-words/1/output/`: `outcome.json`, `report.json`, `messages.jsonl` and `screenshots/<viewport>/`; after a failed sign-in, `login/failed.png`. These give the reported turns, the cost and the model responses:

```bash
cd "$STORE/qa/add-browse-a-trajectory-s-words/1/output"
jq -c 'select(.type == "result") | [.num_turns, .total_cost_usd]' messages.jsonl
jq -r 'select(.type == "assistant") | .message.id' messages.jsonl | sort -u | wc -l
```

**4. Removing it,** once the results are noted. The container's user owns its files: `docker run --rm --network none --user 0 --volume "$STORE:/s" --entrypoint sh ceh-qa:local -c 'rm -rf /s/qa'`, then `rmdir "$STORE"`.

## Proof run

Task 6.1, on 22 December 2026: one session in the local QA image `784dcdee9cf5` (built from the code of commit `37753cb`), against `test` at `9780811`, by the commands above. It passed, in 1 minute 55 seconds.

| Scenario | Desktop | Mobile |
| --- | --- | --- |
| Stem differing only in case is not shown | `pass`, on "Amid" (stem "amid") in place of "Rocky" | the same |
| Upload on the page shows the same messages | `skipped`, `cannot-arrange` | the same |

- **The sign-in** worked at the first try, with no "filled … again" line. So this run shows that the read-back does no harm on Cognito's page, not that it mends the lost email address: only the fixture shows that.
- **The stem:** both notes name the word used, and both screenshots show its row with "Amid" and no stem. In #53 this check was skipped twice.
- **The upload:** neither check is `unchecked`. The notes say that "Uploading…" was never seen, since each upload had finished before the tool returned, and that the rest was checked: the error on an invalid file and "Nothing new in this file." were the same on the page and in the list. In a real run a second session's skip would settle them.
- **Cleaning up:** the session deleted both trajectories it had created. The last snapshot of the list shows only the one that was there before.
- **Size:** 96 turns as reported, 36 model responses, an estimated $1.05. #53's attempt 11, on the same two scenarios, took 81 turns, 36 responses and $0.88.
