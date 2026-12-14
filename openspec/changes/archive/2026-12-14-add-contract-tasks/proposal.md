# Proposal

## Why

`vocab` issue #46 (trajectories CRUD, the proof run of `add-qa-explorer`) escalated on 11 December 2026 in its first build task. Its architect wrote `app/contracts/src/trajectories.ts` in Design, holding the language list and its English names, and the spec has a scenario, "Language list holds the eight codes with English names", that this contract alone satisfies. The planner gave that scenario a task of its own, 1.1, with no source files. The test author's test passed at once, and the red gate refused it three times ("Passes already, but must fail until the task is built"), so the work item escalated.

The red gate is right for a task the implementer builds. But a scenario that Design's contracts already satisfy cannot fail first in any task, whatever the plan does with it. The factory has no way to build one, and a `/resume` only repeats the failure.

## What Changes

- **Contract tasks.** A planned task with no source files is a *contract task*: its scenarios are already satisfied by the architect's contracts.
  - Only the test author runs for it, and its tests must pass at once. Its gates are `green`, not `red`, with the scenarios of the tasks done so far, as an implementer's are.
  - A passed contract task's commit holds its tests and its tick in `tasks.md`, and the ledger marks it done. No implementer runs.
  - A failed attempt retries the test author with the gates' result, up to 3 attempts, then escalates, as a failed red gate does. Its failures are not classified.
  - A contract task that a review or QA reopens is built again by the test author alone, with the findings.
- **Planner.** Its prompt says when a task may have no source files: only when every scenario of the task is satisfied by the contracts as Design wrote them. The plan check is unchanged: it already accepts a task with no files.
- **Test author.** Its prompt for a contract task says that the contracts already satisfy the scenarios, so its tests must pass now, and that it writes no stub.
- **Tasks built already.** On its resumed run (11 December 2026) #46 built tasks 1.1 to 1.3, and task 1.3's implementer also wrote task 1.4's code, since both tasks write the same files. Task 1.4's tests then passed at once, and the red gate refused them three times. Now, when every test of a task passes at once and no other test fails, the test author's gates run the green checks on the same unit run; if they pass, the attempt finishes the task with its tests and tick, as for a contract task, and no implementer runs. Every build's input names the scenarios done so far. The implementer's prompt says to build only its task's scenarios, even in a shared file.
- **Recovery of #46.** Its plan in the ledger already has task 1.1 with no files. Once this change is deployed, `/resume` builds 1.1 as a contract task, with fresh retries, and goes on. After the second escalation, at task 1.4, `/resume` finishes 1.4 with its tests and goes on.

Affected capabilities: `orchestration` (the build loop), `roles` (the planner and the test author), `gates` (which gates follow a contract task's test author).

Out of scope:
- Classifying a test author's failures, or sending a red-gate failure back to Design.
- Changing what the architect may write in the contracts.
- Re-planning a work item on `/resume`.
