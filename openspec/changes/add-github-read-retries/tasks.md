# Tasks

How it is built:

- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy and GitHub write is confirmed with the owner first.

## 1. Retried reads

- [ ] 1.1 Move the number of tries, the waits, `Sleep`, the default sleep and the plain-code rule from `factory/forge/src/github-app.ts` to a new `factory/forge/src/retry.ts` (design, decision 4). Behaviour stays the same. Verify that `factory/forge/test/github-app.test.ts` passes unchanged and that `Sleep` is still exported from the package.
- [ ] 1.2 Write failing tests in a new `factory/forge/test/retry.test.ts`, then `retryingReads` in `retry.ts` and its use in `GitHubForge`, with the optional `sleep` (design, decisions 1 to 3 and 5). Dropped and cut-off connections come from a `node:http` server on `127.0.0.1`, the rest from the fake GitHub API. Give the existing tests in `github-forge.test.ts` that answer a read with 500 a sleep that does not wait. Verify with `pnpm exec vitest run factory/forge`. Scenarios:
  - Read is retried after a dropped connection
  - Read is retried after a server error
  - Read is not retried after a refusal
  - Only the failed page is read again
  - Cut-off answer is read again
  - Answers that stay cut off fail the read
  - Read that keeps failing names its error
  - Read that ends on a server error keeps its status
  - Dropped comment is not sent again
  - Merge is not sent again after a server error

  Also cover: a cause whose code is not a plain code is left out of the message, and a token request that fails 3 times is not repeated by the read that needed it.
- [ ] 1.3 Pass `sleep` from `connectGitHub` to both Forges in `factory/worker/src/github.ts`, with a failing test first in `factory/worker/test/github.test.ts`: the failed command's comment is read again after a dropped connection, using the injected sleep. Verify that the existing scenarios "Command that fails before its handler is answered" and "Command that cannot reach GitHub is logged" still pass without real waits.
- [ ] 1.4 Correct the comments at the top of `github-app.ts` and `github-forge.ts`: reads are retried, writes are sent once, and why. Verify by reading them against design decision 1.

## 2. Check and ship

- [ ] 2.1 Run `pnpm check` and `pnpm gates coverage --change add-github-read-retries --tests factory`. Verify that both pass.
- [ ] 2.2 With the owner's approval, and with no execution running or paused, run `pnpm infra:diff` and deploy. Verify that the diff shows only new images and task definition revisions.
- [ ] 2.3 After the deploy, follow the next `/status` or work item on `vocab`. Verify in the worker log that its GitHub reads succeed, and record the result in `design.md`.

## Workflow follow-up

- Archive the change once 2.3 is recorded.
