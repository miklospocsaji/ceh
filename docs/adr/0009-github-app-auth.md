# 0009 GitHub App auth

Status: accepted (2026-11-02; owner decisions of 2026-11-02); amended 2026-11-13 (pull requests), 2026-11-20 (owner commands) and 2026-12-06 (the App force-pushes `test`)

## Context

M1 acted on GitHub with the owner's `gh` token, so its work looked like the owner's. From M2 the factory runs unattended in AWS and needs its own identity, with credentials that are short-lived and scoped (brief, section 5). GitHub also needs a way to tell the factory about labels and comments, and the factory must be able to trust those calls.

## Decision

- The factory is the GitHub App `vocab-factory` (App id `5586098`, installation id `177972181`), owned by the owner's account and installed on this repository only. These ids are not secret; they live in `infra/cdk.json`.
- Permissions: Contents read and write, Issues read and write, Metadata read. Events: Issues, Issue comment. Pull request permissions join in M3.
- Each worker task holds the App's private key and mints its own installation tokens:
  - a JWT signed with `node:crypto`, valid for under 10 minutes
  - a token requested for this repository only, with exactly the permissions above
  - refreshed when under five minutes from expiry; tokens last an hour
- The local CLI keeps using the owner's `gh auth token`.
- Commits are authored and committed by the App's bot user, `vocab-factory[bot]`.
- Secrets live in Parameter Store as SecureStrings, written by the owner with the AWS CLI: `/factory/github-app-private-key` and `/factory/github-webhook-secret`. ECS injects the key into the worker. Only the webhook Lambda reads the webhook secret.
- Tokens and keys never appear in logs, errors, command lines, remote URLs or git config. Pushes use the credential helper from M1.
- Every webhook delivery is checked against `X-Hub-Signature-256` in constant time, before anything else.
- Only `miklospocsaji` may `/approve`. The Lambda compares `comment.user.login` with the login in `infra/cdk.json`, and ignores comments on pull requests.

## Alternatives

- **A broker Lambda that alone holds the key:** the worker would never see the private key. Rejected with the simplified M2 design (owner decision, 2026-11-02): it adds a Lambda and a network hop, and the role session is already kept from the key by the environment allowlist and the read guard.
- **`@octokit/auth-app`:** less code to write, but a larger dependency tree for about 30 lines of signing.
- **The owner's personal access token in the cloud:** long-lived, broad, and attributes the factory's work to the owner.

## Consequences

- If a worker task were compromised beyond the role's boundaries, the private key would be exposed. That would let an attacker act on this repository's contents and issues until the key is rotated. To rotate: generate a new key in the App's settings, overwrite the parameter, delete the old key.
- A leaked installation token is limited to this repository and expires within an hour.
- The factory's commits and comments are visibly its own.
- A pull request's `/approve` does nothing until M3 extends the command.

## Amendment 2026-11-13: the App opens pull requests

M3 (add-build-loop) ends a work item with a pull request from its change branch to `master`, opened by the factory:
- **Permissions:** Pull requests read and write, added to Contents read and write, Issues read and write and Metadata read. The owner enables it in the App's settings and accepts the new permission on the installation. Until then, the installation token request fails, since it asks for a permission the installation lacks.
- **Each installation token** is requested with exactly `contents: write`, `issues: write`, `pull_requests: write` and `metadata: read`, still for this repository only.
- **The Forge** gains `openPullRequest` (`POST /repos/{owner}/{repo}/pulls`) and `findPullRequest` (`GET …/pulls?head=<owner>:<branch>&state=open`). `open-pr` reuses an open pull request, so a repeated state opens no second one. The pull request is the App's: its author is `vocab-factory[bot]`.
- **The factory never merges.** The owner reviews and merges. The PR's CI run of `pnpm check` is the independent check (ADR 0011).
- **`/approve` on a pull request still does nothing.** The webhook ignores comments on pull requests, as before.

Consequences:
- A leaked installation token or private key can now also open, comment on and merge pull requests on this repository. Contents write already allowed pushing to any branch, `master` included.
- Branch protection on `master` stops both (owner, 2026-11-13). Every change reaches `master` through a pull request whose `check` job (`pnpm check` in CI, from GitHub Actions only) is green. No one may push to `master` directly, force-push or delete it, and the rule binds admins too. It requires no approving review: the owner is the only human collaborator and cannot approve their own pull requests.
- So a leaked credential or a factory bug can still change the change branches, and can open and merge a pull request whose CI is green. It can no longer write to `master` past CI. The factory itself never merges.

## Amendment 2026-11-20: owner commands read issue comments by id

M3.5 (add-owner-commands, ADR 0015) answers every owner command, not only `/approve`:
- **The webhook** still checks `X-Hub-Signature-256` first. For `issue_comment.created` on an issue of the target, whose first line is a command and whose `comment.user.login` is the target's owner, it starts one `command` worker task with the comment's id only. The owner is the target's `owner` (ADR 0014), no longer a login in `infra/cdk.json`.
- **The Forge** gains `getComment(id)` (`GET /repos/{owner}/{repo}/issues/comments/{id}`), so the `command` task reads the comment itself, checks its author and issue again, and never trusts text passed through the webhook.
- **No new permission or event.** Reading an issue comment needs Issues read, which the App has (Issues read and write). The App was already subscribed to Issue comment events (confirmed in the App's settings on 2026-11-15).
- **Comments on pull requests still do nothing.** They belong to M4's reviewer.

Consequences:
- The bot now replies to each of the owner's commands, and only to the owner's: a non-owner can still not make it post.

## Amendment 2026-12-06: the App force-pushes the target's `test` branch (add-test-deploy)

Before each test deploy the worker sets the target's `test` branch to the default branch plus the reviewed change, and force-pushes it (ADR 0018).

- **The Forge** gains `pushCommit({ worktree, commit, branch })`: a push of the refspec `+<commit>:refs/heads/<branch>`, through the same credential helper as every push. The `+` forces that one ref and no other; there is no `--force`, and no other method of the Forge forces. It refuses, running no git, a branch that is not a plain branch name (a refspec, a glob, `..`) and a commit that is not a full sha. `FakeForge` also refuses the default branch.
- **Only PrepareTest calls it, and only with the target's `test` branch**, which the target loader refuses to be the default branch (ADR 0014).
- **No new permission.** Contents write already allowed pushing any branch.
- **`vocab`'s `test` ruleset** forbids updates, force pushes and deletion. The owner added the `ceh-app` App to its bypass list (6 December 2026, add-test-deploy task 1.1): a push and a forced push to `test` with an installation token succeeded, and a push to `master` was still refused.

Consequences:
- A leaked installation token or private key can now also rewrite `test`, as the App bypasses its ruleset. It could already push any change branch. `master` stays protected as before.
- `test`'s history is not kept: every deploy replaces it with the default branch plus one merge commit.

## Amendment 2026-12-11: the App reads checks, merges, and hears of closed pull requests (add-acceptance-release)

Release merges an accepted change once the target's checks pass, and a pull request closed by the owner rejects or releases its work item (ADR 0020).

- **Two new permissions:** the installation token also asks for `checks: read` and `statuses: read`, so the merge can read the check runs and commit statuses of a private target's pull request head. The owner granted both to `ceh-app` and accepted them on `vocab`'s installation (add-acceptance-release task 1.1, 11 December 2026). `vocab` is public, so a token that does not ask for them reads both as well; the token asks anyway.
- **One new event:** the App subscribes to `pull_request`. The webhook routes `pull_request.closed` to the `command` task, which reads the pull request from the forge, never from the delivery, and acts only on a work item's change branch or its `archive-` branch.
- **The Forge** gains:
  - `getPullRequest(number)`: its state, whether it is merged, the merge commit, the head commit and branch, and the base
  - `updatePullRequest(number, { body })`: the body only, rewritten as the work item stands
  - `mergePullRequest(number, { sha, title })`: always a merge commit, and GitHub refuses it (409) unless the head is still `sha`. A conflict or a protection rule is refused (405) with GitHub's message
  - `commitChecks(sha)`: every check run (`filter=all`, newest first) and every commit status (newest first). `checkVerdict` picks a named check's newest run and newest status; with both, both must succeed. The combined status is never read: it is `pending` for a commit with no statuses (task 1.1)
- **No `administration: read`.** The checks a merge waits for are listed in the target (`merge.checks`, ADR 0014), not read from branch protection. GitHub's protection still refuses a merge the list misses, which escalates with its message.
- **Contents write already allowed the merge.** The App does not bypass `master`'s protection: it merges through the pull request, which needs the required check `check` to pass, as the owner's merge does.

Consequences:
- A leaked installation token can now also merge a pull request whose required checks passed, as the owner can. It cannot merge past branch protection.
