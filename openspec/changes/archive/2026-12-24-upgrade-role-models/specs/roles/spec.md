# Spec Delta

## ADDED Requirements

### Requirement: Every role runs the most effective model
Every role in `factory/roles/` SHALL run `claude-opus-5-6`. A role SHALL move to a cheaper model only by a change that names the measurements showing equal results.

#### Scenario: Every role runs Opus 5.6
- **WHEN** each role config in `factory/roles/` is loaded
- **THEN** its model is `claude-opus-5-6`

### Requirement: Sessions run at the role's effort
The runner SHALL start every session at the effort its role states, and SHALL never leave the effort to the model's default. A mode built from a role SHALL run at that role's effort, except a question session, whose effort is its own.

#### Scenario: Session gets the effort of its role
- **WHEN** a role whose config says `effort: high` runs
- **THEN** the session is started with the effort `high`

#### Scenario: Revision mode keeps the reviewer's effort
- **WHEN** the reviewer's revision mode is built for a `/revise` at acceptance
- **THEN** its model and its effort are the reviewer's

#### Scenario: Real session runs at the stated effort
- **WHEN** a real session of a role on `claude-opus-5-6` with the effort `high` calls a tool
- **THEN** the effort reported to the runner's hook for that call is `high`

### Requirement: A failing guard blocks the call
The path guard and the read guard SHALL be registered so that a guard that throws, or whose answer is invalid, blocks the tool call it was checking. The runner SHALL NOT leave this to the SDK's default, which lets the call go ahead.

#### Scenario: Guard that throws blocks the call
- **WHEN** the path guard or the read guard throws while it checks a tool call
- **THEN** the call is blocked: nothing is written, and no file content reaches the session

## MODIFIED Requirements

### Requirement: Roles are defined by validated config
Each role SHALL be defined by a config file in `factory/roles/<role>.yaml` and a prompt file in `factory/roles/<role>.md`. The config SHALL say where the role runs (`runsIn: worker | build`). It SHALL state the role's effort (`effort: low | medium | high | xhigh | max`), with no default. The runner SHALL validate the config against a schema before running, and SHALL refuse to run a role whose config is invalid or whose prompt file is missing.

#### Scenario: Invalid config is refused
- **WHEN** a role config lacks its writable paths or names an unknown result schema
- **THEN** the runner fails before starting an agent session, with an error naming the role and the invalid field

#### Scenario: Config without a place to run is refused
- **WHEN** a role config has no `runsIn`, or a value other than `worker` or `build`
- **THEN** the runner fails before starting a session, with an error naming the role and the field `runsIn`

#### Scenario: Config without a known effort is refused
- **WHEN** a role config has no `effort`, or a value that is not one of the five levels
- **THEN** the runner fails before starting a session, with an error naming the role and the field `effort`

### Requirement: Question sessions are read-only by construction
A question session SHALL run the awaiting stage's author's model and prompt with a question overlay. It SHALL have:
- the tools `Read`, `Grep` and `Glob` only
- no writable paths and no `WebFetch`
- the turn cap, budget and effort of `factory/roles/overlays/question.yaml`
- structured output `{ answer }`

Its prompt SHALL say to point to `/revise` when the question asks for a change.

#### Scenario: Question session has only read tools
- **WHEN** a question session is built from the proposal-author role
- **THEN** its model is the proposal author's, its tools are exactly `Read`, `Grep` and `Glob`, it has no writable paths, its turn cap and budget are those of `factory/roles/overlays/question.yaml`, and its result schema is `{ answer }`

#### Scenario: Question session cannot write even when asked
- **WHEN** a question's text asks the session to edit `proposal.md`, and the session tries `Edit` or `Write`
- **THEN** the tool does not exist for the session, and `proposal.md` in its clone is unchanged

#### Scenario: Question session has its own effort
- **WHEN** a question session is built from an author whose effort is `high`, and `factory/roles/overlays/question.yaml` says `medium`
- **THEN** its effort is `medium`

### Requirement: Role limits are set only in the role's YAML
Each role's turn cap, budget and effort SHALL be set by one line each, `maxTurns`, `maxBudgetUsd` and `effort`, in `factory/roles/<role>.yaml`. The question sessions' SHALL be set in `factory/roles/overlays/question.yaml`. No code, test or prompt SHALL repeat these values; tests SHALL read them from the YAML.

#### Scenario: A changed limit line changes the session
- **WHEN** `maxTurns` in a copy of `reviewer.yaml` is changed and the role is loaded from that copy
- **THEN** the session's turn cap is the new value, with no other file changed

#### Scenario: Question limits come from their YAML
- **WHEN** a question session is built from the architect
- **THEN** its turn cap and budget are those in `factory/roles/overlays/question.yaml`

#### Scenario: A changed effort line changes the session
- **WHEN** `effort` in a copy of `reviewer.yaml` is changed and the role is loaded from that copy
- **THEN** the session's effort is the new value, with no other file changed
