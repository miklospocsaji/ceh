# Spec Delta

## ADDED Requirements

### Requirement: The deployer checks what a template declares
Before it runs the CDK CLI, for `test` and for `prod`, the deployer SHALL check the template of every stack it would deploy. A template that breaks a rule SHALL deploy nothing, and the deploy SHALL fail as a refused assembly, naming the rule and the resource or parameter. What the check cannot resolve SHALL be refused.

#### Scenario: vocab's templates pass
- **WHEN** the deployer checks `VocabApp-test` and `VocabApp-prod` as `vocab`'s `master` synthesises them, each against its own environment
- **THEN** both pass

#### Scenario: Refused template deploys nothing
- **WHEN** a test deploy's template breaks a rule
- **THEN** the CDK CLI is not started, the classifier does not run, the work item escalates, and the comment names the rule and the resource

### Requirement: Templates hold only listed resource types
Every resource of a template SHALL be of a type the target lists, custom resources included.

#### Scenario: Unlisted resource type is refused
- **WHEN** a template declares an `AWS::IAM::User`, which the target does not list
- **THEN** nothing is deployed, and the deploy fails naming the resource and its type

### Requirement: Templates read only their environment's parameters
Every parameter of a template SHALL be an SSM parameter the target lists for the environment being deployed, or the CDK's bootstrap version. A template SHALL hold no dynamic reference, no import of another stack's export and no macro.

#### Scenario: Other environment's secret is refused
- **WHEN** a test deploy's template has an SSM parameter whose name is `/vocab/base/prod/database-secret-arn`
- **THEN** nothing is deployed, and the deploy fails naming `/vocab/base/prod/database-secret-arn`

#### Scenario: Dynamic reference is refused
- **WHEN** a Lambda's environment variable in a template is `{{resolve:secretsmanager:prod}}`
- **THEN** nothing is deployed, and the deploy fails naming the Lambda

#### Scenario: Stack import is refused
- **WHEN** a template's value is an import of an export of `VocabApp-prod`
- **THEN** nothing is deployed, and the deploy fails naming the resource that holds it

### Requirement: Templates trust only AWS services and their own roles
A policy statement or Lambda permission of a template that allows something SHALL name as its principal only an AWS service or, outside a role's trust policy, a role of the same template.

#### Scenario: Trust outside the account is refused
- **WHEN** a role's trust policy allows `arn:aws:iam::999999999999:root`
- **THEN** nothing is deployed, and the deploy fails naming the role

#### Scenario: Public bucket is refused
- **WHEN** a bucket policy allows `s3:GetObject` to the principal `*`
- **THEN** nothing is deployed, and the deploy fails naming the bucket policy

#### Scenario: Denial for everyone passes
- **WHEN** a bucket policy denies every principal a request without TLS
- **THEN** the check does not refuse it

### Requirement: Templates grant access only to their own resources
A policy statement that allows something SHALL name only resources of the same template, its listed parameters' values or the CDK's asset bucket in the target's account. `*` SHALL be allowed only for CloudFront invalidations. A template SHALL attach no AWS managed policy but the Lambda basic execution role's, and SHALL attach policies only to its own roles.

#### Scenario: Access to every secret is refused
- **WHEN** a policy allows `secretsmanager:GetSecretValue` on `*`
- **THEN** nothing is deployed, and the deploy fails naming the policy

#### Scenario: Access to a literal resource is refused
- **WHEN** a policy allows `secretsmanager:GetSecretValue` on the literal ARN of a secret
- **THEN** nothing is deployed, and the deploy fails naming the policy and the ARN

#### Scenario: Administrator policy is refused
- **WHEN** a role attaches the managed policy `AdministratorAccess`
- **THEN** nothing is deployed, and the deploy fails naming the role and the policy

#### Scenario: Policy on another stack's role is refused
- **WHEN** a policy is attached to a role named by a literal name
- **THEN** nothing is deployed, and the deploy fails naming the policy and the role

### Requirement: An incomplete QA report does not count
The worker SHALL refuse a QA report that would be `clean` but marks a scenario `unchecked` on a viewport. The attempt SHALL fail with `invalid-result`, and its evidence SHALL name those scenarios and viewports. A report with the verdict `issues` SHALL count even with `unchecked` scenarios.

#### Scenario: Clean report with unchecked scenarios is refused
- **WHEN** a QA report's verdict is `clean` and it marks "Same file again adds nothing" `unchecked` on `mobile`
- **THEN** the QA attempt fails with `invalid-result`, the next attempt's evidence names that scenario and `mobile`, and no acceptance is asked

#### Scenario: Issues with unchecked scenarios still count
- **WHEN** a QA report fails one scenario on `desktop` and marks another `unchecked` on `mobile`
- **THEN** the report is accepted and posted, and the classifier runs on the failed scenario

### Requirement: A skip must agree with the other viewport
The worker SHALL refuse a QA report that marks a scenario `pass` or `fail` on one viewport and `skipped` on another, unless the skip's reason is `other-viewport`. The attempt SHALL fail with `invalid-result`, and its evidence SHALL name the scenario and the viewport that was skipped.

#### Scenario: Scenario checked on one viewport only is refused
- **WHEN** a QA report passes "Nothing new is reported" on `desktop` and skips it on `mobile` with the reason `not-observable`
- **THEN** the QA attempt fails with `invalid-result`, and the evidence names that scenario and `mobile`

#### Scenario: Phone-only scenario is skipped on desktop
- **WHEN** a QA report passes "Upload control fits a phone" on `mobile` and skips it on `desktop` with the reason `other-viewport`
- **THEN** the report is accepted

### Requirement: The QA report on the pull request names each skip's reason
The table of a QA report on the pull request SHALL show, in the cell of each skipped scenario, the reason it was skipped.

#### Scenario: Skipped cell names its reason
- **WHEN** an accepted QA report skips "Empty file is not a vocab.db" on `mobile` with the reason `missing-file`
- **THEN** that row's `mobile` cell says it was skipped because a file is missing

## MODIFIED Requirements

### Requirement: The acceptance comment says what to try and how to answer
The acceptance comment SHALL hold:
- the web URL and the deployed commit
- the review rounds and the last review's verdict
- the QA rounds, the last QA verdict and a link to the QA report
- how many of the change's scenarios QA checked on at least one viewport
- the cost so far, with the auth mode
- "Try it on `<web URL>`. Reply `/approve` to release it, `/revise` with what to change, `/question` to ask about it, or close the pull request to reject it."

#### Scenario: Repeated acceptance comment is posted once
- **WHEN** the worker task that opens the acceptance runs twice for the same approval
- **THEN** the issue and the pull request each have one acceptance comment for it

#### Scenario: Acceptance comment says what QA covered
- **WHEN** the accepted QA report of a change with 38 scenarios passes 15 of them on at least one viewport and skips the others
- **THEN** the acceptance comment says that QA checked 15 of 38 scenarios
