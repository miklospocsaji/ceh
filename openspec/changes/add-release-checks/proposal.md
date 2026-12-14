# Proposal

## Why

Two checks between a build and production are weaker than they look, and both matter more once `vocab` holds real data and an API key of its own.

- **Nothing checks what a template declares.** `test` and `prod` share an AWS account and a database cluster (`vocab`'s ADR 0006). The deployer checks which stacks an assembly holds, not what is in them. A template in `VocabApp-test` could read prod's database secret, and only the reviewer stands in the way (ADR 0018).
- **A `clean` QA report can leave out scenarios QA could have checked.** In M4's exit run (`vocab` #49), both accepted reports checked 15 of 38 scenarios. Most of the rest can't be seen in a browser or needed a file QA wasn't given. But 8 scenarios in attempt 3, and 6 in attempt 4, were `skipped` on one viewport with notes like "Not run on mobile; checked on desktop". The prompt forbids that, and nothing enforces it. Attempt 2 was also spoiled by data attempt 1 had left behind.

## What Changes

- **The deployer checks each template** before it runs the CDK CLI, for `test` and `prod` alike. It refuses:
  - a resource type the target does not list
  - an SSM parameter the target does not list for that environment
  - trust or access for anyone but an AWS service or a role of the same stack
  - permissions on anything but the stack's own resources and its listed parameters
  - a value brought in past those checks: a dynamic reference, a stack import, a macro or an unknown parameter type
- **Targets list what their templates may hold:** resource types for the app, and SSM parameters per environment. `vocab`'s lists are exactly what its two templates use today. **BREAKING** for target configs: both lists are required.
- **A skipped scenario names its reason** from a fixed list: no browser can observe it, a file is missing, the situation cannot be arranged, or it is about the other viewport.
- **A new status, `unchecked`,** for a scenario QA could have checked but did not.
- **The worker refuses two kinds of report,** and QA runs again with the evidence: one that is otherwise clean with `unchecked` scenarios, and one that skips a scenario on one viewport as impossible after checking it on the other.
- **QA works on data of its own.** Its prompt says what it finds may be left from an earlier run, and that it uses new entries and deletes them at the end.
- **The owner sees what QA covered.** The acceptance comment says how many scenarios QA checked, and the report's table names each skip's reason.
- **The QA explorer's turn cap rises** from 60 to 100, since it now has to check both viewports.
- **M4.5 ends with this change.** The brief records what happens to its other items (design, decision 9).

Out of scope:
- The e2e gate, auto-merge, and a QA login the target provisions.
- Checking a template before Review. A refused template still costs a build and a review (design, Risks).
- What deployed code does at run time, and Route 53 record names in the shared hosted zone (design, Risks).
- More QA files for `vocab`, such as an empty or an oversized one.
- The red gate not seeing a contradiction between new and existing tests, also found in the exit run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: the deployer's template check, the QA reports the worker refuses, and the QA coverage in the acceptance comment
- `roles`: the target's template lists, the QA report's schema, and what the QA explorer is told about skipping and about data

## Impact

- **Code:** `factory/worker` (the template check, called from `assembly.ts`), `factory/target`, `factory/artifacts` (`qa.ts`), `factory/orchestrator` (`check-qa.ts`, `acceptance.ts`), and `factory/roles` (`qa-explorer.md` and `.yaml`).
- **Config:** `targets/vocab/target.yaml`. A `vocab` change that needs a new resource type or parameter now needs a `ceh` change and a deploy first.
- **Documents:** ADRs 0014, 0018 and 0019, the brief's sections 7 and 8, the M4 document's section 12, and `CLAUDE.md`.
- **No** new task definition, image, IAM, secret, migration or dependency. `vocab` does not change.
- **Cost:** a QA run may take more turns. The exit run's four sessions took $0.17 to $0.36 each, of the $1.50 cap.
