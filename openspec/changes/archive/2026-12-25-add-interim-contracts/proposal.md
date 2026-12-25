# Proposal

Written on 24 December 2026, from `vocab` issue #60's escalation that day.

## Why

`vocab` issue #60 (translate many words at once) escalated on its first task with 0 of 9 tasks done. The task's tests were right. The design's own commit had broken the branch:

- **The architect added two required fields** to existing contracts, `WordEntry.translated` and `WordPageResponse.translatedCount`. The specs need them, `design.md` called the change breaking, and the owner accepted that.
- **The code that must supply them comes later.** The API was to send them from task 1.2, and no task named the web tests whose data lacks them. So typecheck failed on the design's commit, and 50 existing tests in 7 files with it (the test author's count).
- **No task can be built on such a branch.** The red gate wants a clean typecheck and no failing test outside the task. Task 1.1's test author failed it three times, and it may not edit the source files that would help.
- **Nothing checked the design's commit.** Design accepts a change that passes `openspec validate`. The target's own checks first run after the first test author's session.
- **The cause did not reach the owner.** The last test author named it in its notes. The escalation comment held only gate output.

With the two fields optional, typecheck and all 364 of `vocab`'s tests pass on that commit (tried in a scratch clone). But an optional field is not what the specs ask for, and today nobody could make it required afterwards: contracts are the architect's, and no build role may write them.

## What Changes

- **Contract changes keep the branch green.** The architect writes every contract change so that existing code still compiles and existing tests still pass. Where the final form would break them, it writes an **interim form**: a new field is optional, or a new shape stands beside the old one.
- **`design.md` lists every interim form.** A new part of its `## Contracts` section, `### Interim forms`, gives each an id, the file, what it is now, its final form, and what must be true before it can be final, such as "the API sends it, and the web tests' data holds it". The architect's result holds the same list, and the design fails if the two name different ids. The design reviewer checks it.
- **Tasks finish them.** The planner gives each interim form to exactly one task, the first by which everything it waits for is in place. That task names the form's id and its contract file. A plan that leaves one out is refused, as one that leaves out a scenario is.
- **The implementer of that task may write that contract file,** and no other contract. It gets the interim and the final form in its prompt. The worker takes the permission from the accepted plan, not from the build container.
- **A task that finishes a form always gets an implementer,** also when its tests pass at once.
- **The reviewer checks** that every interim form reached its final form, and that nothing else in the contracts changed.
- **The design's commit is checked before anything builds on it.** If a design changed contracts, the target's typecheck, lint and unit tests run on its commit in the build container, with no session. This comes before the design reviewer or the owner's approval, so the owner is never asked to approve a design that can't be built. A failure goes to the architect's next attempt with the output, within its 3 attempts.
- **Escalations quote the test author's notes** when the test author is the one that failed, before the gate output.
- **`/resume` can go back to an unchecked design.** A work item that stopped in Build with no task done, and whose contracts were never checked, enters Design. Its check runs first, and the architect gets the failure and the owner's guidance. This is how #60 continues. A revised `large` design asks for approval again.

## Out of scope

- **Editing #60's branch by hand.** The factory fixes its own design through `/resume`.
- **Checking a design that changed no contracts,** or a `small` change, which has no Design. Their commits hold only documents.
- **Proving in code that a form is final.** The plan check makes sure that a task finishes it. Whether the edit is the one the design names is the reviewer's judgement.
- **Contract changes during the build that the design did not announce.** They still go back to Design as a `design-flaw`.
- **Deployed clients of an old contract.** `vocab`'s API and web app ship from one commit. Compatibility across deploys is a design's own concern.
- **Routing a failed red gate through the failure classifier.** With a checked start and green gates after every task, #60's cause can't recur there.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `roles`: the architect's interim forms, the planner's duty to finish them, plan validation, the implementer's narrow permission, and what the reviewers check.
- `orchestration`: the design check and its route, tasks that finish a form, the test author's notes in escalations, and where `/resume` enters.
- `gates`: a `base` mode, which checks a commit with no task.

## Impact

- **Code:** `factory/artifacts` (design, plan and gates results), `factory/gates` (`base` mode), `factory/roles` (five prompts, plan validation, the write boundary), `factory/worker` (`factory-build` runs a design check), `factory/orchestrator` (Design, Plan, Step, Adopt, the state machine, the local run).
- **AWS:** one new state in the state machine, which runs the existing build task definition. No new resource, permission or secret.
- **Ledger:** no migration. The interim forms and the plan are in the attempts' results already.
- **Time and cost:** a design that changes contracts waits a few minutes for its check, which uses no model.
- **Local runs:** `--until design` needs Docker and the target's build image when the design changes contracts.
- **Documents:** amendments to ADR 0011 and ADR 0014, `docs/brief.md` (sections 3 and 4) and `CLAUDE.md`.
