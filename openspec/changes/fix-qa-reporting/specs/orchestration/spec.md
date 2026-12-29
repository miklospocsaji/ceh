# Spec Delta

## MODIFIED Requirements

### Requirement: `/status` names the rounds, `test` and the release
`/status` SHALL also reply with:
- the review rounds so far out of their limit, and the acceptance revisions out of 5
- the verdict of the last ended QA run, or that there is no QA report yet, and then the QA fix rounds used out of their limit, never more than the limit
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
- **THEN** the reply names the state `qa`, the last QA verdict `issues`, 1 of 2 QA fix rounds used, that the work item holds `test` with the web URL, and that nothing waits for the owner

#### Scenario: Status names the QA run's progress
- **WHEN** the owner comments `/status` while the third session of a QA run with 66 checks runs, after the first two settled 41
- **THEN** the reply says "41 of 66 checks settled, session 3"

#### Scenario: Status at acceptance
- **WHEN** the owner comments `/status` while the work item awaits acceptance after one acceptance revision
- **THEN** the reply names the state `awaiting-acceptance`, 1 of 5 revisions, the last QA verdict `clean`, the web URL, and that the factory waits for the owner's acceptance

#### Scenario: Status after a first clean QA run
- **WHEN** the owner comments `/status` while the work item awaits acceptance after one QA run, which ended `clean`
- **THEN** the reply says "QA: last verdict `clean`; 0 of 2 QA fix rounds used"

#### Scenario: Status before the first QA report
- **WHEN** the owner comments `/status` before any QA run of the work item has ended
- **THEN** the reply says "QA: no QA report yet; 0 of 2 QA fix rounds used"

#### Scenario: Status after the QA round limit
- **WHEN** the owner comments `/status` on a work item that escalated on its third QA report labelled `bug`
- **THEN** the reply says "QA: last verdict `issues`; 2 of 2 QA fix rounds used"

#### Scenario: Status while releasing
- **WHEN** the owner comments `/status` while the release waits for the archive commit's checks
- **THEN** the reply names the state `releasing`, the step waiting for `check`, and that nothing waits for the owner

### Requirement: Each QA report is posted on the pull request
The report of every QA run that ends with a verdict SHALL be posted once on the pull request, as one comment with a table of the browser scenarios by viewport and their statuses, the scenarios covered by tests, the skipped and the open checks, the findings with their severity, each session's turns and estimated cost, and the screenshots of the settled checks that were not skipped as images. Findings and notes SHALL be fenced as untrusted data, and notes cut to fit GitHub's size limit.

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

#### Scenario: Skipped check shows no screenshot
- **WHEN** a QA run ends with one scenario skipped as `not-observable` on both viewports with four screenshots each, and one that passes with a screenshot
- **THEN** the pull request's QA comment has one image, that of the pass, and still gives the skipped scenario's reason in the table and its notes

### Requirement: Screenshots are published only from the QA evidence prefix
The worker SHALL publish only the screenshots that the settled checks of an ended QA run name, leaving out skipped checks, as PNG files under the artifact bucket's QA evidence prefix, at a path holding at least 128 random bits. A CloudFront distribution SHALL serve that prefix and nothing else of the bucket, and the bucket SHALL keep blocking public access.

#### Scenario: Distribution serves only QA evidence
- **WHEN** the factory stack is synthesised
- **THEN** the distribution's origin is the artifact bucket through origin access control, it can read only objects under the QA evidence prefix, and the bucket blocks all public access

#### Scenario: Only the report's screenshots are published
- **WHEN** the QA task uploaded four PNG files and the accepted report names three of them
- **THEN** exactly those three are copied under the QA evidence prefix, at a path not derived from the change id, the issue or the commit

#### Scenario: Screenshots of every session are published
- **WHEN** a QA run ends after two sessions whose settled checks name two screenshots each, one of them with the same file name in both sessions
- **THEN** four images are published, and each is shown with the check it belongs to

#### Scenario: Screenshots of a skipped check are not published
- **WHEN** a QA run ends with a settled skip that names two screenshots, and a pass that names one of the same two and one of its own
- **THEN** exactly the two that the pass names are published, and the QA comment shows them with the pass only
