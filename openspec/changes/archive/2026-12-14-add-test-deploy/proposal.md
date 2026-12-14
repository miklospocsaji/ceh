# Proposal

## Why

After `add-reviewer`, a work item ends at a reviewed pull request, and nothing has run the app. The owner must deploy a branch by hand to try it, and QA (change 3) has nothing to test. This is M4's second change (`docs/m4-review-preview-qa-release.md`, section 12, row 2): the factory deploys each approved change to the target's `test` environment, in the target's own AWS account.

## What Changes

- **One work item in `test` at a time.** Once its pull request is open, a work item takes `test` or waits in a first-come queue. Waiting costs nothing. The issue gets a comment naming the holder.
- **Test deploy**, in four steps:
  - The worker resets the `test` branch to the default branch, merges the reviewed head of the change branch, and force-pushes `test`. A conflict escalates, and so does a head that Review did not approve.
  - A **synth task** runs the target's synth command in the target's build image, with no secrets.
  - A **deployer task** checks the resulting cloud assembly, then deploys it with ceh's pinned CDK CLI and the target account's CDK roles. It runs nothing from the repository.
  - The worker runs the **smoke check**: the target's health URL must answer 200 with the deployed commit within 2 minutes.
- **Deploy guards.** The deployer refuses an assembly that holds a command to run, a Docker image, a file outside the assembly, missing context, an artifact type it does not know, or any stack, account or region that `target.yaml` does not name.
- **The work item keeps `test` until its issue closes.** After a good deploy the execution ends, the work item is `pr-open`, and the issue gets the test URL. Merging the pull request closes the issue, which frees `test`. `/abort` frees it too.
- **Failures.**
  - A failure labelled `infra` is retried once after a wait.
  - Anything else escalates with the log and frees `test`. There are no deploy fix rounds.
  - `/resume` goes through Review again, then queues for `test`.
- **Freeing `test` deploys nothing.** The environment keeps running the last change until the next deploy, which always starts from the default branch. There is no ReleaseTest state.
- **Target config:** `environments` in `target.yaml` names the account, the region and the `test` environment.
- **Commands** in the new states `awaiting-test` and `deploying-test`, and `/status` with who holds `test`.

This departs from the M4 doc in two places, both settled with the owner on 3 December 2026: there is no ReleaseTest (doc sections 2, 4 and 14), and a failed deploy never starts a fix round (doc section 4). The doc and the brief are updated with this change.

Out of scope:
- QA, its container, allowed origins and the QA login (change 3)
- acceptance, rejection by a closed pull request, the `pull_request` webhook event, release, archiving and production deploys (change 4)
- checks of what is inside a template, such as IAM trust or allowed resource types (M4.5)
- test deploys from local runs (D7); `--until pr` is unchanged
- a second target, and targets without a `test` environment
- changes in `vocab`, including its ADR 0006, which says `test` goes back to `master`

## Capabilities

### New Capabilities

### Modified Capabilities
- `orchestration`: the `test` environment and its queue, the test deploy and its guards, the smoke check, failed deploys, freeing `test`, resuming into it, and the commands and `/status` in the new states.
- `roles`: target configs name their test environment, and the failure classifier labels a failed deploy.

## Impact

- `factory/target`, `targets/vocab/target.yaml`: `environments`.
- `factory/ledger`: migration `0009_environments.sql` (the environments and their queue) and its queries.
- `factory/orchestrator`: the AcquireTest, PrepareTest and CheckTest handlers, the state machine, commands, `/status`, Adopt.
- `factory/forge`: a force-push of `test`.
- `factory/worker`: three worker states, the entry points `factory-synth` and `factory-deploy`, binary files in the artifact store, and a `deployer` stage in the Dockerfile.
- `factory/roles`: the classifier's deploy overlay.
- `infra`: two task definitions with their own roles, a `deploys/` prefix in the artifact bucket, and the state machine's permissions to run both.
- New dependencies: `aws-cdk` in the deployer image, at `infra`'s pinned version, and the AWS SDK's STS and CloudFormation clients.
- Docs: ADR 0018; amendments to ADRs 0002, 0003, 0009, 0010, 0014 and 0016; the M4 doc, the brief and `CLAUDE.md`.
- **Needs the owner:** `ceh-app` as a bypass actor on `vocab`'s `test` ruleset. Today only repository admins may push `test`.
- Tagged `large`: two capabilities, new infrastructure and cross-account deploy credentials.
