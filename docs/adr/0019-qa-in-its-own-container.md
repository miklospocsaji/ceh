# 0019 QA in its own container

Status: accepted (owner decisions of 2026-12-06, `openspec/changes/archive/2026-12-14-add-qa-explorer/design.md`, decisions 3, 4 and 12, and the M4 doc's D4 to D6; add-qa-explorer); amended 2026-12-13 (uploads), 2026-12-14 (what `clean` means), 2026-12-21 (twice: the worker plans the run and judges it; what stopped a run for no fault of the target), 2026-12-24 (the explorer's model) and 2027-01-01 (drags and touches)

## Context

M4's third change checks every deployed change on `test` the way a user would: a model drives a browser through the change's scenarios, on a desktop and a mobile viewport, and reports what it saw (`docs/m4-review-preview-qa-release.md`, section 5). Unlike the reviewer, it reads no code and runs none; it reads the change's specs and uses the app.

A browser is a large attack surface, and it runs agent-written JavaScript: the app on `test` was written by the build roles. What QA must hold makes it worse:
- **The app needs a signed-in user.** `vocab`'s pages show nothing signed out. The QA login is a real Cognito user on `test`, and the signed-in browser holds that user's tokens in `localStorage`.
- **The model must not see a secret.** Whatever a tool answers reaches the transcript, the ledger and, through the report, a public pull request.
- **The browser can reach anything the task can.** There is no egress control (ADR 0008). A page's script, or a redirect, could reach the ECS credential endpoint or send data anywhere.
- **Chromium's own sandbox does not start on Fargate.** It needs namespaces that `--cap-drop ALL` and the default seccomp profile refuse (task 1.1: "Chromium sandboxing failed!"), and Fargate cannot relax either (ADR 0007).

## Decision

- **QA runs in a task of its own (D4).** `factory-qa --change <id>` runs in the worker image's `qa` stage, which adds the Playwright MCP server and the Chromium headless shell at pinned versions (ADR 0010, amendment of 2026-12-07). Its task holds only the auth mode's model credential and the QA login (`FACTORY_QA_LOGIN`, from the SecureString `/ceh/targets/<name>/qa-login`, D6), and refuses to start with any credential `factory-build` refuses. It runs in the build security group, which the ledger does not admit. Its role may only read the attempt's input and write its outputs under `qa/<change-id>/`.
- **One session, two browser servers (decision 2).** The session gets two stdio Playwright MCP servers, `desktop` (1280×800, no touch) and `mobile` (390×844, touch, a mobile user agent), each with its own browser, so its tools are `mcp__desktop__browser_*` and `mcp__mobile__browser_*`. Touch and the user agent are fixed when the browser context is created, so one browser cannot switch. The session has `strictMcpConfig`, `settingSources: []`, `alwaysLoad: true` on both servers and `settings: { disableClaudeAiConnectors: true }`, so no other server loads. The runner refuses the QA role outside the QA container and any other role inside it.
- **The origins are enforced three ways (decision 3).** The target lists its test environment's origins (ADR 0014, amendment of 2026-12-07). Each browser gets:
  - **Chromium's host resolver rule**, `MAP * ~NOTFOUND, EXCLUDE <host>, …`, the boundary. It held every HTTP case of task 1.1: navigations and redirects, subresources, `fetch`, dedicated and service workers, WebSockets, and IP literals in every form tried.
  - **`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`.** WebRTC sends STUN and TURN/UDP packets straight to an IP address, which no host resolution and no request interception sees; with no proxy, no WebRTC traffic leaves the browser.
  - **The server's allowed origins**, defence in depth and a clear refusal of a tool navigation. Alone it misses redirects, WebSockets and WebRTC.

  `file:` URLs are refused by the server for its tools and by Chromium for pages, whatever the layers. `pnpm test:docker` checks all of them on a fixture site, and the Fargate boundary check on the QA task definition.
- **The QA task signs in; the model never does (decision 4).** Before the session, `factory-qa` launches its own Chromium with the same limits, follows the target's declared steps (`qa.login` in `target.yaml`: a start URL, then `click`, `fill` and `wait` naming elements by role or label, with `{username}` and `{password}` only as fill values), saves the storage state to a file (mode 0400, outside the session's read roots), and closes that browser. Both servers start `--isolated` from that state, each with its own in-memory copy. The password is typed on Cognito's origin, which the app's JavaScript cannot read, and never again. A failed step writes the outcome `login-failed`, naming the step, with a screenshot kept in the store and never published; no session starts, so it costs no tokens. The state file and every folder of the session are removed when the task ends, whatever happened.
- **Browser tools are pre-approved one by one (decision 12).** `qa-explorer.yaml` allows navigate, back, snapshot, click, type, fill form, select, hover, press key, wait, screenshot, file upload and handle dialog, on both servers, and nothing else; under `dontAsk` every other tool is denied, since `tools` does not filter MCP tools. Left out, by Playwright MCP 0.0.86's names:
  - `browser_evaluate` and `browser_run_code_unsafe`, which would read the tokens from `localStorage` into the transcript (the second runs code in the server's process);
  - `browser_network_request(s)`, which return a request's full headers, the bearer token among them;
  - `browser_get_config`, which returns the resolved config, `secrets` included;
  - every tool that saves the storage state.

  The role config refuses those for any QA role, and refuses a server-wide rule such as `mcp__desktop`. The servers also get `webmcp: false`, so a page cannot register tools, and, as a backstop that is not the boundary, the login as `secrets` and `code` and `state` as `redactUrlParams`. `factory-qa` also redacts the password and every token-length value of the saved state from what it uploads.
- **The QA explorer reads no code.** Its input folder holds the issue, `proposal.md`, the change's delta specs and the scenario titles, read-only; its working folder is empty. It has Read and the browser tools only: no Bash, Edit, Write or WebFetch.
- **Screenshots are published at an unguessable public path (D5).** The worker copies only the screenshots an accepted report names, after checking each is an uploaded PNG under 5 MB, to `qa-evidence/<128 random bits>/<viewport>-<k>.png`, names of its own. A CloudFront distribution with origin access control serves that prefix only; the bucket keeps blocking public access, and its lifecycle rule removes them after 180 days.
- **Both browsers start signed in, and signed-out scenarios come last (decision 13).** QA cannot sign in again after it signs out, so the prompt checks signed-out behaviour last on each viewport; a scenario it cannot reach that way is `blocked`, with a note.
- **The work item keeps `test` through a QA fix round (decision 5).** The fix round goes from Build through Review and the deploy again without AcquireTest, and every escalation frees `test` (decision 6; ADR 0017, amendment of 2026-12-07).

## Alternatives

| Option | For | Against |
| --- | --- | --- |
| **A QA task of its own (chosen, D4)** | The browser is next to the model credential and a throwaway login only | One more task definition and image stage |
| QA in the worker | No new task | A browser running agent-written JavaScript next to the GitHub App key and the ledger |
| QA in the build image | Reuses a container with no factory secret | That image holds Bash and the target's toolchain, which QA does not need; its role writes `work-items/*` |
| **One session, two servers (chosen, decision 2)** | One start-up and one prompt for both viewports | 60 turns for both; one session per viewport stays the fallback (D9) |
| One session per viewport | Each viewport gets the whole budget | Twice the start-up and the prompt |
| **The host resolver rule, with the WebRTC policy and the allowed origins (chosen, decision 3)** | Holds every case tried, IP literals included, with no extra process | Chromium-specific; a Chromium change could weaken it, which the boundary checks would show |
| The allowed origins alone | The server's own option | Misses redirects, WebSockets and WebRTC (task 1.1) |
| A filtering proxy | One place for every request | One more process in the container for the same effect |
| **Scripted sign-in from declared steps (chosen, decision 4)** | The model never sees the password; no target code runs | A changed login page fails at a named step until the steps are fixed |
| Playwright MCP's named secrets, typed by the model | No sign-in code in the factory | They only redact answers: the model would type the password, and it would reach the transcript and the ledger |
| A sign-in module in TypeScript per target | Any login flow | Puts code in `targets/`, which stays config only |
| Fetching tokens from the Cognito API | No browser for the sign-in | `vocab`'s app client does not allow it, and it would tie QA to how `oidc-client-ts` stores tokens |
| **Tools pre-approved one by one (chosen, decision 12)** | A new tool in a server upgrade is denied until named | The list moves with the server's tool names |
| A server-wide rule per server | Short | Allows `browser_evaluate`, `browser_network_request` and anything a later version adds |
| **Screenshots behind CloudFront at a random path (chosen, D5)** | The owner sees them in the pull request; the bucket stays private | They are public to anyone with the link |
| Screenshots only in the private bucket | Nothing public | The owner would need AWS access to see what QA saw |
| **Chromium without its own sandbox (accepted)** | It runs on Fargate | A renderer exploit runs as the task's user (below) |

## Consequences

- **Accepted risk: the browser runs without its own sandbox.** Agent-written JavaScript runs in a Chromium whose renderer is not sandboxed. A renderer exploit would run as the task's user and could read the container's environment: the model credential and the QA login. It is the risk ADR 0011 accepts for the build container, plus the QA login, which belongs to a throwaway user on `test`. The origin rules still bind what such code could reach through the browser's network stack, but not through its own sockets; there is no egress control (ADR 0008).
- The QA user's tokens live in the storage state for the task's lifetime, the same class of secret as the login beside them. The file is 0400, outside the read roots, and removed with the session; no allowed tool reads it.
- Published screenshots show `test`'s data and the QA user's pages, including its username where the app shows it: `secrets` redacts text, not pixels. `test` holds no personal data, and the owner accepts the username for now (6 December 2026).
- The server's tool names, its config keys and the host resolver rule's behaviour are tied to `@playwright/mcp` 0.0.86 and Chromium 159. An upgrade reruns task 1.1's probe and the docker and Fargate boundary checks.
- The managed login's hosts are Cognito's, not the target's, and can change with a Cognito release. A sign-in that breaks fails at a named step, is retried, and the second failure in a row escalates with no model cost (since `fix-qa-run-gaps`; the second of a run before it).
- The QA image is about 2.6 GB, against the worker's 1.04 GB; Fargate pulls it once per task.

## Amendment, 2026-12-13: uploads

The QA explorer had `browser_file_upload` but no file to give it, so it could not check a change with an upload (add-qa-files).

- **The target's QA files (ADR 0014, amendment of 2026-12-13) are copied, 0444, into `files/` in each viewport's output folder** before the session. The browser server accepts an upload only from its output folder or its working folder (`@playwright/mcp` 0.0.86). The output folder is set in the config `factory-qa` writes; the working folder depends on where the SDK starts the server. So the copies go where the docker test proves the same thing that runs on Fargate.
- **That check is a guardrail of the server's, not a boundary**, by its own documentation. It refuses the saved sign-in state and `/proc`, and the prompt names only the copies; the origin limits still bound where an upload can go.
- **Only the PNG files directly in an output folder are uploaded as evidence**, so the copies never reach the artifact bucket. They are removed with the session.
- **A scenario that needs a file QA was not given is `skipped`**, with a note naming the file, not `blocked`: no build role can fix it, so it must not start a fix round. The report on the pull request shows it, and the owner checks it or adds the file.
- **The prompt no longer says that the browsers share nothing.** Their state is separate, but both are the same user on the server, which matters once data can be uploaded twice.

## Amendment, 2026-12-14: what `clean` means (add-release-checks)

The amendment of 2026-12-21 replaces the refusal of a whole report, and the retry of the whole plan.

In M4's exit run (`vocab` #49) both accepted reports checked 15 of 38 scenarios. Most of the others cannot be seen in a browser or needed a file QA was not given, but 8 and 6 of them were `skipped` on one viewport because they had been checked on the other, which the prompt forbade and nothing enforced. One attempt was also spoiled by data an earlier one had left behind.

- **A skip names its reason.** `skipReason` is on every entry of the report, `null` unless the status is `skipped`: `not-observable`, `missing-file`, `cannot-arrange` or `other-viewport`. The worker can compare a field; a note is free text.
- **`unchecked` is a status of its own,** for a scenario QA could have checked but did not. Without it, a session that ran short had to call it `skipped` or `blocked`. It does not make the verdict `issues`: no build role can fix it, so it must not reach the classifier.
- **The worker refuses two kinds of report** (`reportProblem`), as `invalid-result`, so the existing retry runs the whole plan again with the list as evidence, and the third failure escalates:
  - a `clean` report with an `unchecked` scenario. One with the verdict `issues` counts all the same, since its fix round ends in a fresh QA run.
  - a report that skips a scenario on one viewport after checking it (`pass` or `fail`) on the other, unless the reason is `other-viewport`. If it was checked once, a browser can observe it, its files are there and its situation can be arranged.
- **QA works on data of its own.** The prompt says that what the app holds may be left from an earlier run or belong to a person, so QA creates its own entries, changes no other, and deletes its own before it signs out. A session that stops early leaves them behind, and the next one does not rely on them.
- **The owner sees the coverage:** the report's table names each skip's reason, and the acceptance comment says how many scenarios QA checked on at least one viewport.
- **`maxTurns` rises from 60 to 100.** The exit run's attempts took about 50 turns and would have had 6 to 8 more scenarios to run. One session per viewport stays the fallback (D9).

What this does not catch: a scenario called `not-observable` on both viewports that a browser could observe, or `other-viewport` used wrongly. The reasons in the table and the count show both to the owner.

## Amendment, 2026-12-21: the worker plans the run and judges it (add-qa-skip-check)

QA failed three times on `vocab` #53: 59 scenarios, so 118 results on two viewports. The rule of 14 December stopped each incomplete `clean` report, but nothing made the next attempt better:
- The explorer read only the titles in `scenarios.json`, never a WHEN or a THEN.
- 26 of the scenarios are about the API, which no browser shows.
- A refused report was thrown away with its passes, and one session does not hold a change of that size.

A *check* below is one scenario on one viewport.

- **The worker chooses what QA checks (decision 1).** It reads the tests at the reviewed head when a QA run starts. A scenario that one of the target's browser tests names (`qa.browserTests`, ADR 0014), or that no test names, is checked in the browser. Every other one is covered by its tests, and QA is not asked about it. A change with no browser scenario runs no sign-in, browser or session, and is `clean` (decision 10).
- **The scenarios are in the prompt, in full (decision 11):** requirement, WHEN, THEN and viewports, fenced as untrusted data, since agents wrote them. `scenarios.json` is gone. The prompt also names the turn cap and the browsers' time zone. The explorer still sees no code, and is told of no test.
- **A run has batches of at most 10 scenarios, one session each (decisions 2, 5 and 6).** Requirements are kept whole where they fit. The worker keeps the run's state in the next attempt's `input.json`, which the QA task cannot write. A settled check is not given again in the same run. Once every batch has had its session, the checks still open are packed into new ones. A new deploy starts with every check open.
- **A report is judged check by check (decisions 8 and 9).** A `pass` needs a note of what was seen, and its screenshots must be uploaded PNG files. `unchecked`, or a check left out of the report, stays open. Only a report that cannot be read, or that names a scenario the session was not given, is refused as a whole.
- **A skip needs two sessions.** The first leaves the check open, and the next session gets the reason and the note. The second settles it, and the report and the acceptance comment name it. The rule of 14 December stays: a scenario checked on one viewport is skipped on the other only as `other-viewport`.
- **The worker derives the verdict, and the explorer's report has none.** `issues`: a check is `fail` or `blocked`, or a finding is a `blocker` or `major`. `clean`: every check is settled, and none of that holds. A failure does not stop the run, so one fix round gets everything QA found. A session whose checks are all `blocked` does stop it.
- **Limits (decision 7).** A session that fails, or that settles nothing and finds no defect, is a failed attempt, and its batch is given again with the evidence. A stop on the turn cap or the budget splits the batch in two and no longer escalates at once. The third failure in a row, or the session limit (the batches at the start plus 4), ends the run: with `issues` if a defect is known, otherwise with an escalation that lists the open checks.
- **The model is Opus 5.5, with $5.00 a session (decision 16).** This is the owner's decision of 21 December 2026. The turn cap stays 100.

Rejected:
- **An incomplete run sent to acceptance,** with a list for the owner to try by hand. QA has to work without that.
- **Refusing whole reports as before,** with a better prompt only. One wrong entry would still cost every pass.
- **A `progress.json` beside the attempts.** It would be a second copy to keep in step with the input.
- **The run's state in the ledger results alone.** A failed attempt has no result, but its notes, first skips and split batch must survive.
- **Escalating at a limit when a defect is known.** The owner's `/resume` would only find the same defect again.
- **Skipping the QA state for a change with no browser scenario.** It saves about a minute, for a second path to acceptance.
- **Keeping Sonnet,** or Opus for retried batches only. The owner wants more capability, and two models in one run are harder to compare.

Accepted:
- **"Covered by tests" trusts a test's name.** A web test that mocks the API names its scenario as a browser one, so the browser still checks that the two work together.
- **Nothing judges a note's wording,** so a pass can still be wrong. The note and the screenshot are on the pull request, and the owner still approves.
- **A run costs more and holds `test` longer.** A change like #53 needs 4 or 5 sessions, and may have 8. The model's cost is an estimate in `subscription` mode, but it counts toward the budget that `/revise` and `/question` are checked against.

## Amendment, 2026-12-21: what stopped a run for no fault of the target (fix-qa-run-gaps)

QA on `vocab` #53 ended `clean`, but came close to escalating for reasons of its own. A sign-in failed because the page had lost the email address, and that used up the run's only spare one. One check could never settle, one was skipped although the data for it was there, and one session came within a response of its turn cap.

- **The sign-in reads back what it typed (decisions 1 to 3).** Before each `click` step it reads every field filled since the last click, and clicks only when each holds exactly what was typed. Otherwise it fills those that do not, waits 500 ms and reads all of them again, since filling one can make the page clear another. After the third time the sign-in fails as `login-failed`, naming the step and the field. A click empties the list: the page after it may be another one. A page that trims or rewrites what is typed always fails here, so the login must be stored in the form the page keeps. The target's steps do not change.
- **What was read is never written down (decision 4).** The outcome and the log say only that a field "was empty" or "held something else". The password is redacted as a whole value, so a part of it would not be. Each field filled again writes one line to the task's log.
- **Failed sign-ins are counted in a row (decision 5).** The second in a row escalates. A session that got past its sign-in starts the count again, whatever came of it, since it shows that the login works. A task that left no outcome shows nothing: it neither counts nor starts the count again. A new QA run starts at 0.
- **The run still ends (decision 6).** Every attempt but a failed sign-in counts toward the session limit, and between two of those there is at most one failed sign-in. So a run has at most twice as many attempts as its session limit.
- **A state too brief to see is skipped, not left open (decision 8).** A browser tool returns only once the page has settled, so a loading message may be gone by then. The prompt says so, and that such a check, tried, is `skipped` as `cannot-arrange` with a note, never `unchecked`. The rest of the THEN is still checked, and is a `fail` if it is wrong. A skip still needs two sessions.
- **A word or number a WHEN names is an example (decision 9).** The explorer may use another of the same kind from its data, and names it in the note. A file, a limit or size, and a date or time are not examples: there the value makes the situation.
- **`maxTurns` rises from 100 to 150 (decision 11),** by the owner's decision of 21 December 2026. A session on 8 scenarios took 99 model responses, and a batch may have 10. The $5.00 budget bounds a session either way.

Rejected:
- **Checking a field right after filling it.** The page cleared the email later, probably while the password was typed.
- **Waiting for the page to be idle before typing.** Playwright advises against it, and it proves nothing about the field.
- **A `verify` step in `target.yaml`.** Every target needs the check, so none should have to ask for it.
- **Keeping the list over a click and skipping fields that are gone.** A field that is slow to appear would be skipped too.
- **Accepting any value that is not empty.** Half an email address would be submitted, and the failure would name the wrong step.
- **Letting a task without an outcome start the count again.** A login broken in a way that also kills the task would get more tries than one that fails cleanly.
- **A higher limit of failed sign-ins per run.** It would try a broken login more often, which Cognito may answer by locking the user out for a while.
- **A note from the worker that a scenario may be too brief to see.** It cannot tell from the text.
- **Smaller batches, or a cap that stays at 100.** Smaller ones cost every large run another session and sign-in; a stop on the cap loses the session's work.

Accepted:
- **The page can still clear a field between the reading and the click.** The sign-in then fails as before, and is tried again.
- **Why Cognito's page lost the email address is inferred from one screenshot.** The log line shows how often the fix was needed.
- **The explorer may skip more, or swap a word that mattered.** A skip needs two sessions and a note, and the note names the word used.

## Amendment, 2026-12-24: the explorer's model (upgrade-role-models)

The QA explorer runs `claude-opus-5-6` instead of Opus 5.5, at the same price, as every role does (ADR 0021). Its effort is stated: `medium`. Its runs on Opus 5.5 were clean with no effort set, and a higher one could make its sessions longer. The 150 turns and $5.00 a session stay.

## Amendment, 2027-01-01: drags and touches (add-qa-swipes)

`vocab` #74 is about a card that is swiped, and QA had no tool that drags. Its first QA run called the swipes `blocked`, which the classifier took for `infra`, so the change was deployed again for nothing. The second skipped all 15 as `cannot-arrange`, and was `clean`.

- **Four more browser tools are pre-approved on both servers (decision 1):** `browser_mouse_move_xy`, `browser_mouse_down`, `browser_mouse_up` and `browser_mouse_drag_xy`, which act at a position in CSS pixels. The servers' config gets `capabilities: ["core", "vision"]`; in 0.0.86 `vision` adds these, `browser_mouse_click_xy` and `browser_mouse_wheel`, and nothing else. `browser_snapshot` with `boxes: true` gives the positions.
- **On `mobile` they are a finger (decision 2).** By themselves they send a mouse, also to a page with touch. `mobile`'s config names `factory/worker/src/qa-touch.ts` as `initPage`, a module the server calls with each new page. It replaces that page's `mouse.move`, `down` and `up` with ones that send `Input.dispatchTouchEvent`. So the page gets touches, and scrolls under them. A press while the finger is down cancels that touch first: otherwise a touch left down keeps the next page from getting any, and it gives QA a way to interrupt one.
- **This depends on how 0.0.86 is built:** that it loads `initPage` and that these tools call those three functions. `qa-image.docker.test.ts` fails if an upgrade changes that.
- **Security stays as it is (decision 3).** The tools take numbers and a button's name. Page scripts stay denied. The module runs in the server's process, but it is the factory's code in the image, owned by root, and the session can neither change it nor name another.
- **A new skip reason, `missing-tool` (decision 5),** for a user action that no tool can make, or whose tool is refused. It is never `blocked`. The first such skip settles the check, since every session of a run has the same tools, unless the scenario was checked on the other viewport.
- **A run with such skips can be `clean` (decision 6),** and the acceptance comment warns, just above how to answer, that no browser tried those scenarios. The owner tries them by hand, or sends `/abort`, gives QA the tool, deploys the factory and sends `/resume`.

Rejected:
- **`browser_drag`.** It goes between the middles of two elements, so it cannot drag 79px, hold or turn back, and it is a mouse on `mobile`.
- **Chromium's own touch from the mouse** (`Emulation.setEmitTouchEventsForMouse`). Every mouse call and `browser_click` hung until it timed out.
- **A mouse on `mobile`.** A swipe card would answer it, but it never shows a browser that takes the finger for scrolling, which is what breaks swipes on real phones.
- **An MCP server of the factory's own with a `swipe` tool.** It needs a second connection to the same browser, and a tool for each gesture.
- **Reading the session's denied calls instead of `missing-tool`.** A denied call does not name its scenario, and an explorer that reads its tool list never makes it.
- **Escalating a run with `missing-tool` skips.** Some actions will never have a tool, and such a change would escalate again after every `/resume`.

Accepted:
- **The touch comes from the browser's debugging interface, not from hardware.** Chromium treats it as a touch, scrolling included; iOS Safari may differ, and no part of QA covers it.
- **A drag in one call is as quick as a flick,** so a list may scroll further than the finger went. The prompt says so.
- **The explorer may call too much `missing-tool`.** The note names the action, and the owner sees each scenario in the acceptance comment.
