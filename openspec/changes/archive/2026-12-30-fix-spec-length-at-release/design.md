# Design

## Context

See `proposal.md` for why. This section holds what a new session needs to know, from 29 December 2026.

### What happened on `vocab` #69

The change is `add-restyle-the-app-s-frame-sign-in-and`, pull request #71.

| Time (CET) | What |
| --- | --- |
| 21:54 | The owner's `/approve` at acceptance; Archive commits `84a6f2f` on the accepted head `2082be4` |
| 21:55 to 21:59 | Merge waits for `check`, which fails (run 52611906192). All 539 tests pass; only `openspec validate --all --strict` fails, on `spec/trajectories`, `requirements[8]` |
| about 22:05 | With the owner's yes, a session replaces the archive commit by force-push: `ab1bb92`, same title, same parent, with the requirement reworded to 499 characters |
| 22:07 | `/resume` enters Release. Archive takes `ab1bb92` for its own commit and goes on |
| 22:11 | `check` passes, the factory merges #71 (`f6f7a0b`), and the production deploy starts |

- The requirement is "Web app lists and creates trajectories", MODIFIED, 408 characters before the change and 512 after it.
- The strict check had passed on every commit up to `2082be4`: at the proposal, on the pull request, and in the build's `spec` gate.
- Replacing the archive commit worked because `isArchiveCommit` looks only at the commit's title and its one parent. It skips Review and QA, so it was right only because nothing but one sentence of a spec changed. The factory's comments must not advise it.

### How OpenSpec 1.15.0 checks

- `MAX_REQUIREMENT_TEXT_LENGTH = 500` is a constant in `dist/core/validation/constants.js`. `openspec/config.yaml` can't change it.
- Too long is a WARNING, which fails only with `--strict`.
- `validate <change>` checks ADDED requirements. `dist/core/validation/validator.js` (about line 266) leaves MODIFIED ones alone on purpose, with a comment that says so. `validate --specs` checks every requirement of the main specs.
- `validate <change> --strict` also passes a delta that the archive would refuse, such as a MODIFIED requirement that the main spec does not have. It says so only as INFO ("Archive would refuse this delta").

### What was tried

On `openspec/` of `2082be4`, copied to an empty folder, with the factory's OpenSpec: `openspec archive <id> --yes`, then `openspec validate --specs --strict --json --no-interactive`.

| Case | `archive` | `validate --specs` |
| --- | --- | --- |
| The change as built | exit 0 | exit 1: `trajectories`, `requirements[8]`, too long |
| Without `design.md` and `tasks.md`, as at the proposal | exit 0 | the same |
| No delta specs, with `skip_specs: true` | exit 0 | exit 0 |
| MODIFIED header that the main spec does not have | exit 1, "MODIFIED failed for header … not found", no file changed | not needed |
| Another spec, which the change does not touch, is too long too | exit 0 | exit 1, and lists both specs |

Both commands together took about half a second. They need only the `openspec/` folder. An issue looks like this, without the requirement's name or length:

```json
{ "id": "trajectories", "type": "spec", "valid": false,
  "issues": [{ "level": "WARNING", "path": "requirements[8]", "message": "Requirement text is very long (>500 characters). …" }] }
```

### How the code works today

- **Proposal:** `factory/orchestrator/src/proposal.ts` runs the role in a loop of up to 3 attempts. The runner (`validateChange` in `factory/roles/src/runner.ts`) runs `validate <id> --strict --json` and throws `AttemptFailed("invalid-change", <report>)`. After it, `proposal.ts` has its own check, `capabilityMismatch`, which fails the attempt with evidence. A `/revise` runs the same loop.
- **Evidence in comments:** `renderEvidence` (`evidence.ts`) shows an OpenSpec JSON report as a list, and anything else fenced as it is.
- **Archive:** `archive.ts`. `archiveIn` archives and commits in a worktree, and returns a `Refusal` or nothing; `archive` and `archiveFollowUp` both use it, then push. `refusedBody` tells the owner to fix the change folder and `/resume`, which is right there, since nothing was pushed.
- **Merge:** `merge.ts`. Two escalations advise "push a fix … and reply `/resume`, which reviews the new head": `checkBody` (a failed check, or 60 minutes passed) and the one for a head that is not the archive commit. Both can only happen after the archive.
- **`/resume` in `releasing`:** Adopt (`intake.ts`, `resumeTarget`) enters Release if the head is the accepted commit or its archive commit, and otherwise Review (`ownerPushedAfterAcceptance` in `release-pull-request.ts`).
- **Why Review is a dead end then:** the reviewer is pointed at `openspec/changes/<id>/`, which is gone. After an approval, `startQa` (`qa-run.ts`) runs `git show <head>:openspec/changes/<id>/proposal.md` and throws. Archive would fail too, with "Change … not found". This is read from the code; no run has shown it.
- **The `/resume` reply** comes from `decideResume` in `commands/handle.ts`, which calls `resumeTarget` without `pushedAfterAcceptance`. That function is wired only in `runAdopt` (`factory/worker/src/worker.ts`), with a fresh clone.

## Goals / Non-Goals

**Goals:**
- No accepted change fails its release on something its proposal already showed.
- The owner never sees a length problem that the author can fix by itself.
- Every way forward that a comment names works.

**Non-Goals:** those under "Out of scope" in the proposal.

## Decisions

1. **Keep the limit of 500 and write within it.** The owner decided this on 29 December, against a `pnpm` patch of OpenSpec: a patch would be needed in `ceh` and in every target, with the same value, and again at each upgrade. It would not have prevented #69's failure either, since a MODIFIED requirement would still be checked only after the archive.

2. **A check in code, and the prompt as well.** Models count characters poorly, so the prompt alone makes the failure rarer but doesn't rule it out. The check alone would cost an attempt each time.

3. **The check archives for real, in a copy.** A new module, `factory/orchestrator/src/archived-specs.ts`:

   ```ts
   /** The problems of the specs as they are once the change is archived; undefined if there are none. */
   export function archivedSpecProblems(input: { worktree: string; changeId: string; openspec?: string }): Promise<string | undefined>
   ```

   - It copies the worktree's `openspec/` to a new temporary folder, runs the two commands above there with the factory's pinned OpenSpec, and always removes the folder. The worktree is never changed.
   - If `archive` exits non-zero, the problem is the end of its output.
   - Otherwise it reports the issues of the specs the change has deltas for. Another spec's problem is not the author's to fix, and decision 5 catches it.
   - A too-long requirement is reported with its capability, name, length and the limit, such as: ``trajectories: "Web app lists and creates trajectories" has 512 characters, and at most 500 are allowed.`` The name is the n-th `### Requirement:` header of the merged spec, for `requirements[n]`. The length is that of the text between the header and the first scenario, trimmed. Counted that way, #69's requirement had 512.
   - Any other issue is reported with OpenSpec's path and message.

   Alternatives: only counting the characters of MODIFIED requirements is less code, but misses what else strict mode or the archive refuses, and copies OpenSpec's rules. Checking in the runner (`validateChange`) would also run for the architect and the planner, which can't write specs.

4. **It runs in `proposal.ts`, beside `capabilityMismatch`,** so it covers first proposals, revisions and local runs. A failure closes the attempt as `invalid-change`, and its text is the next attempt's evidence. The limit stays at 3 attempts.

5. **Archive checks before its push.** `archiveIn` runs `validate --specs --strict --json` in its worktree after `openspec archive`, before the commit. On failure it resets the worktree, as it does when `openspec archive` fails, and returns a `Refusal`. This catches what the proposal's check can't: the owner's own edits on the branch, and a default branch that changed since. It reports every failing spec, since the target's check would fail on each. The follow-up pull request after a merge by hand goes through the same function.

   The rule of the archive stays the target's: a target that checks its specs without `--strict` would be stricter here than its own check. Today's only target uses `--strict`, and the factory already requires it of each change.

6. **After the archive, a fix starts by dropping the archive commit.** Merge's comments, three of them with the refused merge below, name two ways:
   - **The check only needs another run,** such as after a flaky test: run it again on GitHub, then `/resume`. The head is still the archive commit, so Release goes on. This works today.
   - **Something must change:** reset the branch to the accepted commit, commit the fix there, force-push with a lease, then `/resume`. The change has its active folder again, and the new head is reviewed, deployed, tested, accepted and archived as usual. The comment gives the commands with the branch and the commit filled in:

     ```
     git fetch origin && git switch -C <branch> <accepted commit>
     # make the fix and commit it
     git push --force-with-lease=<branch>:<current head> origin <branch>
     ```

   A merge by hand stays possible and is named as today.

   Two cases were added with the owner on 29 December 2026, during the build:
   - **GitHub refuses the merge** (a conflict or a protection rule). Its comment advised resolving it on the branch, which puts a commit on top of the archive commit, and decision 7 would refuse the `/resume`. It now names the same two ways: `/resume` alone if nothing on the branch has to change, and otherwise the commands, with `git merge origin/<default branch>` as the fix.
   - **The follow-up pull request** after a merge by hand has no accepted commit to reset to, and a commit pushed to its branch only escalates again. Its comments say to fix the default branch, close the follow-up and `/resume`: Archive then opens a new one from the new head, as the code already did. A follow-up merged by hand needs a `/resume` too, since its close is ignored (`commands/pull-request.ts`).

   Alternatives: Adopt could revert the archive commit by itself. A fix pushed on top of it may have changed the main specs or the archived copy, and the revert would then conflict or lose it. Letting Review and QA read the archived folder would touch every reader of the change folder, and Archive would still have nothing to archive.

7. **`/resume` on such a branch is refused, not started.** In `decideResume`, for a work item stopped in `releasing` with an unmerged pull request: if the head is neither the accepted commit nor its archive commit, and the head's tree has no `openspec/changes/<id>/`, no execution starts and the reply gives decision 6's second way. Without it, a Review session and a test deploy run before QA fails. The command task needs a clone for this, only in this case; pass the function in from the worker, as `runAdopt` does with `pushedAfterAcceptance`. A head that still has the active folder enters Review as today.

8. **The prompt.** In `factory/roles/proposal-author.md`, the line that starts "An ADDED requirement's text" becomes a rule for ADDED and MODIFIED requirements: at most 500 characters between the header and the first scenario, aim for 400 or fewer. If a MODIFIED one would get longer, move details into its scenarios, or split it: keep the header for one part and add the rest as an ADDED requirement. Item 6 of "How to work" says that the runner also checks the specs as they will be once archived.

9. **`ceh`'s own changes:** `openspec/config.yaml` gets the same rule under `rules.specs`. `ceh` is not a target, so nothing in the factory checks its changes; its owner meets the limit there too.

**ADR:** an amendment to ADR 0020 for decisions 5 to 7.

## Risks / Trade-offs

- **A shorter requirement can lose meaning** when the author squeezes it. The prompt says to move details into scenarios, and the owner still approves the proposal.
- **More proposal attempts may fail.** Each costs one session, against a failed release after everything else is paid for. The evidence names the requirement and its length, so one retry should do.
- **Archive's refusal still comes late,** after acceptance, and its fix goes through Review and QA again. It should be rare, since the proposal's check comes first.
- **The copy of `openspec/`** includes the archive folder and grows with it. For `vocab` it is small, and the check took half a second.

## Migration Plan

- **Base:** this branch starts from `fix-red-gate-built-scenarios` (`6a6d067`), not from `master`. That change is deployed, but its pull request, `ceh` #16, was still open when this was written. A deploy from a branch without it would remove it from the cloud. Merge #16 first, then merge `master` into this branch.
- **Deploy** only with the owner's yes and with no execution running or paused: `vocab` #69's `issue-69-resume-8199886626` was deploying to production when this was written, so check that it has ended.
- **Until the deploy,** any `vocab` issue with a MODIFIED requirement over 500 characters fails at its release. When reviewing a proposal, check its MODIFIED requirements by hand (`tasks.md`, "Checking a change by hand").
- **Work in progress:** a proposal that is already approved is not checked again before Archive, which now refuses it before the push.
- **Rollback:** deploy the previous commit. No data changes.
- **Next change:** `ceh-utils/20261228-next-steps.md` (capabilities without lists, owner steps) edits the same prompt, in "How to work", item 2. The two don't conflict, but ship one after the other.

## Proof run

The next `vocab` issue after the deploy whose proposal modifies a requirement. To follow:
- The proposal's attempts: if one failed as `invalid-change`, its evidence names the requirement and its length, and the next one passes.
- Every requirement of the change has at most 500 characters.
- The release: Archive's check passes, and `check` passes on the archive commit.

If no attempt fails, the check itself is proven only by tests; say so. Merge's new comments and the refused `/resume` need a failed release, so expect them to stay proven by tests too.

Results, from `vocab` issue #72 (pull request #73, change `add-split-the-trajectory-page-into`), started on 29 December 2026 at 23:06, after the deploy:
- **The proposal:** the first proposal and the one after a `/revise` each passed on their first attempt.
- **The requirements:** 3 ADDED and 6 MODIFIED, all within 500 characters; the MODIFIED ones have 213 to 487. "Web app lists and creates trajectories", which failed #69, has 487. Eight of the nine have more than the 400 the prompt aims for.
- **The release:** Archive's check passed and it pushed `939cdd1`; `check` passed on that commit, and the factory merged #73 on 30 December 2026 at 10:59. The production deploy was still running when this was written.

**Not shown,** so proven only by tests: a failed archived check, at the proposal or in Archive; Merge's new comments; and the refused `/resume`.
