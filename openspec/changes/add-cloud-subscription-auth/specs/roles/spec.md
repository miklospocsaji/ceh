# Spec Delta

## MODIFIED Requirements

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
