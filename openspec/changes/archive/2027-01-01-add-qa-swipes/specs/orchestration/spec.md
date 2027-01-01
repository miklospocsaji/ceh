# Spec Delta

## ADDED Requirements

### Requirement: The acceptance comment warns of a missing tool
When QA checked a browser scenario on no viewport and skipped it as `missing-tool` on at least one, the acceptance comment SHALL say, above how to answer, how many such scenarios there are and that no browser tried them. It SHALL say that the owner can try them by hand before `/approve`, or send `/abort`, give QA the tool, deploy the factory and send `/resume`, which starts a new QA run.

#### Scenario: Acceptance comment warns of untried swipes
- **WHEN** a clean QA run skipped 15 scenarios as `missing-tool` on both viewports and checked the others
- **THEN** the acceptance comment names the 15 as not checked because QA has no tool for them, and warns above how to answer that no browser tried 15 scenarios, with both ways to go on

#### Scenario: Acceptance comment without a missing tool has no warning
- **WHEN** a clean QA run's only skips are `missing-file` and `cannot-arrange`
- **THEN** the acceptance comment names them as before and holds no warning of a missing tool

## MODIFIED Requirements

### Requirement: A skipped check is tried twice
A check that a session skips SHALL stay open the first time, and the session that is given it again SHALL get the note. When a second session skips it too, it SHALL be settled as not checked in a browser, with its reason and note. Two skips SHALL be settled at once: one as `other-viewport`, when the scenario was checked on the other viewport in the same run, and one as `missing-tool`, when it was not.

#### Scenario: First skip is tried again
- **WHEN** a session skips "API refusal of the table shows its message" as `cannot-arrange`
- **THEN** the check stays open, and the session that is given it next also gets the reason and the note

#### Scenario: Second skip is accepted and named
- **WHEN** a second session skips that check as `cannot-arrange` too, and every other check of the run passed
- **THEN** the run is clean, and the QA report and the acceptance comment name the scenario, its viewport and the reason

#### Scenario: Missing tool is not tried again
- **WHEN** a session skips "Pinch makes the text larger" as `missing-tool` on both viewports
- **THEN** both checks are settled, no later session of the run is given them, and the QA report's cells say that QA has no tool for it

#### Scenario: Missing tool on one viewport only is tried again
- **WHEN** a session passes a scenario on `desktop` and skips it as `missing-tool` on `mobile`
- **THEN** the check on `mobile` stays open
