# Proposal

## Why

On 30 December 2026 `vocab` issue #72 escalated right after its last task was built. Review's first read of the issue failed with `GitHub: reading issue #72 failed: other side closed`, and nothing tried it again. The work item then waited about four hours for the owner's `/resume`, although nothing was wrong with it. Any state that waits for a task token (such as Plan, Review or CheckQA) escalates the same way on one dropped connection, because the state machine does not retry those states.

A connection that drops later, in the middle of GitHub's answer, does more harm: the read succeeds with nothing in it. A check against a local server on the same day returned an issue without number or title, an empty list of comments, and no pull request for a branch. The factory uses such reads to decide whether it has already posted a comment or opened a pull request.

## What Changes

- **Reads are retried.** Every read the Forge makes through GitHub's REST API is tried up to 3 times, 2 s and then 5 s apart, after a dropped connection, another network error or a 5xx answer. This is the rule the installation token request and the bot user's lookup already follow. Any other answer, such as a 404, is final at once.
- **A cut-off answer counts as a dropped connection.** It is read again, and is never taken for an empty answer.
- **The error says more.** A read that fails on the network 3 times says so, and names the network error's code when it has one, such as `UND_ERR_SOCKET`.
- **Writes are still sent once.** A comment, review, branch, pull request or merge repeated after a dropped connection could be done twice.

Out of scope:

- Retrying writes, which would first have to check whether GitHub received them.
- Retrying git's own network commands: clone, fetch and push.
- Waiting out GitHub's rate limits (403 and 429).
- Retrying whole worker tasks in the states that wait for a task token. That would also repeat a role's session, and its cost.
- The escalation comment for those states, which says "its retries are used up" although there were none.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: new requirements that GitHub reads are retried, that a cut-off answer is never used, and that writes are sent once. No existing requirement changes.

## Impact

- `factory/forge`: `GitHubForge` and a new helper that it shares with the App's requests in `github-app.ts`. The `Forge` interface does not change.
- `factory/worker`: `github.ts` passes its injected wait on to the Forge, for tests.
- Local runs (`pnpm factory`) use the same Forge, so their reads are retried too.
- No new dependency, no change to the state machine, the ledger, the App's permissions or a target.
- It takes effect with the next deploy, which the owner approves.
