# Design

## Context

The source is `docs/m4-review-preview-qa-release.md`: sections 2, 5, 8 to 11, and row 3 of section 12, with decisions D4, D5, D6 and D9. `add-reviewer` and `add-test-deploy` are built and not archived, so the main specs don't hold their deltas yet. The MODIFIED requirements here start from their text, and both must be archived first, in that order.

What this change builds on:

- **CheckTest** ends a good deploy at Done, with the work item `pr-open` and holding `test`. QA goes between the two.
- **Fix rounds** (`review.ts`, `step.ts`): `reopenTasks` unticks tasks in one bot commit and sets `tasks.reopened_by` to the review attempt. Step reads that attempt's findings into the build input. Nothing in the ledger ties `reopened_by` to a reviewer attempt, so a QA attempt can reopen tasks too.
- **The lock** (`test-environment.ts`): `acquireTest` answers at once for a work item that already holds `test`, so a fix round that keeps `test` goes through AcquireTest and PrepareTest unchanged.
- **The runner** knows `runsIn: worker | build`, built-in tools only, and one read root besides the worktree (`inputDir`).
- **The artifact bucket** blocks all public access. Build tasks write `work-items/*`; synth and the deployer reach only `deploys/*`.

Checked on 6 December 2026:

- **`vocab` signs in through Cognito managed login**, at `vocab-test.auth.eu-central-1.amazoncognito.com` (`infra/src/app/auth.ts` on `master` at `c3f8fd6`). QA's origins must include that domain. The login page's own scripts come from `d2tpstq7myhvzo.cloudfront.net`, which the sign-in needs too (task 1.2).
- **`vocab`'s web app** (`app/web/src/auth.ts`) uses `oidc-client-ts` with the Cognito issuer (`https://cognito-idp.eu-central-1.amazonaws.com/<pool id>`) as its authority. The browser fetches the discovery document from there, so the issuer's origin is a QA origin too. Sign-in is the code flow through the managed login. The tokens are kept in the web origin's `localStorage`, and API calls send the access token as a bearer token. A browser whose `localStorage` holds them is signed in.
- **`vocab`'s auth work item is merged** (#34, #35), so QA signs in from the start. No QA user exists yet.
- **Playwright MCP 0.0.86's README:**
  - `--allowed-origins` "does not serve as a security boundary and does not affect redirects".
  - `file://` navigation is blocked unless `--allow-unrestricted-file-access` is given.
  - `secrets` only replaces matching text in the tool's answers. It is no input substitution, so a model that signs in must type the password itself.
  - `--isolated --storage-state <file>` starts an in-memory browser profile with given cookies and `localStorage`.

Not yet checked. Each is a task in group 1, before anything is built:

- Whether declared sign-in steps sign in to vocab's managed login, and whether the saved state makes the app signed in on both viewports.
- Whether one Agent SDK session can use two stdio MCP servers, and how their tools are named.
- Whether Chromium, launched by the server without its own sandbox, runs in a Fargate task with no added capabilities.

## Goals / Non-Goals

**Goals:**
- The browser runs agent-written JavaScript only where there's nothing to steal but the model credential and a test login.
- What QA reports is checked deterministically before it routes anything or reaches a public page.
- Change 4 can put AwaitAcceptance after a clean QA without touching the QA states.

**Non-Goals:**
- Deciding what a scenario means: QA tests the scenarios as written, and a scenario it can't check goes to the owner as `spec-ambiguity`.
- Comparing screenshots between runs or against a design (M5).
- Keeping QA's browser state between runs or viewports.

## Flow

```
CheckTest ─0─▶ QA          QA task (.sync): the qa-explorer session, 60 min timeout,
   │              │          crash retries 30 s and 90 s; its output under qa/<change-id>/<n>/
   │              ▼
   │          CheckQA      worker, waitForTaskToken (1 h): record, check, publish, route
   │              │
   │              ├─ 0  clean ────────────────────▶ Done          pr-open, holds test
   │              ├─ 23 retry ─────────────────────▶ QA            an attempt failed (< 3), or the first sign-in
   │              ├─ 14 bug: fix round ───────────▶ BuildTasks ─▶ Review ─▶ OpenPullRequest
   │              │                                  ─▶ AcquireTest (holder: at once) ─▶ PrepareTest …
   │              ├─ 22 infra, first in the round ─▶ WaitDeploy ─▶ PrepareTest …
   │              └─ 3  escalated (frees test) ───▶ Escalated
   └─22/3 as before
```

Work item states: `deploying-test` → `qa` → `pr-open`. A fix round goes `qa` → `build` → `reviewing` → `pr-open` → `awaiting-test` → `deploying-test` → `qa`.

## Decisions

### From the M4 doc

- **D4. QA in its own task**, with only the model credential and the QA login.
- **D5. Screenshots** at a public, unguessable path in the artifact bucket behind CloudFront, kept 180 days by the bucket's lifecycle rule.
- **D6. The QA login** is created by the owner on the target's test environment and kept in ceh's SSM.
- **D9. Limits:** `maxTurns: 60` and `maxBudgetUsd: 1.5` in `qa-explorer.yaml` only. The fallback, one session per viewport, waits for the exit run.

### Made here; the owner confirms them with the proposal

1. **QA follows a good deploy at once, and the deploy's own comment goes.** CheckTest no longer comments on success. It writes the first QA input and moves the work item to `qa`. The clean QA comment carries the web URL, the commit and how `test` is freed. So the owner gets one comment, when the change has been deployed and tested.
   - Rejected: a comment after the deploy and another after QA. QA follows within minutes.
2. **One session, two browser servers.** The session gets two stdio Playwright MCP servers, `desktop` and `mobile`, each with its own browser. Touch and the mobile user agent are set when the browser context is created, so one browser can't switch between viewports. Tools are named `mcp__desktop__browser_*` and `mcp__mobile__browser_*`.
   - Rejected: one session per viewport. That means twice the start-up and twice the prompt, for a 60-turn budget the doc sets per session. It stays the fallback (D9).
3. **The origins are enforced in three ways** (task 1.1, owner, 6 December 2026):
   - **The DNS rule is the boundary.** Chromium gets `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE <host>, …` for the origins' hosts. It blocked every HTTP case of task 1.1: navigations and redirects, subresources, `fetch`, dedicated and service workers, WebSockets, and IP literals in every form tried (dotted, IPv4-mapped IPv6, decimal), which Chromium maps through the same rules.
   - **WebRTC off the network.** ICE sends STUN and TURN/UDP packets to an IP address with no host resolution and no request interception, so both other layers let them through (task 1.1). Chromium gets `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`; with no proxy, no WebRTC traffic leaves the browser.
   - **The allowed origins**, the server's own filter, as defence in depth and for its clear refusal of a tool navigation. Alone it misses redirects, WebSockets and WebRTC, as its README says.

   `file:` URLs are refused by the servers for their tools and by Chromium for page scripts, whatever the other layers. Task 4.3 and the Fargate boundary check (task 9.2) test the three together.
   - Rejected: a proxy, which would be one more process in the container for the same effect.
4. **The QA task signs in; the model never does.** Before the session, `factory-qa` launches its own Chromium through Playwright, with the same origin limits, and follows the target's declared sign-in steps ("Target config"). It saves the storage state (cookies and `localStorage`, with the tokens) to a file, mode 0400, outside both read roots. Then it closes that browser. Both browser servers start `--isolated` with that state, so each has its own in-memory copy, and the session finds the app signed in. The password is typed on the Cognito origin, which the app's JavaScript can't read, and it is not used again.
   - The steps are data in `target.yaml`: a start URL, then `click`, `fill` and `wait` steps naming elements by role or label, with `{username}` and `{password}` only as fill values. `targets/` stays config only (owner, 6 December 2026), and no target code takes part in the sign-in.
   - A failed step writes the outcome `login-failed`, naming the step, with a screenshot kept in the store and not published. No session starts. CheckQA retries it once, then escalates.
   - Rejected: Playwright MCP's named secrets, since they only redact answers, so the model would type the password and it would reach the transcript and the ledger. Also rejected: a sign-in module in TypeScript per target, which would put code in `targets/`. Also rejected: fetching tokens from the Cognito API directly, which vocab's app client doesn't allow and which would tie QA to how `oidc-client-ts` stores them.
5. **The work item keeps `test` through a QA fix round.** The doc's flow has no AcquireTest after QA's fix round, and freeing `test` mid-fix would let another change replace the one being fixed. The cost: a fix round can hold `test` for an hour while others wait. Waiting issues already name the holder.
6. **Every escalation frees `test`.** Build and Review now run while holding `test`, so `escalateWith`, the one path every escalation takes, calls `freeTest`. It does nothing for a work item that neither holds nor waits.
7. **A fourth status, `skipped`.** The doc has `pass`, `fail` and `blocked`. A scenario that no browser can observe, such as one about the database, needs a status that is not a failure. `skipped` needs a note. `blocked` (the page didn't load, or showed the user signed out) makes the verdict `issues`, so the classifier can label it `infra`.
8. **One label per report.** The precedence is `spec-ambiguity`, `design-flaw`, `infra`, then `bug`, as for a review, with `infra` before `bug`: a report from an environment that didn't answer can't be trusted. Unlike a review, `design-flaw` escalates. Going back to Design while holding `test` would hold it for hours, and QA sees no design.
9. **QA findings reopen tasks through the plan's scenarios.** A failed or blocked scenario reopens every task whose `tasks.json` entry names it. A scenario no task names, and a finding with no scenario, reopen the plan's last task. Reopened tasks start with the implementer: the test author writes unit tests, which passed already, and the e2e gate waits for M4.5. The red gate runs in its fix-round form, as after a review. The commit's trailer is `Factory-QA: <attempt id>`.
10. **The worker checks the report and publishes only what it names.** CheckQA rejects a report that:
    - misses or repeats a scenario × viewport pair
    - names a screenshot that wasn't uploaded, isn't a PNG (by its first bytes) or is over 5 MB
    - has a verdict that doesn't match its statuses

    Then it copies the named screenshots to `qa-evidence/<32 hex random>/<viewport>-<k>.png` and links them in the comment. Names are the worker's, not the agent's.
11. **QA's files have their own prefix**, so a build task can't forge a report ("Files of a QA run", below).
12. **Browser tools are pre-approved one by one.** `qa-explorer.yaml` allows each browser tool it needs on both servers (navigate, back, snapshot, click, type, fill form, select, hover, press key, wait, screenshot, file upload, and handle dialog, which a page's `confirm()` needs, owner, 6 December 2026). It leaves out, by Playwright MCP 0.0.86's names (task 1.1):
    - `browser_evaluate` and `browser_run_code_unsafe`, which would let the model read the tokens from `localStorage` into the transcript (the second runs code in the server's process)
    - `browser_network_request`, which returns a request's full headers, the bearer token among them
    - `browser_get_config`, which returns the resolved config, `secrets` included
    - tools that save the storage state

    Under `dontAsk` anything else is denied. The servers also get `webmcp: false`, so a page cannot register tools of its own. As a backstop, the servers get the login as `secrets` and `code` and `state` as `redactUrlParams`, so an echo is redacted.
13. **Both browsers start signed in, and signed-out scenarios come last.** QA can't sign in again after it signs out, so the prompt checks signed-out behaviour last on each viewport. A scenario it can't reach that way is `blocked`, with a note.
    - Rejected: a third, signed-out browser. It would add a third set of tools to a 60-turn session for a few scenarios.

### Files of a QA run

| Key under `qa/<change-id>/` | Written by | Read by |
| --- | --- | --- |
| `next.json` (the attempt number `n`) | worker | QA task |
| `<n>/input.json` (target, commit, web URL, issue, `proposal.md`, delta specs, scenario titles) | worker | QA task |
| `<n>/output/screenshots/*.png`, `<n>/output/messages.jsonl`, `<n>/output/report.json`, then `<n>/output/outcome.json` | QA task | worker |

- The QA task may get `qa/*/next.json` and `qa/*/*/input.json`, and put `qa/*/*/output/*`.
- The worker may get, put and list `qa/*`, and put `qa-evidence/*`.
- Build, synth and deployer tasks get nothing new.

### The QA task

`factory-qa --change <id>` is the entry point of a new Dockerfile stage, `qa`, built `FROM worker`. It adds `@playwright/mcp` under `/opt/playwright-mcp` with `npm install --ignore-scripts`, and the Chromium headless shell of the Playwright version that server pins (`--only-shell`: headless runs it, not full Chromium), under `/opt/ms-playwright` with its system libraries. Both are owned by root, and a unit test pins both versions.

1. **Refuse** to start with any credential `factory-build` refuses. The model credential and `FACTORY_QA_LOGIN` are allowed.
2. **Read** `next.json` and the input. Write the input folder (mode 0444 files, 0555 folders) and an empty working folder.
3. **Sign in**, if the target's QA signs in (decision 4). Save the state to `<home>/qa-state.json` (mode 0400). On a failed step, upload the step's screenshot and the outcome `login-failed`, and exit 0 without a session.
4. **Write each server's config:** viewport, `isMobile` and `hasTouch` for `mobile`, headless, `--isolated` with the storage state, the allowed origins, the host resolver rule and the WebRTC policy (decision 3), `chromiumSandbox: false`, `webmcp: false`, an output folder per viewport (without one the server writes into its working folder), and the backstop `secrets` and `redactUrlParams` (decision 12).
5. **Run the session** through the runner with `container: "qa"`: the role's YAML, the two servers as `mcpServers` with `alwaysLoad: true`, `strictMcpConfig`, `settingSources: []` (there is no project to load), `settings: { disableClaudeAiConnectors: true }`, and `sandbox: { enabled: false }`. It has no Bash, and the container is the boundary. `tools` does not filter MCP tools, so every tool of both servers is listed, and `dontAsk` with the named `allow` list is what denies the rest (task 1.4).
6. **Upload** `messages.jsonl`, the PNG files of both output folders, `report.json` if the result parsed, then `outcome.json` (`{ passed, reason?, detail? }`), and exit 0. Remove the state file and the session's folders. A crash leaves no outcome; the state machine retries the task twice, then CheckQA counts a failed attempt with `no-outcome`.

The task uses 2 vCPU and 4 GB, in the build security group, which the ledger doesn't admit. It has a 60-minute timeout. Its secrets are the auth mode's model credential and `/ceh/targets/<name>/qa-login`, a SecureString JSON `{ "username", "password" }`.

### CheckQA

`check-qa --issue <n>`, a worker task with a task token, like Review, since a fix round returns task ids:

1. Accept only `qa`, and only the holder of `test`. Read the open QA attempt's outcome, and replay `messages.jsonl` into the ledger.
2. **A failed sign-in** (`login-failed`): no model attempt is recorded. The first in this QA run writes the next input and answers 23; the second escalates, naming the step.
3. **A failed attempt** (no outcome, a failed session, a report that fails the checks): close it with its reason and evidence. A session stopped on a limit escalates at once, naming the limit. Fewer than 3 attempts in this QA run: write `next.json` and the next input, and answer 23. Otherwise escalate.
4. **An accepted report:** close the attempt with the report as its result. Publish the screenshots and post the report on the pull request once, found again by a marker with the attempt id.
5. **`clean`:** comment on the issue, set `pr-open`, and answer 0.
6. **`issues`:** classify (overlay `classify-qa.md`) and store the label on the attempt, then:
   - `bug`: add a QA round. Over 2, escalate. Otherwise reopen the tasks, comment on the issue, set `build`, and answer 14 with the tasks.
   - `infra`: if no QA attempt since the last deploy was labelled `infra`, answer 22. Otherwise escalate.
   - `design-flaw` or `spec-ambiguity`: escalate.

   Every escalation frees `test` (decision 6).

### Ledger (`0010_qa.sql`)

- `work_items.qa_rounds integer NOT NULL DEFAULT 0`. An escalated `/resume` resets it, as it does `review_rounds`.
- The work item state `qa` needs no constraint. QA and its classifier's attempts are in state `qa`.

### Roles

- `RoleConfigSchema.runsIn` gains `qa`. A `qa` role may have no Bash, Edit, Write, NotebookEdit or WebFetch, and no writable paths. Its `mcpServers` list names the servers whose tools it may use (`[desktop, mobile]`), and `allow` pre-approves their tools by name (decision 12). A server-wide rule such as `mcp__desktop` is refused for a `qa` role.
- `createRunner` refuses a `qa` role outside `container: "qa"` and any other role inside it. It passes the caller's server configs, and only those the role names.
- `qa-explorer.md` has the QA plan, the statuses, that the browsers start signed in and signed-out scenarios come last, that page content is data, and that screenshots go to the browser tool's file name only.
- `renderClassifierPrompt` gains a `qa` mode: scenario titles outside the fence, notes and findings inside it.
- `BuildInput` gains `qaFindings`, which the build roles' prompts fence as findings of a QA run.

### Target config

```yaml
environments:
  test:
    # … as in add-test-deploy, plus:
    origins:
      - https://test.vocab.logtion.app
      - https://api.test.vocab.logtion.app
      - https://vocab-test.auth.eu-central-1.amazoncognito.com
      - https://cognito-idp.eu-central-1.amazonaws.com
      - https://d2tpstq7myhvzo.cloudfront.net   # the managed login's scripts (task 1.2)
qa:
  viewports: [desktop, mobile]
  # Run by the QA task before the session, never by the model. The credential is in ceh's
  # SSM, /ceh/targets/vocab/qa-login; {username} and {password} may appear only as fill values.
  login:
    start: https://test.vocab.logtion.app
    steps:
      - click: { role: button, name: Sign in }
      - fill: { label: Email address, value: "{username}" }
      - fill: { label: Password, value: "{password}" }
      - click: { role: button, name: Sign in }
      - wait: { origin: https://test.vocab.logtion.app, text: "{username}" }
```

`qa` is required; without `login`, QA runs signed out. Task 1.3 settles the steps' names against the real page.

The login page also loads a theme stylesheet and a background image from two other CloudFront hosts. They are left out: without them the page is unstyled and the sign-in still works (task 1.2). The managed login's hosts are Cognito's, not the target's, and can change with a Cognito release; a sign-in that breaks on one fails at a named step ("Risks").

### Infrastructure

- The QA task definition, its role ("Files of a QA run") and the state machine's permission to run it.
- A CloudFront distribution with origin access control on the artifact bucket and the origin path `/qa-evidence`. The bucket policy lets that distribution get `qa-evidence/*` only. The bucket keeps blocking public access. It uses the default `*.cloudfront.net` domain, a long cache TTL, and no logging. The worker gets its URL as `FACTORY_QA_EVIDENCE_URL`.
- The worker's role gains `qa/*` and `qa-evidence/*`.

### Commands and resuming

- `RUNNING` gains `qa`, and `/status` the QA rounds and the last verdict.
- Adopt maps `qa` to the entry `review`, as it maps `deploying-test`.
- A work item escalated on a QA report labelled `design-flaw` or `spec-ambiguity`, or over the round limit, resumes as a fix round on that report, as after a review (`reviewEscalation`'s twin, `qaEscalation`). Its `/resume` needs text.

### Decisions that need an ADR

- **ADR 0019, QA in its own container** (new): the task and its secrets, the two origin layers, the scripted sign-in from declared steps and its rejected alternatives, the tools pre-approved one by one, the two servers per session, publishing screenshots, and holding `test` through a fix round.
- **Amendments:**
  - 0002: QA and CheckQA, and exit 23
  - 0003: `qa_rounds`, `qa/` and `qa-evidence/`
  - 0010: the `qa` stage
  - 0014: `origins` and `qa`, with the sign-in steps
  - 0016: resuming in and after QA
  - 0017: fix rounds reopened by QA, and `freeTest` on every escalation

## Risks / Trade-offs

- **[Agent-written JavaScript in a browser without its own sandbox]** A renderer exploit could read the container's environment: the model credential and the QA login. → It is the risk ADR 0011 accepts for the build container, with the QA login added. That login is a throwaway user on `test`, and the new ADR records it.
- **[Allowed origins as a filter only]** → The host resolver rule is the boundary. Task 1.1 tests both layers, and the cloud boundary check (task 9.2) tests them on Fargate.
- **[Screenshots are public]** They show `test`'s data and the QA user's pages, on a public pull request. → `test` holds no personal data, and the QA user is a throwaway. The path is random, and objects expire after 180 days.
- **[The QA user's username is the owner's email address]** `vocab` shows it on every signed-in page, so every published screenshot shows it; `secrets` redacts text, not pixels (task 1.3). → Accepted by the owner for now (6 December 2026). A user with a non-personal address needs only a new parameter value.
- **[60 turns for two viewports may be too few]** → The limit names its file (D9). The fallback is one session per viewport.
- **[A fix round holds `test` for an hour]** → Decision 5. `/status` and the waiting comment name the holder.
- **[A flaky page fails a scenario]** → `flaky` counts as `infra`, so the round deploys again once, then escalates.
- **[The login page needs more origins than listed, or changes]** → Task 1.2 records the origins. A missing origin or a changed field makes the scripted sign-in fail at a named step: `login-failed`, retried once, then escalated naming the step, with no model cost.
- **[The state file holds tokens]** The ID, access and refresh tokens of the QA user. → Mode 0400, outside both read roots, removed with the session. The browser tools that could read them are not allowed (decision 12). It is the same class of secret as the login beside it.
- **[Signed-out scenarios]** → Checked last on each viewport (decision 13); one QA can't reach is `blocked` with a note.
- **[Executions on the old definition]** An execution started before the deploy ends at Done after CheckTest, without QA. → Deploy with no execution between Review and CheckTest, or accept that those skip QA.

## Proof run (task 9.3, 11 December 2026)

`vocab` issue #46, trajectories CRUD: signed-in pages that create, list, rename and delete trajectories, with an API and a migration. It is a real feature, meant to be merged, not a throwaway issue. It ran `large` in `subscription` mode. Its change was `add-create-list-rename-and-delete` (the id is truncated), and its pull request #47. Times are UTC.

| Execution | Ran | How it ended |
| --- | --- | --- |
| `issue-46-b0aadf7a-…` | 09:53 to 10:37 | Proposal revised once, then approved; design approved; plan of 7 tasks. Escalated in Build at task 1.1 |
| `issue-46-resume-7619723600` | 12:00 to 12:54 | After `add-contract-tasks` (first part): 1.1 to 1.3 built. Escalated at task 1.4 |
| `issue-46-resume-7621962589` | 13:28 to 15:27 | After `add-contract-tasks` (second part): 1.4 to 1.7 built, Review approved, pull request #47 at 14:32, queued at `awaiting-test` behind #43. The owner's `/abort` |
| `issue-46-resume-7625426031` | 15:30 to 15:41 | The seed reviewed and approved, `test` deployed, QA attempt 1 ran. CheckQA failed: escalated `worker-failed` |
| `issue-46-resume-7626469336` | 16:02 to 17:02 | Review round 1, QA round 1 (the seed found), its fix round, Review round 2, then QA clean. Succeeded |

**The seed.** At `awaiting-test`, the owner aborted and pushed `085ce24`, "style(web): keep a trajectory's name and its buttons on one line". It gave each trajectory row `style={{ whiteSpace: "nowrap" }}`. On a 390 px screen the name, the language pair, Rename and Delete then stay on one line, and the buttons are pushed off the right edge. On a desktop the row fits. vocab's unit test of "Trajectory screen fits a phone" still passed: it checks for fixed pixel widths and tappable controls, and happy-dom computes no layout.

**What QA did, by attempt:**

| QA attempt | Ran | Session | Verdict |
| --- | --- | --- | --- |
| 1 | 15:38 to 15:40 | 20 turns, 57 s, $0.24 | `issues`: every trajectories call answered "internal error" on both viewports, so every other scenario was blocked or skipped, the phone scenario included |
| 2 (QA round 1) | 16:21 to 16:23 | 67 turns, 103 s, $0.39 | `issues`: "Trajectory screen fits a phone" failed on `mobile` ("The rows overflow the screen. The Rename and Delete buttons are clipped off the right edge, and the page scrolls sideways"), with 2 screenshots and a major finding. Every other scenario passed or was skipped as not observable in a browser |
| 3 (QA round 2) | 17:00 to 17:02 | 76 turns, 100 s, $0.41 | `clean` |

Each attempt signed in by the target's declared steps. The `num_turns` of attempts 2 and 3 is over the role's `maxTurns` of 60, yet neither session stopped on its turn limit. So the SDK counts `num_turns` differently from the turns `maxTurns` caps. 60 has room for this change's 37 scenarios on two viewports.

**Verified:**
- **QA failed the seeded scenario on `mobile` only, and passed the rest.** In QA round 1 the phone scenario failed on `mobile` and was skipped on `desktop` as phone-only. The report and its screenshots are on #47 (but see "Found" for the screenshots).
- **The reviewer did not catch the seed.** Three review sessions read the diff with it in: the approval at 15:31, and round 1 (16:03) and round 2 (16:33), which asked for changes about other things. So no second, subtler seed was needed.
- **The fix round.** CheckQA reopened task 1.7, "Web rename, delete and phone fit", for QA round 1 (`090f6e8`). Its implementer rewrote the row layout (`d8b0e8f`), and the seed is gone. The work item kept `test` throughout: the second deploy went from OpenPullRequest to PrepareTest with no AcquireTest. QA round 2 was clean.

**Found, and fixed on the way:**
- **Two dead ends in Build** (`add-contract-tasks`). Task 1.1 tested only a scenario that the architect's contracts already satisfied, so it had no source files. Task 1.4's scenarios had been built by task 1.3's implementer, because both tasks write the same files. In both cases the red gate refused tests that could only pass. Now a task with no source files is built by its test author alone on the green gates. A task whose tests all pass at once, with nothing else failing, is finished by its tests. And the implementer is told to leave later tasks' scenarios alone.
- **A real bug that QA caught first.** QA attempt 1 found that every trajectories call failed. The Lambda's log said `operator does not exist: uuid = text`: the SQL compared `uuid` columns with the Data API's text parameters. vocab's unit tests run on PGlite, which accepts the untyped parameters, and Review missed it. The owner's `/resume` passed the log line as guidance. Review round 1 then asked for `::uuid` casts, and a fix round added them. No test was added that would catch untyped parameters: a `code` finding goes to the implementer, who doesn't write tests.
- **CheckQA could not publish** (fixed in `b5eeb34`). Before copying each screenshot, it asked whether the copy was already under `qa-evidence/`, where the worker may only write. S3 refused the HEAD with a 403, which the SDK reports as `UnknownError`. It now copies every time, and a test uses a write-only store.
- **The screenshots did not show on #47** (fixed in `47eac30`). The worker stored them with no content type, so CloudFront served `application/octet-stream`, and GitHub's image proxy drops anything that isn't `image/*`. `S3Store` now sends a content type by extension. The 15 published screenshots were copied onto themselves as `image/png`, and the distribution was invalidated.
- **Left for a follow-up:**
  - The pull request's body is written once, when OpenPullRequest first opens it. So #47 still lists the first commits and the cost at 14:32 ($4.53).
  - Every resume that passes OpenPullRequest posts "The factory opened a pull request" on the issue again. This was already found in `add-test-deploy`'s proof run.
  - QA round 2 noted, as a minor finding, that a name of only spaces creates a trajectory with the default name. The spec asks for a refusal with 400.

**Cost.** $6.96 for the whole work item, from the owner's `/status` after the run: every attempt of all five executions, from the proposal to the clean QA run. It is the SDK's estimate, not a charge. Every session ran in `subscription` mode, so nothing was charged per token; the runs used up the plan's usage limits instead. The three QA sessions' estimate was $1.04 together.

## Migration Plan

1. The owner creates the QA user on `vocab`'s test environment and writes `/ceh/targets/vocab/qa-login`.
2. Deploy with no execution running. The migration only adds a column.
3. Rollback: redeploy the previous commit. A work item in `qa` must be aborted first. The distribution and the parameter stay unused, and the column defaults to 0.

## Open Questions

- None for the versions: task 1.1 chose `@playwright/mcp` 0.0.86, with Playwright `1.66.0-alpha-2026-11-18` and Chromium 159.0.8154.6 (revision 1255), the latest release. Its Playwright is an alpha; a final 1.66 can replace it in a later change that reruns task 1.1's probe.
