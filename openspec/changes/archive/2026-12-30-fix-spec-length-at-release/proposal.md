# Proposal

Written on 29 December 2026, from `vocab` issue #69's failed release the same evening.

## Why

`vocab` #69 was built, reviewed, clean in QA and accepted, and then failed to release. Its archive commit failed `vocab`'s `check`: one requirement of the merged `trajectories` spec had 512 characters, and OpenSpec's strict check allows 500.

The text had been in the proposal from the start, but nothing said so. OpenSpec checks the length of ADDED requirements while a change is active, and of MODIFIED ones only once they are in the main spec. The proposal author's prompt states the limit for ADDED requirements only.

The factory's comment then advised pushing a fix and replying `/resume`. That can't work once the change is archived: QA reads the change's active folder, which is gone.

## What Changes

- **The proposal is checked as it will be archived.** After each proposal attempt, the factory archives the change in a temporary copy of `openspec/` and runs the strict check on the resulting specs. A failure is a failed attempt like any other: the author gets the requirement's name, its length and the limit, and tries again.
- **The proposal author knows the limit.** Its prompt states it for ADDED and MODIFIED requirements, with a lower target to aim for, and says what to do when a modified requirement gets too long.
- **Release checks again before it pushes.** Archive runs the same strict check on the archived specs, and pushes nothing if it fails. The change then still has its active folder, so a fix and `/resume` work.
- **Advice that works.** When the merge stops after the archive, the comment says how to go on, for a check that only needs another run and for a real fix. A `/resume` on a branch whose change is archived and then changed is refused with the same advice.
- **The same rule for `ceh`'s own changes,** in `openspec/config.yaml`.

## Out of scope

- **Raising the limit.** It is fixed in OpenSpec's code, with no setting. The owner decided against patching the package.
- **Any change in `vocab`.** Its `check` stays as it is.
- **A command that checks `ceh`'s own active changes as archived.** The rule in `openspec/config.yaml` comes first; `tasks.md` shows how to check by hand.
- **Undoing an archive commit automatically.** `design.md`, decision 6, says why.
- **Capabilities without lists, and owner steps.** They are a change of their own, described in `ceh-utils/20261228-next-steps.md`, beside this repository.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: what makes a proposal acceptable, what Archive checks before its push, what a stopped merge advises, and when `/resume` is refused.
- `roles`: what the proposal author is told about the length of requirements.

## Impact

- **Code:** `factory/orchestrator` (a new module for the check, `proposal.ts`, `archive.ts`, `merge.ts`, the `/resume` command and its replies), `factory/worker` (its wiring), and the prompt `factory/roles/proposal-author.md`.
- **AWS:** new images only. No new resource, permission or secret, and the state machine stays as it is.
- **Ledger:** no migration. A failed check uses the existing reason `invalid-change`.
- **Documents:** an amendment to ADR 0020, `CLAUDE.md` and `openspec/config.yaml`.
- **Complexity:** `large`, because it touches two capabilities.
