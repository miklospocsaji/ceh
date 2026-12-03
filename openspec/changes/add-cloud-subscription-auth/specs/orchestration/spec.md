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

## MODIFIED Requirements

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
