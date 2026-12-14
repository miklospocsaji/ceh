# Design

## Context

The source is `docs/m4-review-preview-qa-release.md`: sections 2, 4, 8 to 11 and row 2 of section 12. `add-reviewer` is built but not archived, so the main specs don't hold its deltas yet. The MODIFIED requirements here start from its text, and it must be archived first.

Checked on 3 December 2026:

- **`vocab`:** `master` has `add-app-foundations`. `pnpm infra:synth --env test --out <dir>` needs no credentials and gives one stack, `VocabApp-test`, as a 23 MB assembly with file assets only and no links. `https://api.test.vocab.logtion.app/health` answers `{ status, database, commit }`, and 500 on the first call while the database wakes.
- **`vocab`'s account:** the CDK deploy and file-publishing roles in eu-central-1 trust the factory's account.
- **`vocab`'s `test` ruleset** forbids updates, force pushes and deletion. Its only bypass actor is the repository admin role, so `ceh-app` can't push `test` yet.
- **`aws-cdk` 2.1147.0:**
  - It runs an asset's `source.executable` as a shell command. So the M4 doc's "deploying an assembly executes nothing from it" holds only if the assembly is checked first.
  - `cdk deploy` doesn't wait for an app stack that still has an operation in progress.

## Goals / Non-Goals

**Goals:**
- Agent-written infrastructure code never runs where a credential is.
- The lock can't be lost for good: whatever stops a work item, `test` is freed, or the owner can free it with `/abort`.
- Change 3 can put QA after CheckTest, and change 4 can reuse synth and deploy for production.

**Non-Goals:**
- Checking what a template declares (M4.5).
- Cleaning up the environment between work items.

## Flow

```
ReviewExit ─0─▶ OpenPullRequest ─0─▶ AcquireTest   worker, waitForTaskToken, no timeout
                                         │
                                         ▼
                  ┌──────────────▶ PrepareTest     worker: reset, merge, push `test` ── 3 ─▶ Escalated
                  │                      ▼
                  │                 SynthTest      synth task
                  │                      ▼
                  │                 DeployTest     deployer task
                  │                      ▼
              WaitDeploy ◀── 22 ── CheckTest       worker: outcomes, smoke ── 3 ─▶ Escalated
                (60 s)                   │ 0
                                         ▼
                                       Done        work item `pr-open`, holding `test`
```

Work item states: `reviewing` → `pr-open` → `awaiting-test` → `deploying-test` → `pr-open`.

OpenPullRequest still sets `pr-open`, so local runs and executions on the old definition end as they do today. Whether a `pr-open` work item is deployed is read from the lock, not from its state. Change 4's `awaiting-acceptance` will replace the second `pr-open`.

## Decisions

### Settled with the owner, 3 December 2026

1. **A deployed work item keeps `test` until its issue closes.** Merging closes the issue (`Closes #n`), and the webhook already handles `issues.closed`. `/abort` frees it too, for a pull request closed unmerged.
   - Rejected: freeing `test` right after the smoke check, since the owner could never try the change. Also rejected: the `pull_request.closed` event now, which is change 4's.
2. **Freeing `test` is only a lock release; there is no ReleaseTest.** The next deploy starts from the default branch anyway. The owner found a separate release execution overengineered.
   - Cost: an aborted change stays live on `test` until the next deploy.
   - After a merge, `test` already runs what the default branch now holds, unless something else was merged meanwhile.
3. **A failed deploy escalates; there are no deploy fix rounds.** Only `infra` is retried, once. A CloudFormation error names no plan task, and fix rounds can come later if deploys fail often.
4. **The deployer checks the assembly, including a list of allowed stacks.** Without it, an agent-written stack named `VocabApp-prod` would be deployed over production.

### The lock (`0009_environments.sql`)

```sql
CREATE TABLE environments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository text NOT NULL,
  name text NOT NULL,
  holder bigint REFERENCES work_items (id),
  held_since timestamptz,
  UNIQUE (repository, name),
  CHECK ((holder IS NULL) = (held_since IS NULL))
);
CREATE TABLE environment_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,  -- the order
  environment_id bigint NOT NULL REFERENCES environments (id),
  work_item_id bigint NOT NULL UNIQUE REFERENCES work_items (id),
  task_token text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
```

Two operations, each in one transaction that locks the environment's row:

- **`acquireTest`** adds the work item to the queue with its token, then hands over. A free `test` with an empty queue goes to it at once, through the same code. A work item that holds `test` already gets its new token answered.
- **`freeTest`** clears the holder if it is this work item, removes the work item from the queue, then hands over. For a work item that neither holds nor waits it does nothing, so every stop path can call it.

**Handing over:** while `test` is free, take the first in the queue, call `SendTaskSuccess`, and make it the holder. A token Step Functions no longer knows (`TaskDoesNotExist`, `TaskTimedOut`, `InvalidToken`) drops that entry and tries the next. Any other error leaves `test` free and the queue as it is, and is logged. The next acquire or free hands over again.

**Lock order:** always the work item's row, then the environment's. A handover changes only the queue and the holder, never the other work item's row, so two commands can't deadlock.

**Who calls `freeTest`:**

- `/abort` and a closed issue, in the `command` task, under the work item's lock
- escalations in PrepareTest and CheckTest, and the `escalate` task

Build and Review never hold `test`, so their escalations need nothing. If the `escalate` task itself crashes, the work item still holds `test`, and `/abort` applies to any holder.

A stopped worker can write for about 30 s (ADR 0016), and the next holder's first task takes about a minute to start. PrepareTest also checks that its work item is the holder right before it pushes.

### PrepareTest

1. Accept `awaiting-test` (becomes `deploying-test`) or `deploying-test` (a retry), and only the holder. Otherwise `NotApplicable`.
2. Fetch both branches. The change branch's head must be the commit in the latest approving review's `commit.txt` (`reviewedHead`, as in OpenPullRequest). Otherwise escalate. The owner may push while the work item waits, and `vocab`'s ADR 0006 relies on a review before every test deploy.
3. In a detached worktree at the default branch's head, `git merge --no-ff <reviewed sha>` as the App's bot. On a conflict, list the unmerged paths, abort the merge and escalate.
4. Open the deploy attempt, or reuse an open one after a crash. Write `input.json`, then `next.json`, and force-push to `test`.

`Forge.pushCommit({ worktree, commit, branch })` force-pushes one commit to one branch. The handler passes only the target's `test` branch, which the loader guarantees isn't the default branch. No other method forces.

A retried deploy makes a new merge commit, so `vocab` rebuilds its database every time.

### Files of a deploy

They live under their own prefix, so a build task, which may write all of `work-items/*`, can't forge an assembly.

| Key under `deploys/<change-id>/` | Written by | Read by |
| --- | --- | --- |
| `next.json` (the number `n` of the current deploy) | worker | synth, deployer |
| `<n>/input.json` (target, commit, clone URL) | worker | synth, deployer |
| `<n>/synth/assembly.tar.gz`, `<n>/synth/outcome.json` | synth | deployer, worker |
| `<n>/deploy/outcome.json` | deployer | worker |

- Synth may put `deploys/*/synth/*` and get `deploys/*/next.json` and `deploys/*/input.json`.
- The deployer may get `deploys/*` and put `deploys/*/deploy/*`.
- The worker may get and put `deploys/*`, and list that prefix.

`outcome.json` is `{ passed, reason?, log }`, where `log` is the last 16 KB of output. Both tasks exit 0 once it is written, as `factory-build` does. `ArtifactStore` gains `putFile` and `getFile` for the archive.

### The synth task

`factory-synth --change <id>` is an entry point in the target's build image. The task definition overrides the image's entry point.

- It refuses to start with any credential `factory-build` refuses, or a model credential.
- It clones at the input's commit with no token, runs the target's install, then the synth command with `{out}` as a folder outside the clone. The child environment is an allowlist without `AWS_*`.
- It packs the folder and uploads it.
- 2 vCPU and 8 GB, like a build, in the build security group, which the ledger doesn't admit. Timeout 30 minutes.

Agent code can still reach the task role through the ECS credential endpoint, as in ADR 0011. That role can only write synth outputs.

### The deployer task

`factory-deploy --change <id>` runs in a new Dockerfile stage, `deployer`, `FROM worker`, with `aws-cdk` installed at `infra`'s pinned version. A unit test compares the two versions.

1. **Read the input** and load the target from the image. Account, region and stacks come from there, never from the assembly.
2. **Unpack** the archive into an empty folder, after listing it: only regular files and folders, and no absolute or `..` path.
3. **Check the assembly** (`checkAssembly(dir, environment)`, a pure read of its JSON files):
   - artifact types only from the list `aws:cloudformation:stack`, `cdk:asset-manifest`, `cdk:tree`, `cdk:feature-flag-report`
   - no `missing` context
   - the stacks' names are exactly the listed ones, and each environment is `aws://<account>/<region>`
   - every file asset has a `source.path` inside the folder and no `executable`; there are no Docker images
   - template and manifest files are inside the folder

   An unknown artifact type is refused, so a CDK upgrade that adds one fails here and is allowed deliberately.
4. **Wait** for the listed stacks to have no operation in progress, up to 30 minutes, with `DescribeStacks` through the assumed deploy role.
5. **Run** `cdk deploy --app <dir> <stacks> --require-approval never --no-notices` in an empty working directory, so no `cdk.json` is read.

1 vCPU and 2 GB, in the build security group. Timeout 90 minutes. Its role has `sts:AssumeRole` on the two CDK roles only.

### CheckTest

1. Read both outcomes. A missing one, after the state machine's two crash retries, counts as `infra` without the classifier. Synth's failure decides before the deploy's. When synth failed, the deployer finds no assembly and writes a failed outcome.
2. If both passed, poll the smoke URL every 5 s for 2 minutes: a 10 s timeout per request, no redirects, and only the status and the `commit` field are used.
3. **Passed:** close the attempt with `{ commit }`, set `pr-open`, comment on the issue and the pull request, and exit 0.
4. **Failed:** close the attempt with `synth-failed`, `assembly-refused`, `deploy-failed`, `smoke-failed` or `no-outcome`.
   - A refused assembly escalates without the classifier.
   - Otherwise the classifier runs with a new overlay, `classify-deploy.md`.
   - `infra` exits 22 if no earlier deploy since `held_since` failed as `infra`. Everything else escalates, frees `test` and exits 3.

The worker never uses the stack's outputs. The M4 doc sketched `{ApiUrl}/health`, but outputs come from an agent-written template, and the worker holds the factory's secrets. `vocab`'s URLs are fixed, so `target.yaml` holds them.

One attempt per deploy replaces the doc's three (`synth`, `deploy`, `smoke`). Its role is `deploy`, and the failure reason names the step.

### Target config

```yaml
environments:
  account: "100159507559"
  region: eu-central-1
  test:
    branch: test
    synth: pnpm infra:synth --env test --out {out}
    stacks: [VocabApp-test]
    smoke: https://api.test.vocab.logtion.app/health
    web: https://test.vocab.logtion.app
```

It is required: the only target has one. `origins` and the QA settings come with change 3, and `prod` with change 4.

### Commands and resuming

- `RUNNING` (the busy reply) gains `deploying-test`. `awaiting-test` gets its own reply.
- `stopWorkItem` also calls `freeTest`. `/abort` applies to a running work item or to a holder.
- A closed issue of a `pr-open` holder frees `test` and leaves the state, so a merged work item isn't marked `aborted`.
- A work item merged by hand while it waits or deploys is stopped as `aborted`, since its issue closed. The comment says so.
- Adopt maps `awaiting-test`, `deploying-test` and a stopped `pr-open` to the entry `review`, with the work item `reviewing`.
  - After an abort, an approval of the current head is reused.
  - After an escalation, the reviewer runs once more, since an escalated resume restarts Review's attempts. The `/resume` text reaches that reviewer.
- A live `pr-open` work item still refuses `/resume`.

### Decisions that need an ADR

- **ADR 0018, deploying agent-written infrastructure** (new): synth without secrets, the deployer and its checks, the stack list, the separate prefix, the lock and its queue, no cleanup deploy, no deploy fix rounds.
- **Amendments:** 0002 (the new states), 0003 (the migration and the `deploys/` prefix), 0009 (the App pushes `test`), 0010 (the `deployer` stage), 0014 (`environments`), 0016 (resuming at and after the deploy).

## Risks / Trade-offs

- **[`test` and `prod` share an account]** A template inside `VocabApp-test` can still reach prod's resources. → Accepted in `vocab`'s ADR 0006; the review comes first, and M4.5 adds a template check.
- **[A GitHub App may not be allowed as a bypass actor on a user-owned repository's ruleset]** → Task 1.1 checks it before anything is built. If it isn't, the owner decides how `test` is protected.
- **[The deploy role may lack `DescribeStacks`]** The policy as read on 3 December did not show it. → Task 1.2 checks it. CloudFormation deploys need it, so it is probably granted elsewhere.
- **[The owner's fix outside the build roles' paths]** The reviewer treats such a path as a blocker (ADR 0017), so a deploy fix in `infra/src/base/` can't go on the change branch. → It goes to `master` by its own pull request. Then the owner merges `master` into the branch and replies `/resume`.
- **[A work item can hold `test` for days]** Nothing times out. → Waiting issues name the holder, and `/status` shows it.
- **[Logs on a public issue]** A CloudFormation error can name ARNs. → The log is cut to its last 4 KB, and neither task holds a secret to print.
- **[A failed deploy with nothing queued]** `test` stays on whatever CloudFormation rolled back to, with a rebuilt or half-migrated database. → The next deploy rebuilds it.

## Migration Plan

1. The owner adds `ceh-app` to the `test` ruleset's bypass list.
2. Deploy the stack with no execution running. An execution on the old definition still ends at `pr-open`, undeployed.
3. The migration only adds tables.
4. Rollback: redeploy the previous commit. The tables stay unused. A work item left in `awaiting-test` or `deploying-test` must be aborted first.

## Proof run (task 8.3, 6 December 2026)

Two throwaway `vocab` issues, both `small`, in `subscription` mode, on the stack deployed in task 8.1, with `test` serving `master` (`c3f8fd6`) from task 8.2. Times are UTC.

| | #42 "Say what the app is for on the home page" | #43 "List the books with no lookups" |
| --- | --- | --- |
| Executions | `issue-42-51c4e984-…` | `issue-43-151ccf06-…` (aborted), `issue-43-resume-7464276351` |
| Proposal approved | 18:52 | 20:01 |
| Pull request | #44, 19:09 | #45, 20:14 |
| AcquireTest | 19:09, `test` free: held at once | 20:15, waited behind #42 until 20:20 |
| Deployed | 19:15, `11333cb` | 20:30, `b4889ac` (after the abort and resume) |
| Estimated cost | $0.58 (proposal $0.23, plan $0.08, tests $0.16, code $0.05, review $0.06) | $0.56 (proposal $0.25, plan $0.08, tests $0.11, code $0.07, review $0.06) |

- **The first is live.** `https://test.vocab.logtion.app` served the new line and the health URL answered `11333cb`, a merge commit by `ceh-app[bot]` whose parents are `master` and the change's reviewed head `5c5f596`. One "Deployed … to `test`" comment each on #42 and #44.
- **The second waits.** #43 entered AcquireTest at 20:15 and stayed there; its one comment named #42 as the holder and how `test` is freed. `test` kept serving `11333cb`.
- **Closing the first hands `test` over.** The owner closed #42 (and #44, unmerged) at 20:20:06; #42 got one comment that `test` was freed and goes to #43, with nothing pushed or deployed. #43 left AcquireTest 24 s later. `test` then held `a5dc88b`: parents `master` and #43's reviewed head `829a787`, so `master` plus the second change only.
- **Abort during the deploy, then resume.** `/abort` at 20:21:05, while SynthTest ran: the execution was aborted at 20:21:42, the synth task stopped ("Aborted by the owner's comment 7464238287"), the work item `aborted` in `deploying-test`, and the reply said `test` was free. `/resume` at 20:23:07 started `issue-43-resume-7464276351`: Adopt entered at Review, which reused the approval of the unchanged head with no session, then AcquireTest took the free `test`, and the deploy passed at 20:30 with `b4889ac` (parents `master` and `829a787`, a new merge commit as designed). One comment each on #43 and #45.
- **Deploy timings:** PrepareTest about 1 minute, synth 1.5, deploy 1.5 to 2, smoke check under a minute: 5 to 6 minutes from AcquireTest to Done.
- **Found:** on the resumed execution, OpenPullRequest posted "The factory opened a pull request … #45" on #43 a second time, though #45 was already open. The pull request itself was not duplicated. Every resume that enters at Review now passes through OpenPullRequest, so this repeats on each one; left for a follow-up.
