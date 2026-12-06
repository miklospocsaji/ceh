# Tasks

This is M4, change 2 of 4 (`docs/m4-review-preview-qa-release.md`, section 12). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Unit tests run in `pnpm check`, after `pnpm db:up`, with `FakeForge`, fake AWS clients, local bare repositories and the real local ledger.
- Each task's tests are written first and fail for the right reason before its code is written.
- `pnpm check` is green after every task that writes code.
- Every deploy, AWS write and GitHub write is confirmed with the owner first.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests and are not listed below. The coverage run of task 7.3 checks them.

## 1. Check the assumptions first

- [x] 1.1 With the owner: add `ceh-app` as a bypass actor on `vocab`'s `test` ruleset, then force-push `test` to its current head plus an empty commit with an installation token, and back. Verify both pushes succeed, and that a push to `master` is still refused. Record the result here. If a GitHub App can't bypass the ruleset, stop and settle the protection with the owner.
  - Result (6 December 2026): the owner added the `ceh-app` App to the `test` ruleset's bypass list, so a GitHub App can bypass a ruleset on a user-owned repository. The pushes used an installation token minted with the worker's provider (`createInstallationTokenProvider`, the worker's four permissions, `vocab` only), as the only credential helper, and commits by `ceh-app[bot]` (user id 351697687).
    - An empty commit on top of `test` (`f15edbd..f1dc3c1`) was accepted, GitHub reporting "Bypassed rule violations: Cannot update this protected ref".
    - The forced push back (`f1dc3c1...f15edbd`) was accepted, bypassing "Cannot force-push to this branch" and "Cannot update this protected ref". `test` is at `f15edbd` again.
    - An empty commit fast-forwarding `master` was refused: `! [remote rejected] HEAD -> master (protected branch hook declined)`.
  - Found on the way: installation tokens are now about 390 characters (`ghs_…`), not 40. Nothing in the factory assumes a length.
- [x] 1.2 Check that the deploy role of account 100159507559 allows `cloudformation:DescribeStacks` (its policies, read-only), and that its trust policy accepts a role of the factory's account. Record the result here. If `DescribeStacks` is missing, stop and change `design.md`, "The deployer task", with the owner.
  - Result (6 December 2026, read-only, bootstrap version 32): the deploy role `cdk-hnb659fds-deploy-role-100159507559-eu-central-1` has `DescribeStacks` through its attached managed policy `AWSCloudFormationReadOnlyAccess` (`cloudformation:Describe*`, `Get*`, `List*` on `*`), not through its inline `default` policy, which is why the read of 3 December did not show it. The design stands.
  - Both the deploy role and the file-publishing role trust `arn:aws:iam::943081072466:root` for `sts:AssumeRole`, on the condition that no `sts:ExternalId` is passed, and for `sts:TagSession`. So the deployer must assume them without an external id. The file-publishing role may read and write only the assets bucket `cdk-hnb659fds-assets-100159507559-eu-central-1`.
  - The CloudFormation execution role (`AdministratorAccess`) trusts only `cloudformation.amazonaws.com`, as task 8.2 expects. The deploy role may pass only that role.
  - The account is also bootstrapped in us-east-1. `VocabApp-test` doesn't use it (task 1.3), so the deployer's role stays on the eu-central-1 roles.
- [x] 1.3 In `ceh-build-vocab:local`, with no credentials, clone `vocab`'s `master`, install, and run `pnpm infra:synth --env test --out <dir>`. Verify it succeeds, and record the time, the size and the artifact types in `manifest.json`. A missing tool goes into `targets/vocab/build.Dockerfile`.
  - Result (6 December 2026, `master` at `c3f8fd6`, image rebuilt the same day): it succeeded with the environment `factory-build` gives the target's commands (`toolEnv`: `PATH`, `HOME`, `TMPDIR`, `CI`, `GIT_TERMINAL_PROMPT`; no `AWS_*`, no `NODE_ENV`). `build.Dockerfile` needs no new tool.
  - Times: clone 2 s, install 20 s, synth 8 s. The Lambda bundles are built by `vocab`'s own esbuild, with no Docker.
  - Assembly: 24 MB, 22 regular files, no links or special files. `manifest.json` version 55.0.0, no `missing` context.
  - Artifacts: `aws:cloudformation:stack` `VocabApp-test` (`aws://100159507559/eu-central-1`), `cdk:asset-manifest` `VocabApp-test.assets`, `cdk:tree` `Tree`, `cdk:feature-flag-report` `aws-cdk-lib/feature-flag-report`: exactly the deployer's allowed types.
  - Assets: 10 file assets (packaging `zip` and `file`), none with an `executable`, no Docker images.
  - For task 3.3: the stack artifact has no `properties.stackName`, so `checkAssembly` must take the stack's name from the artifact id when that property is missing.

## 2. Target config and ledger

- [x] 2.1 Write failing tests, then `environments` in `TargetSchema` and `targets/vocab/target.yaml` (`design.md`, "Target config"), and amend ADR 0014. Verify `pnpm check` passes with the scenarios:
  - Target without a test environment is refused
  - vocab's test environment loads
  - Default branch as the test branch is refused
  - Smoke URL that is not https is refused
  - Synth command without an output folder is refused
- [x] 2.2 Write failing ledger tests, then `0009_environments.sql` and the queries for acquiring, freeing and reading the holder and the queue, and amend ADR 0003. Verify the tests cover the queue's order, a repeated acquire, and a free by a work item that neither holds nor waits.
- [x] 2.3 Write failing tests, then `acquireTest`, `freeTest` and the handover in `factory/orchestrator`, with a fake Step Functions client. Cover a handover that fails with a network error. Verify with the scenarios:
  - Two work items that arrive together do not both get test
  - Next work item deploys
  - Dead waiting execution is skipped

## 3. Synth and deployer entry points

- [x] 3.1 Write failing tests, then `putFile` and `getFile` in `FsStore` and `S3Store`, and the schemas of `next.json`, `input.json` and `outcome.json`. Verify a binary file survives a round trip in both stores.
- [x] 3.2 Write failing tests, then `factory-synth` (`design.md`, "The synth task"), on a local bare repository with a fake synth command. Cover a failing synth that still writes its outcome. Verify with the scenarios:
  - Synth refuses a credential in its environment
  - Assembly comes from the pushed commit
- [x] 3.3 Write failing tests, then `checkAssembly` and the safe unpacking (`design.md`, "The deployer task", steps 2 and 3). Use a trimmed copy of a real `vocab` assembly as the one that passes. Verify with the scenarios:
  - Asset command is refused
  - Asset outside the assembly is refused
  - Docker image asset is refused
  - Assembly with missing context is refused
  - Extra stack is refused
  - Stack for another region is refused
- [x] 3.4 Write failing tests, then `factory-deploy` with a fake `cdk` and fake STS and CloudFormation clients. Cover a missing assembly and a failed `cdk`, each with an outcome. Verify with the scenario Deploy after an abort waits for the stack.
- [x] 3.5 Add the `deployer` stage to the worker Dockerfile, a unit test that its `aws-cdk` version is `infra`'s, and a docker test, and amend ADR 0010. Verify `pnpm test:docker` passes with the scenario Deployer image has the pinned CDK CLI.

## 4. Worker states

- [x] 4.1 Write failing tests, then AcquireTest and its waiting comment, as `factory-worker acquire-test` with a task token. Verify with the scenarios:
  - Free test environment is taken at once
  - Second work item waits for test
  - Waiting work item names the holder
- [x] 4.2 Write failing tests, then `Forge.pushCommit` in `GitHubForge` and `FakeForge`, and amend ADR 0009. Verify that it forces only the branch it is given and that errors hold no token.
- [x] 4.3 Write failing tests, then PrepareTest (`design.md`, "PrepareTest"), on a local bare repository. Cover a repeat after a crash. Verify with the scenarios:
  - Test branch holds only the change
  - Work item without test pushes nothing
  - Head pushed while waiting is not deployed
  - Conflicting paths are named
- [x] 4.4 Write failing tests, then the classifier's deploy prompt and `overlays/classify-deploy.md`. Verify with the scenario Deploy log is data.
- [x] 4.5 Write failing tests, then CheckTest's smoke check and its success path, with an injected `fetch` and clock. Verify with the scenarios:
  - Smoke check passes once the new commit answers
  - Old commit fails the smoke check
  - Successful deploy is announced
- [x] 4.6 Write failing tests, then CheckTest's failure paths, and `freeTest` in the `escalate` task. Verify with the scenarios:
  - Infra failure deploys again after a wait
  - Second infra failure escalates
  - Failed deploy goes to the owner
  - Refused assembly is not deployed again
  - Escalation frees test
  - Failed and retried deploys are both recorded

## 5. Commands and resuming

- [x] 5.1 Write failing tests, then `/abort` and the closed issue with `freeTest`. Verify with the scenarios:
  - Abort during a deploy frees test
  - Abort with the pull request open frees test
  - Aborted waiting work item leaves the queue
  - Closing the issue while waiting for test leaves the queue
  - Merged pull request frees test
- [x] 5.2 Write failing tests, then the replies and `/status` in the new states. Verify with the scenarios:
  - Command while deploying gets the busy reply
  - Approve while waiting for test is answered
  - Status while waiting for test
  - Status while holding test
- [x] 5.3 Write failing tests, then Adopt's new entries, and amend ADR 0016. Cover an abort that reuses the approval of an unchanged head. Verify with the scenario Resume after a failed deploy reviews the fix.

## 6. State machine and stack

- [x] 6.1 Write failing tests, then the new states in `state-machine.ts`, its diagram, and exit code 22, and amend ADR 0002. Verify the tests cover every route of `design.md`, "Flow", the crash retries of both tasks and their timeouts, and that states pass only pointers.
- [x] 6.2 Write failing tests, then the synth and deployer task definitions, their roles, the worker's access to `deploys/*`, and the state machine's permission to run both. Verify with the infra scenarios:
  - Synth task holds no secrets
  - Deployer holds only the deploy roles

## 7. Documents and gates

- [x] 7.1 Write ADR 0018 (`design.md`, "Decisions that need an ADR"). Verify it records the four owner decisions with their alternatives.
- [x] 7.2 Update `docs/m4-review-preview-qa-release.md` (sections 2, 4, 8 to 14: no ReleaseTest, no deploy fix rounds, the assembly check, literal URLs), the brief (sections 3, 5, 7 and 8) and `CLAUDE.md`. Verify with `grep -rn ReleaseTest docs CLAUDE.md` that only the record of its removal is left.
- [x] 7.3 Run `pnpm gates coverage --change add-test-deploy --tests factory --tests infra`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.
  - Result (6 December 2026): the coverage gate passed ("Every scenario has a test", none missing). `pnpm check` passed: typecheck, lint, 81 test files with 1384 tests, and `openspec validate --all --strict` (6 items). `pnpm test:docker` passed: 3 files, 14 tests, the deployer image's pinned CDK CLI included.

## 8. In the cloud

- [x] 8.1 `pnpm infra:diff` with the owner, with no execution running. Verify it shows new images, two task definitions, their roles and the state machine, and no replacement of a stateful resource. Deploy once the owner confirms it.
- [x] 8.2 Write and run a cloud test (`pnpm test:cloud`) that starts the synth and deployer tasks on `vocab`'s `master`, once the owner confirms a deploy to `test`. Verify that `https://api.test.vocab.logtion.app/health` answers with that commit, and that the deployer task can't assume the account's CloudFormation execution role.
  - Result (6 December 2026, `factory/worker/test/test-deploy.cloud.test.ts`, owner's go-ahead in the session): 4 tests passed in 201 s. With no execution running and `test` serving `372adfe`, the probe change `probe-test-deploy-d441184a` deployed `master` at `c3f8fd6` without pushing `test`: the synth task fetched the commit by its id.
    - The synth and deployer tasks exited 0 with passed outcomes, and neither log nor outcome held a credential. CloudFormation updated `VocabApp-test` (`UPDATE_COMPLETE`, 18:43:10 UTC); `cdk deploy` took 16 s, 28 s in all.
    - The smoke URL answered 200 with `c3f8fd6`.
    - IAM's policy simulator: the deployer's task role is not allowed `sts:AssumeRole` on `cdk-hnb659fds-cfn-exec-role-100159507559-eu-central-1`, and is allowed it on the deploy and file-publishing roles. The execution role trusts only `cloudformation.amazonaws.com` besides (task 1.2).
- [x] 8.3 The proof, on two small `vocab` issues the owner files and labels. Record the executions, times and cost in `design.md`. Verify that:
  - the first is live on `test.vocab.logtion.app`, with one comment each on its issue and its pull request
  - the second waits, and its comment names the first
  - closing the first issue hands `test` to the second, and the `test` branch then holds `master` plus the second change only
  - an `/abort` during the second's deploy and a `/resume` end in a good deploy
  - Result (6 December 2026): all four held, on `vocab` issues #42 (pull request #44) and #43 (pull request #45); the executions, times and cost are in `design.md`, "Proof run". One finding: a resumed execution's OpenPullRequest comments "opened a pull request" again for the open one.

## Workflow follow-up

- The owner updates `vocab`'s ADR 0006, which says `test` goes back to `master` after each feature.
- Archive with M4's other changes when M4 exits, after `add-reviewer`, since the MODIFIED requirements here start from its text.
