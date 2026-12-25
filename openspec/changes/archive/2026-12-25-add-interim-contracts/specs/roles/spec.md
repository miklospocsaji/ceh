# Spec Delta

## ADDED Requirements

### Requirement: Contract changes keep existing code working
The architect's prompt SHALL say that after its session the target's existing code must still compile and its existing tests still pass. Where a contract's final form would break them, the prompt SHALL tell it to write an interim form that does not, such as an optional field or a new shape beside the old one, and to never leave the specs' final form out of the design.

#### Scenario: Architect is told to keep the branch green
- **WHEN** the architect's system prompt is rendered for a target
- **THEN** it says that existing code must compile and existing tests must pass on the design's commit, and gives an optional field and a new shape beside the old one as interim forms

### Requirement: Interim forms are listed in the design
For each interim form, `design.md` SHALL hold an entry under `### Interim forms` in its `## Contracts` section: an id, the contract file, the interim form, the final form and what must be in place before it can be final. The architect's result SHALL hold the same entries. An attempt SHALL fail if the ids in the two differ, or if a named file is not a contract file the design changed.

#### Scenario: Design lists its interim form
- **WHEN** the architect makes a new field that the specs require optional for now, and lists it as `I1` in `design.md` and in its result
- **THEN** the attempt succeeds, and the stored result holds `I1` with its file, interim form, final form and what it waits for

#### Scenario: Interim form missing from design.md is refused
- **WHEN** the architect's result lists `I1` and `I2`, and `design.md` holds only `I1`
- **THEN** the attempt fails, and its evidence names `I2`

#### Scenario: Interim form missing from the result is refused
- **WHEN** `design.md` lists `I1` and the architect's result lists none
- **THEN** the attempt fails, and its evidence names `I1`

#### Scenario: Interim form outside the contracts is refused
- **WHEN** the architect's result lists an interim form in `app/api/src/browse.ts`, which is not under the target's contracts path
- **THEN** the attempt fails, and its evidence names that file

### Requirement: Design reviewer checks the interim forms
The design reviewer's prompt SHALL tell it to check that each contract looser than the specs require is listed as an interim form, that its final form is what the specs require, and that what it waits for names the code and test data that must change first. A missing or wrong entry SHALL be a `major` finding.

#### Scenario: Design reviewer is told to check interim forms
- **WHEN** the design reviewer's system prompt is rendered for a target
- **THEN** it says that a contract looser than the specs and not listed as an interim form is a `major` finding

### Requirement: Plans finish every interim form
Each interim form of the latest accepted design SHALL be finished by exactly one unfinished task, which names the form's id and has the form's contract file among its files. The runner SHALL fail a planner attempt that breaks this, or whose task lists a contract file without finishing a form in it, and the evidence SHALL name each form, task and file.

#### Scenario: Plan that leaves an interim form out is refused
- **WHEN** the design lists `I1` and `I2`, and the planner's tasks finish only `I1`
- **THEN** the attempt fails, and its evidence names `I2`

#### Scenario: Interim form finished twice is refused
- **WHEN** tasks 1.2 and 1.8 both finish `I1`
- **THEN** the attempt fails, and its evidence names `I1` and both tasks

#### Scenario: Finishing task without its contract file is refused
- **WHEN** task 1.8 finishes `I1` and its files do not include the contract file of `I1`
- **THEN** the attempt fails, and its evidence names task 1.8 and that file

#### Scenario: Contract file without an interim form is refused
- **WHEN** a task that finishes no form lists a file under the target's contracts path
- **THEN** the attempt fails, and its evidence names the task and the file

#### Scenario: Re-plan finishes only the current design's forms
- **WHEN** task 1.2 is ticked and finished `I1` of an earlier design, and the revised design lists only `I2`
- **THEN** a plan whose unfinished tasks finish `I2` once is accepted

### Requirement: Planner is told how to place an interim form
The planner's prompt SHALL say to finish each interim form in the first task by which everything the form waits for is in place, to name the form's id and its final form under that task in `tasks.md`, and to list among that task's tests the existing test files whose data must change first.

#### Scenario: Planner is told to finish interim forms
- **WHEN** the planner's system prompt is rendered for a target
- **THEN** it says that every interim form in `design.md` is finished by exactly one task, which form goes to which task, and that `tasks.md` names the form's id and final form there

### Requirement: Build roles get the interim forms of their task
The prompt of a task that finishes an interim form SHALL hold the form's id, file, interim form, final form and what it waits for. The implementer's SHALL say to make exactly that change to the contract and no other. The test author's SHALL say that the contract stays interim during its session, and to first bring existing test data in line with the final form.

#### Scenario: Implementer is told what to finish
- **WHEN** the task prompt is rendered for the implementer of a task that finishes `I1`
- **THEN** it holds both forms of `I1`, and says that nothing else in the contract may change

#### Scenario: Test author is told to prepare the test data
- **WHEN** the task prompt is rendered for the test author of a task that finishes `I1`
- **THEN** it says that the existing test data must fit the final form of `I1` while the contract still has its interim form

### Requirement: Reviewer checks that interim forms are final
The reviewer's prompt SHALL tell it to check that every interim form in `design.md` has its final form at the head, and that the build changed nothing else in the contracts. Either problem SHALL be a finding for the task that finishes the form.

#### Scenario: Reviewer is told to check the final forms
- **WHEN** the reviewer's system prompt is rendered for a target
- **THEN** it says that a contract still in its interim form, or changed beyond its final form, is a finding for the task that finishes it

## MODIFIED Requirements

### Requirement: Implementer never edits tests
The implementer SHALL write only files matching the target's implementer globs, which never include the target's contracts path, and the contract files of the interim forms its task finishes, each matched literally. It SHALL NOT write tests, any other contract, `tasks.md` or any other file of the change.

#### Scenario: Implementer cannot edit a test
- **WHEN** the implementer, working on the `vocab` target, writes to a file under `app/domain/test/`
- **THEN** the call is denied with a reason naming the allowed paths, and the file is unchanged

#### Scenario: Finishing task writes its contract file
- **WHEN** the implementer of a task that finishes an interim form in `app/contracts/src/browse.ts` edits that file
- **THEN** the write is allowed, and the diff check passes

#### Scenario: Finishing task cannot write another contract
- **WHEN** the same implementer writes `app/contracts/src/enrichment.ts`
- **THEN** the call is denied with a reason naming the allowed paths, and the file is unchanged

#### Scenario: Other tasks cannot write contracts
- **WHEN** the implementer of a task that finishes no interim form writes `app/contracts/src/browse.ts`
- **THEN** the call is denied, and the file is unchanged
