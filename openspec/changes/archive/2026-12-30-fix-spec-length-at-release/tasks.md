# Tasks

A local Claude Code session builds this in `ceh`; no factory role changes the factory.

**Where:** branch `fix-spec-length-at-release`, worktree `/mnt/storage/private/projects/ceh-worktrees/fix-spec-length-at-release`, from `fix-red-gate-built-scenarios` at `6a6d067`. Dependencies are installed. Once `ceh` #16 is merged, merge `master` into this branch first (`design.md`, "Migration Plan").

**Read first,** in this order:
1. `CLAUDE.md`, and this change's `proposal.md`, `design.md` and `specs/`.
2. `docs/adr/0020-acceptance-and-release.md`.
3. `factory/orchestrator/src/proposal.ts`, `archive.ts`, `merge.ts`, `release-pull-request.ts` and `intake.ts`, then `decideResume` in `commands/handle.ts` and `runAdopt` in `factory/worker/src/worker.ts`.

**How it is built:**
- Each task's tests are written first and fail for the right reason before its code is written.
- Tests are named after the scenario they prove. Scenarios carried unchanged inside MODIFIED requirements keep their existing tests.
- Every push, live test, deploy, AWS write and GitHub write is confirmed with the owner first.
- Unit tests need `pnpm db:up` and `FACTORY_DATABASE_URL`.

**Checking a change by hand,** also for `vocab` proposals until this is deployed. Run it from the repository's root:

```
T=$(mktemp -d) && cp -r openspec "$T/" && O="$PWD/node_modules/.bin/openspec" && (cd "$T" && "$O" archive <change-id> --yes && "$O" validate --specs --strict)
```

## 1. The check

- [x] 1.1 Write `archivedSpecProblems` in `factory/orchestrator/src/archived-specs.ts` (design, decision 3). Test it directly on small `openspec/` folders with the real pinned OpenSpec, among them a capability that the change creates, and a failure in the middle that must still remove the temporary folder.
- [x] 1.2 Run it in `proposal.ts` after `capabilityMismatch` (decision 4). Verify with `factory/orchestrator/test/proposal.test.ts`. Scenarios:
  - Overlong modified requirement is retried
  - Delta that the archive would refuse is retried
  - Problem in another spec does not fail the proposal
  - Change without delta specs passes the archived check
  - Archived check leaves no trace

## 2. The proposal author

- [x] 2.1 Change the prompt (decision 8). Verify with `factory/roles/test/proposal-author.test.ts`. Scenario:
  - Proposal author is told the limit for modified requirements
- [x] 2.2 Add a live test beside `factory/roles/test/proposal-author.live.test.ts`, with a small budget, and run it once with the owner's yes. Scenario:
  - Proposal author shortens a modified requirement

## 3. Release and `/resume`

- [x] 3.1 Check the archived specs in `archiveIn` before the commit (decision 5). Verify with `factory/orchestrator/test/archive.test.ts`, and `merge.test.ts` for the follow-up. Scenarios:
  - Archived specs that fail the strict check are not pushed
  - Follow-up archive that fails the strict check opens no pull request
- [x] 3.2 Rewrite the three comments in `merge.ts`, also for a follow-up pull request (decision 6), with one function for the commands, which 3.3 uses too. Verify with `merge.test.ts` and `resume-release.test.ts`; the last scenario runs the commands of the comment on a real git clone. Scenarios:
  - Failed check names both ways on
  - Push on the archive commit gets the reset commands
  - Refused merge gets the reset commands
  - Stopped follow-up is fixed on the default branch
  - Resume after a repeated check goes on with the release
  - Fix without the archive commit is reviewed
- [x] 3.3 Refuse `/resume` on an archived and changed branch (decision 7). Verify with `factory/orchestrator/test/commands-resume.test.ts`, and check the wiring in `factory/worker`. Scenario:
  - Resume of an archived and changed branch is refused

## 4. Documents

- [x] 4.1 Amend ADR 0020 (decisions 5 to 7). Update `CLAUDE.md`: the Proposal's check, Archive's refusal, and what to do after a failed check. Add the rule to `rules.specs` in `openspec/config.yaml` (decision 9).

## 5. Checks

- [x] 5.1 Run `pnpm check`, `pnpm gates coverage --change fix-spec-length-at-release --tests factory`, and this change's own check by hand, as above.

## 6. Deploy and proof

- [x] 6.1 Ask the owner for the deploy: `infra:diff`, then `infra:deploy`, with no execution running or paused, and with `fix-red-gate-built-scenarios` in the branch. Verify that the diff shows new images and nothing else. Record the commit and the time here.
  - Deployed on 29 December 2026 at 23:05 (CET) from `8c4cd99`, with no execution running or paused. The diff showed new images in the eight task definitions and nothing else. A first try at 23:00 stopped on a full disk on the laptop, before it changed the stack.
- [x] 6.2 Follow the next `vocab` issue as `design.md`, "Proof run", says, and fill in its results.
