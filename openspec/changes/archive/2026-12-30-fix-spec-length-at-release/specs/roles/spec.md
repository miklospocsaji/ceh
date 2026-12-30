## ADDED Requirements

### Requirement: Proposal author keeps requirements within OpenSpec's limit
The proposal-author role's prompt SHALL say that the text of an ADDED and of a MODIFIED requirement has at most 500 characters, and name a lower target. It SHALL say how to shorten a MODIFIED requirement that gets too long: move details into its scenarios, or split it. It SHALL say that the specs are also checked as they will be once archived.

#### Scenario: Proposal author is told the limit for modified requirements
- **WHEN** the proposal-author role is loaded for a target
- **THEN** its prompt states the 500 characters for both ADDED and MODIFIED requirements, a target of 400, and both ways to shorten a modified one

#### Scenario: Proposal author shortens a modified requirement
- **WHEN** a live session gets an issue that adds behaviour to a requirement of 480 characters
- **THEN** every requirement in its delta spec has at most 500 characters, and the archived specs pass the strict check
