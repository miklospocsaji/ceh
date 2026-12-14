# Proposal

## Why

After `add-qa-explorer`, a change that passes QA ends at `pr-open`, holding `test`, and nothing happens after that until the owner merges by hand. Nobody archives the change, so `openspec/specs/` on the default branch never learns about it, and production is deployed only when the owner does it. Today `vocab`'s production runs `c3f8fd6`, the auth merge of 4 December, while `master` also holds #47. This is M4's fourth and last change (`docs/m4-review-preview-qa-release.md`, sections 6, 7 and 14, and row 4 of section 12). M4's exit run needs it.

## What Changes

- **AwaitAcceptance after a clean QA run.** The work item becomes `awaiting-acceptance`, keeps `test`, and waits for the owner with a task token, as the approvals do. The issue and the pull request each get one comment with the test URL, the review summary, the QA verdict with a link to its report, the cost so far, and the commands that apply.
- **The owner's commands at acceptance:**
  - `/approve` releases the change.
  - `/revise <text>` is the owner's own QA feedback. A read-only reviewer session turns the comment into findings that name plan tasks. Those tasks are reopened and rebuilt with the findings and the owner's text, then Review, the test deploy and QA run again, and acceptance is asked again. It is never classified or escalated as a spec ambiguity. At most 5 revisions. Each one starts the review and QA round counts again.
  - `/question <text>` is answered by a read-only reviewer session about the change as built, with M3.5's limits.
- **Closing the pull request unmerged rejects** the work item, in any state: anything running stops, the work item is `rejected`, and `test` is freed. The webhook gains `pull_request.closed`.
- **A merged pull request is released, whatever state its work item is in** (owner, 11 December 2026). A merge at acceptance counts as `/approve`. A merge in any other state first stops what runs. A hand merge leaves the archive to a follow-up pull request, `archive-<change-id>`, which the factory opens and merges.
- **Release:**
  1. **Archive, on the branch.** The worker runs `openspec archive <id> --yes` on the accepted head and pushes `chore(<id>): archive the change`.
  2. **Merge, by the factory.** The worker waits for the checks the target names (`vocab`: `check`, its CI) on that commit, then merges with a merge commit. Red checks, or an owner push after the archive commit, escalate.
  3. **Deploy production.** The synth task synthesises the default branch's head for `prod` with no secret. The deployer checks the assembly against the target's `prod` stacks only (`VocabApp-prod`) and deploys it. The worker runs the smoke check against `api.vocab.logtion.app/health`. A failed production deploy escalates at once, with no retry; `/resume` deploys again.
  4. **Report.** One comment on the issue: released, the production URL, the commit and the final cost per role. The work item is `released`.
- **Releases are one at a time** (owner, 11 December 2026). The work item keeps `test` until it is released or stops, so its own merge no longer frees `test`. A hand-merged work item that does not hold `test` waits for it before Release, deploying nothing to `test`. So two production deploys never overlap or land out of order.
- **The factory deploys production; `vocab` changes nothing** (owner, 11 December 2026). `vocab`'s CI keeps checking and synthesising. Its ADR 0006 already says production is deployed from `master` by the deploy pipeline. The owner's `pnpm infra:deploy` stays for base stacks and emergencies.
- **Commands and resuming:**
  - `awaiting-acceptance` takes `/approve`, `/revise` and `/question`.
  - `releasing` is a running state.
  - `released` and `rejected` are final, and every command there is answered "done".
  - `/status` names the acceptance revisions and the release step.
  - A work item stopped at acceptance resumes at Review, then is deployed, QA'd and asked again. One stopped in `releasing` resumes in Release, where it stopped.
- **Follow-ups from `add-qa-explorer`'s proof run** (owner, 11 December 2026):
  - The pull request's body follows the work item. It is rewritten at every OpenPullRequest, at acceptance and at release, so its tasks, rounds and cost are never stale.
  - The issue gets "opened a pull request" once, when the pull request is created, not on every resume or fix round.
  - The reviewer marks a finding that asks for a test as `kind: test`, so the test author runs first in its fix round.
- **Target config:** `environments.prod` (synth, stacks, smoke and web URLs, with no branch, since it is always the default branch), and `merge.checks`, the checks a merge waits for.

Out of scope:
- auto-merge for `small` changes, the deterministic template check, the e2e gate, and the target provisioning its QA login (M4.5)
- why QA sessions report `num_turns` above `maxTurns` without stopping (`add-qa-explorer`'s proof run). Nothing breaks, and it is listed for M4.5
- rolling production back after a failed deploy. CloudFormation rolls the stack back, `master` keeps the change, and the owner decides
- a production lock of its own, apart from `test` (rejected for holding `test` through Release)
- acceptance and release in local runs (D7): `--until pr` is unchanged
- the retro role (M7)
- changes in `vocab`. Before the exit run, the owner deploys `master` to production by hand, so that the exit run's release carries only its own change

## Capabilities

### New Capabilities

### Modified Capabilities
- `orchestration`: AwaitAcceptance and its commands, the acceptance fix round, rejection by a closed pull request, releasing a merged pull request in any state, Release (archive, merge after the target's checks, production deploy, report), holding `test` through Release, the pull request's body kept current, the commands, `/status` and resuming in and after acceptance and release, and the webhook's `pull_request.closed`.
- `roles`: the target's `prod` environment and merge checks; the reviewer turning an owner's `/revise` into findings, answering `/question` at acceptance, and marking a finding that asks for a test as `kind: test`.

## Impact

- `factory/target`, `targets/vocab/target.yaml`: `environments.prod` and `merge.checks`.
- `factory/artifacts`: `environment` in the deploy's input; the revise mode of `code-review-result`.
- `factory/roles`: the reviewer's overlays for a revision and for a question at acceptance, and its prompt on `kind: test`.
- `factory/ledger`: migration `0011_release.sql` (the approval kind `acceptance`, the outcomes `rejected` and `merged-by-hand`) and its queries.
- `factory/forge`: `getPullRequest`, `updatePullRequest`, `mergePullRequest` and `commitChecks`, in `GitHubForge` and `FakeForge`. The installation token also asks for `checks: read` and `statuses: read`.
- `factory/orchestrator`:
  - new handlers `await-acceptance`, `triage`, `archive`, `merge`, `prepare-prod` and `check-prod`
  - `command --pull-request <n>`, with the closed issue's handling of a merged pull request
  - OpenPullRequest's body and comment, `freeTest` on release, the state machine, `/status` and Adopt
- `factory/worker`: the synth and deployer entry points read the environment from the deploy's input.
- `infra`: the new states and exit code 24, and the webhook's `pull_request` events. No new task definition, image or IAM beyond the state machine's.
- Docs: a new ADR on acceptance and release; amendments to ADRs 0002, 0003, 0009, 0014, 0016, 0017 and 0018; the M4 doc, the brief and `CLAUDE.md`.
- **Needs the owner:**
  - `checks: read`, `statuses: read` and the `pull_request` event for `ceh-app`, accepted on `vocab`'s installation
  - a production deploy of `vocab`'s `master` by hand before the exit run
  - closing `vocab`'s leftover pull requests #40, #44 and #45
- Tagged `large`: two capabilities, the first merges and production deploys by the factory, and a new webhook event.
