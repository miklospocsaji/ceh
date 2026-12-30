# Design

## Context

`proposal.md` says why. What shapes the approach:

- **Where requests are made.** `GitHubForge` (`factory/forge/src/github-forge.ts`) makes every REST call through one Octokit instance, with an injectable `fetch`. Each call goes through `#call`, which only turns an error into a `ForgeError`. All its reads are `GET` requests, and none of its writes are.
- **What is retried today.** `tryRequest` in `github-app.ts` retries the token request and the bot user's lookup, 3 tries with waits of 2 s and 5 s (`add-work-item-resume`). It left the Forge's other calls alone, because a repeated comment or push could be done twice. That reason does not hold for reads.
- **How Octokit reports a network error.** `@octokit/request` 10.0.16 turns a rejected `fetch` into a `RequestError` with status 500, so by status alone it looks like GitHub's own 500.
- **How Octokit reports a cut-off answer.** It does not. It catches the error from reading the body and returns what it has, an empty string, with status 200. Its pagination turns that into an empty page. Run on 30 December 2026 against a local server that sends half an answer and closes the socket:

  | Call | Result today |
  | --- | --- |
  | `getIssue(1)` | `{ body: "", state: "open" }`, with no number or title |
  | `listComments(1)` | `[]` |
  | `findPullRequest("b")` | `undefined` |

- **The token.** A `before` hook asks the token provider for a token ahead of each request, outside `fetch`. The provider retries its own request.

## Goals / Non-Goals

**Goals:**

- One place decides about retries, so a read added later is covered without its author thinking of it.
- The waits of the two existing requests and of the reads stay the same values, from one definition.

**Non-Goals:**

- Retrying above the request: in the handlers, or in the state machine.
- Surviving a GitHub outage. With 3 tries the waits add up to 7 s, which covers a dropped connection. A longer outage still escalates, and `/resume` continues.

## Decisions

### 1. Retry in the `fetch` that Octokit gets

`GitHubForge` wraps its `fetch` (the injected or the global one) in `retryingReads(fetch, sleep)` and hands that to Octokit. The wrapper sends a request once unless its method is `GET`. For a `GET` it retries when the inner `fetch` rejects, when the body cannot be read to its end, or when the status is 500 or higher. After the third try it returns the last 5xx answer as it is, or throws the last network error (decision 3).

Why here:

- Reads and writes are told apart by the method, so there is no list of methods to keep.
- Each page of a paged listing is its own request, so only the failed page is repeated.
- The token hook runs outside it, so a token request that already failed 3 times is not multiplied to 9.
- It is the only layer that sees a cut-off body as an error (decision 2).

All tries of one request carry the same token. It is valid for at least 5 more minutes when the request starts, which covers the waits; a 401 is final anyway.

Alternatives:

- *A `#read` beside `#call`.* It is explicit, but each new method must choose correctly, a listing starts again from its first page, and it cannot see a cut-off body.
- *`@octokit/plugin-retry`.* A new dependency that also retries writes unless told otherwise, and does not see a cut-off body.
- *A retry in the state machine for the states that wait for a token.* It would repeat a whole Review or Plan session because of one read, and would still accept a cut-off answer.

### 2. Read the whole body inside the wrapper

For a `GET`, the wrapper reads the body to its end and gives Octokit a new `Response` with those bytes and the same status, status text and headers. A drop in the middle is then an error of the request, like any other. Statuses that allow no body (204, 205, 304) get `null`.

The Forge's reads are small JSON documents that Octokit reads whole anyway, so this costs no extra memory that matters. The new `Response` has an empty `url`; Octokit's pagination follows the `link` header and uses `url` only for comparing commits, which the Forge does not do.

A write's cut-off answer stays as it is: the write was carried out, and calling it failed would invite a repeat.

### 3. The error after the last try

After 3 network errors the wrapper throws a plain `Error` with a message such as `other side closed (UND_ERR_SOCKET), tried 3 times`. Octokit takes that message over, and `#call` puts `GitHub: reading issue #72 failed: ` before it and scrubs the tokens, as today. The new error has no `cause`, since a fetch error may carry the request.

`fetch` puts the useful message in its error's cause (`other side closed`; the error itself says only `fetch failed`), so the wrapper uses the cause's message, as Octokit does today. The code follows the existing rule: only one that matches `^[A-Z][A-Z0-9_]*$`.

A last 5xx answer goes to Octokit unchanged, so the `ForgeError` keeps GitHub's status and message. It does not say how often it was tried, because the only way to add that would be to rewrite GitHub's answer.

### 4. One module for the shared parts

A new `factory/forge/src/retry.ts` holds the number of tries, the waits, `Sleep`, the default sleep, the plain-code rule and `retryingReads`. `github-app.ts` imports what `tryRequest` uses from there and behaves as before. `tryRequest` is not merged into the wrapper: the token request is a `POST` that is safe to repeat, and its error texts have scenarios of their own.

`GitHubForgeOptions` gets an optional `sleep`. `connectGitHub` in the worker passes its own `sleep` to both Forges it builds, so its tests do not wait.

### 5. Prove it on a real socket

The unit tests inject a `fetch`, which cannot show what Node's own `fetch` does with a closed socket. The tests for dropped and cut-off connections therefore run against a `node:http` server on `127.0.0.1`, with the injected sleep. They stay in `pnpm check`, as they need no network and take milliseconds.

No decision here needs an ADR: the approach extends the rule of `add-work-item-resume` within one module. The comment at the top of `github-app.ts`, which says the Forge's other calls are not retried, is corrected.

## Risks / Trade-offs

- [A dropped write still fails its state, and in a state that waits for a token it escalates] → Accepted here. Most of what a worker task asks of GitHub is reads, and `/resume` continues. If a run shows it, retry single writes after checking for their marker comment.
- [A read during an outage fails 7 s later, or more when each try has to time out] → The states' own timeouts are far longer, and the `command` task still logs the lost command.
- [A new read that is not a `GET`, such as a GraphQL query, is not retried] → There is none today. The comment on `retryingReads` says so.
- [Replacing the `Response` loses a property that a later Octokit needs] → Octokit is pinned exactly, and the paging test goes through the wrapper.

## Migration Plan

Merge, then deploy the stack with the owner's approval, with no execution running or paused. The change is only in the worker's image, so rolling back means deploying the previous commit. Nothing stored changes.

A dropped connection cannot be forced on the deployed stack. The proof is the tests on a real socket, and after the deploy one ordinary work item or `/status` that reads GitHub through the wrapper.
