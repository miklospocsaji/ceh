# Spec Delta

## ADDED Requirements

### Requirement: The factory chooses what QA checks
When a QA run starts, the worker SHALL choose its browser scenarios from the tests at the reviewed head: a scenario that a test under the target's browser test paths names, or that no test names. A test names a scenario by its exact title, also when the source escapes it. Every other scenario SHALL count as covered by tests and SHALL NOT be given to the QA explorer. A QA run's checks are its browser scenarios, each on every viewport of the target.

#### Scenario: Scenario with a browser test is checked in the browser
- **WHEN** a QA run starts for a change whose scenario "Opening propulsion shows six sentences" is named by a test under `app/web/test/` and by one under `app/api/test/`
- **THEN** that scenario is one of the run's browser scenarios

#### Scenario: Scenario with only API tests is covered by tests
- **WHEN** a QA run starts for a change whose scenario "A to Z order" is named only by a test under `app/api/test/`
- **THEN** no session of the run is given that scenario, and the run records it as covered by tests

#### Scenario: Scenario no test names is checked in the browser
- **WHEN** a QA run starts for a change with a scenario that no test names
- **THEN** that scenario is one of the run's browser scenarios

#### Scenario: Test names match exact titles
- **WHEN** a web test names "Word's lookups are listed", written with an escaped apostrophe, and only an API test names "Word's lookups"
- **THEN** "Word's lookups are listed" is a browser scenario, and "Word's lookups" is covered by tests

### Requirement: A change without browser scenarios needs no QA session
When a QA run has no browser scenario, no sign-in, browser or QA explorer session SHALL start. The run SHALL be clean, the work item SHALL await acceptance, and the QA report and the acceptance comment SHALL say that QA had nothing to check in a browser.

#### Scenario: API-only change goes to acceptance without a session
- **WHEN** a change whose 12 scenarios all have API tests only is deployed to `test`
- **THEN** no sign-in and no model session runs, the work item is `awaiting-acceptance`, and the acceptance comment says that QA had nothing to check in a browser and that 12 scenarios are covered by tests

### Requirement: QA runs in batches
Each QA session SHALL be given one batch of the run's checks: at most 10 scenarios, with the scenarios of one requirement in one batch unless it has more than 10. Every batch SHALL have had a session that did not fail before a check left open by one is given again. The checks still open SHALL then be given in new batches, each scenario only on the viewports where it is open.

#### Scenario: Large change is split into batches
- **WHEN** a QA run starts with 33 browser scenarios from requirements of 6, 8, 7, 4 and 8 scenarios
- **THEN** the run has 4 batches of at most 10 scenarios, and the scenarios of each requirement are in one batch

#### Scenario: Small change takes one session
- **WHEN** a QA run has 6 browser scenarios and its first session settles every check
- **THEN** the run ends after that one session

#### Scenario: Open check waits for the other batches
- **WHEN** the first session of a run with 3 batches leaves one scenario unchecked on `mobile`
- **THEN** the second and third sessions are given the other 2 batches, and the fourth is given that scenario on `mobile` only

### Requirement: A QA run keeps what its sessions settled
The worker SHALL merge each session's results into its QA run. A settled check SHALL NOT be given to a later session of the run, except that a `fail` reported on a check that had passed SHALL replace the pass. What a run settled SHALL count for its deployed commit only: a QA run after another deploy SHALL start with every check open.

#### Scenario: Settled checks are not checked again
- **WHEN** a session passes 18 of its 20 checks and leaves 2 open
- **THEN** no later session of the run is given any of those 18, and the run's report shows them as passed

#### Scenario: New deploy checks everything again
- **WHEN** a QA fix round's new head is deployed to `test`
- **THEN** the QA run that follows gives every browser scenario of the change on every viewport, also those that passed before

#### Scenario: Later failure replaces a pass
- **WHEN** one session passes a scenario on `desktop` and a later session of the run reports it `fail` on `desktop`
- **THEN** the run counts that check as failed

### Requirement: A skipped check is tried twice
A check that a session skips SHALL stay open the first time, and the session that is given it again SHALL get the note. When a second session skips it too, it SHALL be settled as not checked in a browser, with its reason and note. A skip as `other-viewport` SHALL be settled at once when the scenario was checked on the other viewport in the same run.

#### Scenario: First skip is tried again
- **WHEN** a session skips "API refusal of the table shows its message" as `cannot-arrange`
- **THEN** the check stays open, and the session that is given it next also gets the reason and the note

#### Scenario: Second skip is accepted and named
- **WHEN** a second session skips that check as `cannot-arrange` too, and every other check of the run passed
- **THEN** the run is clean, and the QA report and the acceptance comment name the scenario, its viewport and the reason

### Requirement: A QA run ends when its checks are settled
A QA run SHALL go on while a check is open and a limit allows another session. A failed check SHALL NOT end it, so that one fix round gets everything QA found. A session that reports all its checks `blocked` SHALL end the run at once. Only an ended run SHALL be posted, classified or sent to acceptance.

#### Scenario: Failure waits for the other batches
- **WHEN** the first session of a run with 3 batches reports one check `fail`
- **THEN** the other 2 batches run before the classifier does, and one fix round gets the failures of all three

#### Scenario: Fully blocked session ends the run
- **WHEN** the second session of a run with 4 batches reports every one of its checks `blocked`
- **THEN** no further session starts, and the classifier runs on the report

### Requirement: The worker derives the QA verdict
The worker SHALL derive the verdict of an ended QA run from its checks and findings. It SHALL be `issues` when a check is `fail` or `blocked`, or a finding is a `blocker` or `major`, also when checks are still open. It SHALL be `clean` when every check is settled and none of that holds. A run with neither SHALL NOT go to acceptance.

#### Scenario: Run with every check settled is clean
- **WHEN** every check of a run is settled, none is `fail` or `blocked`, and its one finding is `minor`
- **THEN** the verdict is `clean`

#### Scenario: Major finding makes the run an issue
- **WHEN** every check of a run passed and one session reported a `major` finding
- **THEN** the verdict is `issues`, and the classifier runs on the report

#### Scenario: Failure counts when a limit ends the run
- **WHEN** a run with one failed check reaches its session limit with 3 checks open
- **THEN** the verdict is `issues`, the classifier runs, and the QA report names the 3 open checks

### Requirement: QA sessions are limited per run
A QA run SHALL have at most as many sessions as it had batches at its start, plus 4. Failed sign-ins SHALL count toward no limit of sessions. When the limit, or a third failed session in a row, ends a run that has no failed check and no `blocker` or `major` finding, the work item SHALL escalate and free `test`. The comment SHALL name every check still open, with its last note.

#### Scenario: Session limit escalates with the open checks
- **WHEN** a run that started with 4 batches has had 8 sessions, 64 of its 66 checks are settled and none failed
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the comment names the 2 open checks by scenario and viewport, each with its last note

#### Scenario: Progress resets the failures in a row
- **WHEN** 2 sessions in a row fail, the next settles a check, and the one after that fails
- **THEN** the work item does not escalate, and another session starts

### Requirement: QA reports of an older format are ignored
A stored QA report or QA input that does not have the current format SHALL be ignored by everything that reads QA runs, and SHALL NOT fail a `/resume`, a QA run, `/status` or an acceptance comment.

#### Scenario: Work item with old QA reports is resumed
- **WHEN** a work item that escalated in `qa`, whose QA attempts hold reports and inputs of the older format, is resumed and deployed to `test`
- **THEN** it goes through Review and the `test` deploy, and a new QA run starts with every check open and the next free attempt number

### Requirement: QA reports are judged check by check
The worker SHALL judge a session's report check by check. A result SHALL settle its check unless it is `unchecked`, a skip that does not count yet, or a `pass` with no note or with a named screenshot that was not uploaded or is not a PNG image. A check the report leaves out, or names twice, SHALL stay open. Only a report that cannot be read, or that names a scenario the session was not given, SHALL be refused as a whole: a failed attempt with the reason `invalid-result`.

#### Scenario: Check left out of a report stays open
- **WHEN** a session given 10 scenarios reports all of them on `desktop` and none on `mobile`
- **THEN** its results on `desktop` count, and the 10 checks on `mobile` stay open

#### Scenario: Pass with a screenshot that is not an image stays open
- **WHEN** a QA report passes two scenarios, and the screenshot it names for one of them is not a PNG image
- **THEN** that one's check stays open with a note that names the screenshot, the other counts, and the file is never published

#### Scenario: Pass without a note stays open
- **WHEN** a QA report marks a scenario `pass` on `desktop` with an empty note
- **THEN** that check stays open, and the rest of the report counts

#### Scenario: Unchecked scenario stays open
- **WHEN** a QA report marks "Same file again adds nothing" `unchecked` on `mobile` and passes its other checks
- **THEN** that check stays open, the others are settled, and no acceptance is asked

#### Scenario: Report on an unknown scenario is refused whole
- **WHEN** a QA report holds a result for a scenario title the session was not given
- **THEN** the QA attempt fails with `invalid-result`, none of its results count, and the next session's evidence names that title

### Requirement: A failed QA session is tried again with evidence
A QA session that fails, including one whose task left no output after the state machine's crash retries, and one that settles no open check and reports no `blocker` or `major` finding, SHALL be a failed attempt. Its batch SHALL be given again with its evidence. After a stop on the turn cap or the budget, the batch SHALL first be split in two. The third failed attempt in a row SHALL end the QA run, and a session in the wrong auth mode SHALL escalate at once.

#### Scenario: Third failed QA session in a row escalates
- **WHEN** three QA attempts in a row of one QA run end with an unreadable report, and the run has no failed check
- **THEN** the work item is `escalated` with `stopped_in` `qa`, `test` is free, and the escalation comment names the last failure and the open checks

#### Scenario: Session that settles nothing is a failed attempt
- **WHEN** a QA session's report marks every one of its checks `unchecked`
- **THEN** the QA attempt is recorded as failed, and the next session is given the same batch with that evidence

#### Scenario: QA stopped on its turn cap splits its batch
- **WHEN** the QA explorer stops on its turn cap in a batch of 10 scenarios
- **THEN** the QA attempt fails with `max-turns`, the work item does not escalate, and the next two sessions are given 5 of those scenarios each

#### Scenario: Third turn cap in a row names the limit
- **WHEN** the QA explorer stops on its turn cap in three sessions in a row, and the run has no failed check
- **THEN** the work item escalates, and the comment names the role `qa-explorer`, the limit `maxTurns`, its value and `factory/roles/qa-explorer.yaml`

## MODIFIED Requirements

### Requirement: QA runs after a good deploy
Once the smoke check of a test deploy passes, the work item SHALL become `qa` and keep `test`, and a QA run SHALL start on the deployed commit in a QA task. The QA run SHALL get the issue, `proposal.md`, the delta specs and the browser scenarios at the reviewed head, the target's web URL, its allowed origins and its viewports. It SHALL get no diff and no code.

#### Scenario: Deployed change goes to QA
- **WHEN** the smoke check of issue #40's deploy passes
- **THEN** the work item is `qa` and holds `test`, a QA task starts for the deployed commit, and its input holds the change's browser scenarios and the web URL and no diff

### Requirement: QA issues are classified once per report
On an ended QA run with the verdict `issues`, the failure classifier SHALL run once, with the failed and blocked scenarios and the findings of all its sessions as untrusted data, and SHALL return one label for the run's report. `flaky` SHALL count as `infra`, and a classifier attempt that fails SHALL count as `bug`.

#### Scenario: QA report is classified with one label
- **WHEN** the classifier runs on the report of a QA run in which two sessions failed one scenario each
- **THEN** one classifier attempt is recorded in state `qa`, its input holds both scenarios, and one QA attempt of the run carries the one label and its evidence

### Requirement: Each QA report is posted on the pull request
The report of every QA run that ends with a verdict SHALL be posted once on the pull request, as one comment with a table of the browser scenarios by viewport and their statuses, the scenarios covered by tests, the skipped and the open checks, the findings with their severity, each session's turns and estimated cost, and the screenshots as images. Findings and notes SHALL be fenced as untrusted data, and notes cut to fit GitHub's size limit.

#### Scenario: QA report is posted on the pull request
- **WHEN** QA reports two scenarios that pass on both viewports and one that fails on `mobile`, with three screenshots
- **THEN** the pull request has one comment with a row per scenario, a column per viewport, the failed cell marked as failed, the findings, and three images

#### Scenario: Repeated QA check posts the report once
- **WHEN** the worker task that records a QA report runs twice for the same report
- **THEN** the pull request has one comment for that report

#### Scenario: Run of several sessions is posted once
- **WHEN** a QA run with 33 browser scenarios and 26 covered by tests ends clean after 5 sessions
- **THEN** the pull request has one QA comment for the run, with 33 rows in its table, the number 26 for the scenarios covered by tests, and the turns and estimated cost of each of the 5 sessions

#### Scenario: Long QA report fits one comment
- **WHEN** a QA run's notes alone are longer than GitHub allows for a comment
- **THEN** the comment is posted, with its table and findings whole and its notes cut, and says that they were cut

### Requirement: Screenshots are published only from the QA evidence prefix
The worker SHALL publish only the screenshots that the settled checks of an ended QA run name, as PNG files under the artifact bucket's QA evidence prefix, at a path holding at least 128 random bits. A CloudFront distribution SHALL serve that prefix and nothing else of the bucket, and the bucket SHALL keep blocking public access.

#### Scenario: Distribution serves only QA evidence
- **WHEN** the factory stack is synthesised
- **THEN** the distribution's origin is the artifact bucket through origin access control, it can read only objects under the QA evidence prefix, and the bucket blocks all public access

#### Scenario: Only the report's screenshots are published
- **WHEN** the QA task uploaded four PNG files and the accepted report names three of them
- **THEN** exactly those three are copied under the QA evidence prefix, at a path not derived from the change id, the issue or the commit

#### Scenario: Screenshots of every session are published
- **WHEN** a QA run ends after two sessions whose settled checks name two screenshots each, one of them with the same file name in both sessions
- **THEN** four images are published, and each is shown with the check it belongs to

### Requirement: QA runs are recorded
Each QA session SHALL be recorded as an attempt in state `qa`, role `qa-explorer`, with its messages, tokens and estimated cost, and its files in the artifact store. The result of an attempt that succeeded SHALL be its QA run's report so far. The execution's history SHALL hold no report, finding or screenshot.

#### Scenario: QA attempt is recorded with its cost
- **WHEN** a QA attempt ends with a clean report
- **THEN** the ledger has one `qa-explorer` attempt in state `qa` with the report as its result and the session's tokens and estimated cost, and the execution's history holds only the issue number, the change id, exit codes and task tokens

#### Scenario: Result holds the earlier sessions' checks
- **WHEN** the second session of a QA run succeeds after the first passed 18 checks
- **THEN** the second attempt's result holds those 18 passes beside its own

### Requirement: A skip must agree with the other viewport
A check SHALL NOT be settled as skipped, however often it is skipped, while the same scenario is `pass` or `fail` on another viewport in the QA run, unless the skip's reason is `other-viewport`. The session that is given it again SHALL be told that the scenario was checked on the other viewport.

#### Scenario: Scenario checked on one viewport only is refused
- **WHEN** a QA report passes "Nothing new is reported" on `desktop` and skips it on `mobile` with the reason `not-observable`
- **THEN** the check on `mobile` stays open, and the session that is given it next is told that it was checked on `desktop`

#### Scenario: Phone-only scenario is skipped on desktop
- **WHEN** a QA report passes "Upload control fits a phone" on `mobile` and skips it on `desktop` with the reason `other-viewport`
- **THEN** both checks are settled

### Requirement: The acceptance comment says what to try and how to answer
The acceptance comment SHALL hold:
- the web URL and the deployed commit
- the review rounds and the last review's verdict
- the QA rounds, the last QA verdict and a link to the QA report
- how many browser scenarios QA checked on at least one viewport, and how many are covered by tests
- each browser scenario QA could not check, with the reason, and whether a test names it
- the cost so far, with the auth mode
- how to answer: `/approve`, `/revise`, `/question`, or closing the pull request

#### Scenario: Repeated acceptance comment is posted once
- **WHEN** the worker task that opens the acceptance runs twice for the same approval
- **THEN** the issue and the pull request each have one acceptance comment for it

#### Scenario: Acceptance comment says how to answer
- **WHEN** a work item of `vocab` comes to await acceptance
- **THEN** its acceptance comment says "Try it on https://test.vocab.logtion.app. Reply `/approve` to release it, `/revise` with what to change, `/question` to ask about it, or close the pull request to reject it."

#### Scenario: Acceptance comment says what QA covered
- **WHEN** the clean QA run of a change with 59 scenarios has 33 browser scenarios, passed 32 of them on at least one viewport, and settled "Lookup without a sentence says so" by a second skip as `missing-file` on both
- **THEN** the acceptance comment says that QA checked 32 of 33 browser scenarios and that 26 more are covered by tests, and names "Lookup without a sentence says so" as not checked because a file is missing

### Requirement: `/status` names the rounds, `test` and the release
`/status` SHALL also reply with:
- the review rounds and the QA rounds so far, each out of its limit, and the acceptance revisions out of 5
- the verdict of the last ended QA run, if there is one
- while the work item is `qa`, how many of the QA run's checks are settled and the number of its session
- whether the work item holds `test`, with the web URL, or waits for it, with the issue that holds it
- once released, the production web URL and commit

#### Scenario: Status during review
- **WHEN** the owner comments `/status` while the second review of a work item runs, after one fix round
- **THEN** the reply names the state `reviewing`, 1 of 2 review rounds, and that nothing waits for the owner

#### Scenario: Status while waiting for test
- **WHEN** the owner comments `/status` on issue #41 while it waits for `test`, which #40 holds
- **THEN** the reply names the state `awaiting-test` and that #40 holds `test`

#### Scenario: Status while holding test
- **WHEN** the owner comments `/status` on an issue whose work item is `pr-open` and holds `test`
- **THEN** the reply names the state `pr-open`, that the work item holds `test`, the web URL, and how `test` is freed

#### Scenario: Status during QA
- **WHEN** the owner comments `/status` while the second QA run of a work item runs, after one QA fix round
- **THEN** the reply names the state `qa`, 1 of 2 QA rounds, the last QA verdict `issues`, that the work item holds `test` with the web URL, and that nothing waits for the owner

#### Scenario: Status names the QA run's progress
- **WHEN** the owner comments `/status` while the third session of a QA run with 66 checks runs, after the first two settled 41
- **THEN** the reply says "41 of 66 checks settled, session 3"

#### Scenario: Status at acceptance
- **WHEN** the owner comments `/status` while the work item awaits acceptance after one acceptance revision
- **THEN** the reply names the state `awaiting-acceptance`, 1 of 5 revisions, the last QA verdict `clean`, the web URL, and that the factory waits for the owner's acceptance

#### Scenario: Status while releasing
- **WHEN** the owner comments `/status` while the release waits for the archive commit's checks
- **THEN** the reply names the state `releasing`, the step waiting for `check`, and that nothing waits for the owner

## REMOVED Requirements

### Requirement: An incomplete QA report does not count
**Reason**: A refused report threw away its passes, and each retry started from nothing. Reports are now judged check by check, and an `unchecked` scenario stays open in its QA run.
**Migration**: None for stored data. "QA reports are judged check by check" keeps an `unchecked` check from counting, and "The worker derives the QA verdict" keeps an incomplete run from acceptance.

### Requirement: QA reports are checked before they count
**Reason**: One wrong entry refused the whole report. A report is now judged check by check, and its verdict is the worker's.
**Migration**: None. "QA reports are judged check by check" replaces it: a missing viewport or a screenshot that is not an image leaves only its own check open.

### Requirement: QA attempts are retried with evidence
**Reason**: A retry ran the whole plan again, and a stop on the turn cap escalated at once. A session now covers one batch, and a stop on a limit splits it.
**Migration**: None. "A failed QA session is tried again with evidence" and "QA sessions are limited per run" replace it.
