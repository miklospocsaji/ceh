# Spec Delta

## ADDED Requirements

### Requirement: Targets set a budget per auth mode
A target config's per-work-item budget SHALL be two positive amounts in USD, one for `api-key` mode and one for `subscription` mode. The loader SHALL refuse a config that lacks either or gives a single amount, with an error naming the target and the field.

#### Scenario: Budget without both auth modes is refused
- **WHEN** a target config gives `budgetUsd` as a single number, or without its `subscription` amount
- **THEN** loading the target fails, and the error names the target and `budgetUsd`

## MODIFIED Requirements

### Requirement: Proposal attempts fit the work-item budget
The proposal author's per-attempt budget multiplied by the maximum number of Proposal attempts SHALL NOT exceed the target's per-work-item budget for `subscription` mode.

#### Scenario: Three attempts stay within the work-item limit
- **WHEN** the proposal author's config is loaded for each target
- **THEN** its `maxBudgetUsd` times the maximum number of Proposal attempts is at most the target's `subscription` budget

### Requirement: Role boundaries hold in Fargate
The role boundaries SHALL hold in the `factory-worker` image on Fargate, as they do locally.

#### Scenario: Boundaries hold in Fargate
- **WHEN** the boundary tests ("Write outside the allowed paths is denied", "WebFetch outside GitHub is denied", "Reading a process environment is denied", "Proposal author cannot run commands") run as a `factory-worker` Fargate task in the deployment's auth mode
- **THEN** they pass

### Requirement: Build boundaries hold in Fargate
The build container's boundaries SHALL hold as a Fargate task of the build task definition, as they do in Docker.

#### Scenario: Build boundaries hold in Fargate
- **WHEN** the build boundary tests ("Non-allowlisted command is denied", "Build container holds only the model credential", "Build container refuses factory credentials") run as a Fargate task of the build task definition in the deployment's auth mode
- **THEN** they pass
