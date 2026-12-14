# Spec Delta

## ADDED Requirements

### Requirement: The deployment selects the cloud's auth mode
The stack SHALL take its auth mode, `subscription` or `api-key`, from one deployment setting, and SHALL refuse to synthesise when it is missing or has any other value. The worker and build tasks SHALL run every role in that mode, and SHALL receive that mode's model credential and not the other's: the Claude subscription token in `subscription` mode, the Anthropic API key in `api-key` mode.

#### Scenario: Subscription deployment holds no API key
- **WHEN** the factory stack is synthesised with the auth mode `subscription`
- **THEN** the worker and build tasks set `FACTORY_AUTH_MODE` to `subscription` and receive `CLAUDE_CODE_OAUTH_TOKEN` as a secret, neither receives `ANTHROPIC_API_KEY`, and their execution roles cannot read the API key's parameter

#### Scenario: API key deployment holds no subscription token
- **WHEN** the factory stack is synthesised with the auth mode `api-key`
- **THEN** the worker and build tasks set `FACTORY_AUTH_MODE` to `api-key` and receive `ANTHROPIC_API_KEY` as a secret, neither receives `CLAUDE_CODE_OAUTH_TOKEN`, and their execution roles cannot read the subscription token's parameter

#### Scenario: Unknown auth mode is refused at synthesis
- **WHEN** the stack's settings are read with the auth mode missing or set to `oauth`
- **THEN** synthesis fails with an error that names the setting and the two allowed values

### Requirement: The work-item budget follows the auth mode
The budget check of `/revise` and `/question` SHALL use the target's per-work-item budget for the auth mode the command's session would run in, and SHALL count the estimated cost of all the work item's attempts, whatever mode they ran in. A refusal SHALL name the cost so far, the budget and its mode.

#### Scenario: Subscription budget lets a revision through
- **WHEN** the owner comments `/revise` with text in `subscription` mode, the work item's estimated cost is $4.00, the author's per-attempt budget is $3.00, and the target's budgets are $20 for `subscription` and $5 for `api-key`
- **THEN** the revision is applied

#### Scenario: Question over the subscription budget is refused
- **WHEN** the owner comments `/question` with text in `subscription` mode, the work item's estimated cost is $19.80, the question session's budget is $0.60, and the target's `subscription` budget is $20
- **THEN** the issue gets a reply naming $19.80, $20.00 and `subscription`, and no session runs

## MODIFIED Requirements

### Requirement: Revisions are limited
A `/revise` without text SHALL be refused with a reply. A stage SHALL take at most 5 applied revisions; a 6th `/revise` SHALL be refused with a reply that suggests a new issue. A `/revise` SHALL be refused when the work item's estimated cost so far plus the author's per-attempt budget exceeds the target's per-work-item budget. A refused `/revise` SHALL change nothing.

#### Scenario: Revise without text is refused
- **WHEN** the owner comments `/revise` with nothing after the verb
- **THEN** the issue gets a reply saying `/revise` needs the answers or changes wanted, and the approval stays open

#### Scenario: Sixth revision is refused
- **WHEN** the owner comments `/revise …` on a proposal that has been revised 5 times
- **THEN** the issue gets a reply saying the limit of 5 revisions is reached and suggesting a new issue, and the approval stays open

#### Scenario: Revision over the budget is refused
- **WHEN** the command runs in `api-key` mode, the work item's estimated cost is $4.00, the proposal author's per-attempt budget is $3.00 and the target's `api-key` budget is $5
- **THEN** a `/revise` gets a reply naming the cost so far, the budget and `api-key`, and the approval stays open

### Requirement: Questions are limited and one at a time
A `/question` without text SHALL be refused. A work item SHALL answer one question at a time: a `/question` while another is being answered SHALL get the busy reply. A stage SHALL take at most 10 questions, and a `/question` SHALL be refused when the work item's cost so far plus the question session's budget exceeds the target's. A failed answer SHALL be a failed attempt with a reply to ask again.

#### Scenario: Question without text is refused
- **WHEN** the owner comments `/question` with nothing after the verb
- **THEN** the issue gets a reply saying `/question` needs the question, and no session runs

#### Scenario: Question while another is answered gets the busy reply
- **WHEN** the owner comments a second `/question` while the first one's answer is being written
- **THEN** the second gets the busy reply quoting its first line, and only one question session runs

#### Scenario: Eleventh question is refused
- **WHEN** the owner comments `/question …` on a proposal that has had 10 questions
- **THEN** the issue gets a reply saying the limit of 10 questions is reached, and no session runs

#### Scenario: Failed answer can be asked again
- **WHEN** the question session ends without a valid answer
- **THEN** the question's attempt is recorded as failed, the issue gets a reply saying the question was not answered and can be asked again, and the approval stays open

### Requirement: Proposal approval waits for the owner
After a valid proposal is pushed, the execution SHALL pause in Proposal approval. The worker SHALL store the approval's task token in the ledger before it posts the summary comment. The summary SHALL list what M1's summary lists, plus the attempt's tokens, estimated cost and auth mode, and after a revision what changed, and SHALL end with the commands that apply: `/approve`, `/revise` and `/question`.

#### Scenario: Execution waits for approval
- **WHEN** the Proposal state of an execution succeeds
- **THEN** the execution is paused in Proposal approval, the work item is `awaiting-proposal-approval`, the ledger holds an open approval stored before the summary comment was posted, and no worker task is running

#### Scenario: Summary shows the cost
- **WHEN** the summary comment is posted for a cloud run
- **THEN** it shows the proposal's token count, estimated cost in USD and the auth mode its attempts ran in, and ends with "Reply `/approve`, `/revise` with your answers or the changes you want, or `/question` to ask about it."

### Requirement: Executions carry only pointers
A role's validated result SHALL be stored in the ledger on its attempt, and a build's outputs SHALL be stored in the artifact store with their keys on the attempt. State inputs and outputs SHALL carry only pointers: the issue number, the change id, task ids, exit codes and task tokens.

#### Scenario: Proposal result is stored in the ledger
- **WHEN** a proposal attempt succeeds in the worker
- **THEN** the attempt in the ledger holds the result, and it passes the proposal result schema

#### Scenario: Execution history holds no artifacts or secrets
- **WHEN** an execution has opened its pull request
- **THEN** no event in its history contains the proposal, design or task text, the issue body, a patch, gate output, the Anthropic API key, the Claude subscription token, a GitHub token, the App's private key, the webhook secret or the ledger password

### Requirement: Build tasks hold only the model credential
The build task SHALL receive only the model credential of the deployment's auth mode as a secret, SHALL have a task role that can only read and write `work-items/*` in the artifact bucket, and SHALL have a security group with no ingress that the ledger does not admit. The artifact bucket SHALL block public access and refuse requests without TLS.

#### Scenario: Build task cannot reach the factory's secrets
- **WHEN** the factory stack is synthesised
- **THEN** the build task definition's only secret is the model credential of the deployment's auth mode, its task role allows only `s3:GetObject` and `s3:PutObject` on `work-items/*` in the artifact bucket, and the ledger's security group has no rule for the build task's security group
