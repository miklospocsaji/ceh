# Spec Delta

## ADDED Requirements

### Requirement: Targets list what their templates may hold
A target config SHALL list the CloudFormation resource types its templates may hold and, for `test` and for `prod`, the SSM parameters a template may read. Each type SHALL be an AWS or custom resource type with no wildcard. Each parameter SHALL be a literal absolute name. The loader SHALL refuse a config that lacks a list or breaks a rule, naming the target and the field.

#### Scenario: vocab's template lists load
- **WHEN** the target `vocab` is loaded
- **THEN** `test` may read `/vocab/base/test/database-secret-arn` and not `/vocab/base/prod/database-secret-arn`, `prod` the other way round, and neither `AWS::IAM::User` nor `AWS::CloudFormation::Stack` is a listed type

#### Scenario: Target without template lists is refused
- **WHEN** a target config lists no resource types, or no parameters for `prod`
- **THEN** loading the target fails, and the error names the target and the field

#### Scenario: Wildcard resource type is refused
- **WHEN** a target lists the resource type `AWS::IAM::*`
- **THEN** loading the target fails, and the error names the type

### Requirement: QA explorer says why it did not check a scenario
The QA explorer's prompt SHALL say when each skip reason applies, that a scenario it could have checked but did not is `unchecked` and never `skipped`, and that checking a scenario on one viewport is no reason to skip it on the other.

#### Scenario: QA explorer knows unchecked from skipped
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt names the four skip reasons, says that a scenario it ran out of turns for is `unchecked`, and says that one checked on `desktop` must be checked on `mobile` too

### Requirement: QA explorer works on data of its own
The QA explorer's prompt SHALL say that the app may hold data from an earlier run or from a person, that it checks scenarios on new entries it creates, that it changes and deletes no entry it did not create, and that it deletes its own entries before it finishes.

#### Scenario: QA explorer does not rely on leftover data
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says to create its own entries instead of using those it finds, to leave the others alone, and to delete its own at the end

## MODIFIED Requirements

### Requirement: QA reports follow their schema
The QA explorer's result SHALL be `qa-report.json`: a verdict (`clean` or `issues`), one entry per scenario and viewport with a status (`pass`, `fail`, `blocked`, `skipped` or `unchecked`), a skip reason, the steps, the screenshot names and a note, and findings with a severity, a location, a summary and the scenario they belong to or none. The skip reason SHALL be `not-observable`, `missing-file`, `cannot-arrange` or `other-viewport` on a skipped entry, and none on any other. `issues` SHALL be required exactly when a scenario failed or was blocked, or a finding is a blocker or major.

#### Scenario: Clean verdict with a failed scenario is refused
- **WHEN** a QA report's verdict is `clean` and one scenario is `fail` on `mobile`
- **THEN** the result fails validation, and the attempt fails with `invalid-result`

#### Scenario: Skipped scenario needs a reason
- **WHEN** a QA report marks a scenario `skipped` with an empty note, or with no skip reason
- **THEN** the result fails validation

#### Scenario: Checked scenario has no skip reason
- **WHEN** a QA report marks a scenario `pass` with the skip reason `missing-file`
- **THEN** the result fails validation
