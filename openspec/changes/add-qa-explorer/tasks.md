# Tasks

This is M4, change 3 of 4 (`docs/m4-review-preview-qa-release.md`, section 12). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Unit tests run in `pnpm check`, after `pnpm db:up`, with `FakeForge`, fake AWS clients, a fake runner, local bare repositories and the real local ledger.
- Browser tests run in the QA image under `pnpm test:docker`, against a local fixture site. The one test that needs a real session is a `*.live.test.ts` with a small budget.
- Each task's tests are written first and fail for the right reason before its code is written.
- `pnpm check` is green after every task that writes code.
- Every deploy, AWS write and GitHub write is confirmed with the owner first.

Scenarios carried unchanged inside MODIFIED requirements keep their existing tests and are not listed below. The coverage run of task 9.1 checks them.

## 1. Check the assumptions first

- [x] 1.1 In a local container from the worker's base with `@playwright/mcp` and its Chromium (latest release), run as the non-root user with Docker's default seccomp and `--cap-drop ALL`, against a local fixture site on two hostnames. Check that Chromium starts with `--no-sandbox`, and how the allowed-origins option and a `--host-resolver-rules` rule each treat:
  - a navigation to another origin
  - a redirect to another origin
  - a subresource, a `fetch` and a worker on another origin
  - a `file:` URL

  Record the results and the versions chosen here. If a case leaves both layers open, stop and change `design.md`, decision 3, with the owner.

  **Results (6 December 2026).**
  - **Versions:** `@playwright/mcp` 0.0.86 (latest, 18 November 2026), which pins `playwright` and `playwright-core` `1.66.0-alpha-2026-11-18`, Chromium 159.0.8154.6 (revision 1255). The probe image is the `worker` stage plus the server under `/opt/playwright-mcp` (`npm install --ignore-scripts`) and `playwright install --with-deps chromium` under `/opt/ms-playwright`, owned by root: 2.6 GB on disk against the worker's 1.04 GB.
  - **Chromium without its sandbox:** as uid 10001 with `--cap-drop ALL` and Docker's default seccomp (`CapEff` 0, `Seccomp` 2), `chromiumSandbox: true` fails at launch ("Chromium sandboxing failed!"); `false` runs, with `--no-sandbox` on the process. The server's default is already `false`; the QA config sets it explicitly. Headless runs `chrome-headless-shell`, not full Chromium, so the image needs only the headless shell (`--only-shell`).
  - **The matrix.** One HTTPS fixture on a private Docker network under `allowed.test`, `other.test` and the fixture's IP (172.22.0.2), which logs every request, TCP connection and UDP packet it gets; "reached" means the fixture saw it. The allowed origin is `https://allowed.test:8443`. The DNS rule is `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE allowed.test`. A fresh server per case; the probe calls `browser_navigate` and, for page-side cases, `browser_evaluate`.

    | Case (to another origin unless named) | none | allowed origins only | DNS rule only | both | both + WebRTC policy |
    | --- | --- | --- | --- | --- | --- |
    | control: the allowed origin | reached | reached | reached | reached | reached |
    | navigation by the tool | reached | blocked | blocked | blocked | blocked |
    | navigation by page JS | reached | blocked | blocked | blocked | blocked |
    | redirect of a navigation | reached | **reached** | blocked | blocked | blocked |
    | redirect of a `fetch` | reached | **reached** | blocked | blocked | blocked |
    | `img`, `script`, stylesheet, `iframe` | reached | blocked | blocked | blocked | blocked |
    | `fetch` | reached | blocked | blocked | blocked | blocked |
    | dedicated worker's `fetch` | reached | blocked | blocked | blocked | blocked |
    | service worker's `fetch` | reached | blocked | blocked | blocked | blocked |
    | WebSocket | reached | **reached** | blocked | blocked | blocked |
    | IP literal: navigation, redirect, `fetch` | reached | redirect **reached** | blocked | blocked | blocked |
    | IPv4-mapped IPv6 and decimal IP `fetch` | reached | blocked | blocked | blocked | blocked |
    | WebRTC STUN to a hostname | reached | **reached** | blocked | blocked | blocked |
    | WebRTC STUN, TURN/UDP to an IP literal | reached | **reached** | **reached** | **reached** | blocked |
    | WebRTC TURN/TCP, TURNS to an IP literal | reached | **reached** | blocked | blocked | blocked |
    | `file:` by the tool, page JS or `fetch` | blocked | blocked | blocked | blocked | blocked |

  - **Both layers leave WebRTC UDP to an IP literal open.** ICE sends STUN and TURN/UDP packets straight to an IP, which no host resolution and no request interception sees: a page's script could send data anywhere over UDP. Chromium's `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` closes it; with no proxy, no WebRTC traffic left the browser in any case. Decision 3 now has this third layer (owner, 6 December 2026).
  - The DNS rule also catches IP literals in every HTTP form tried: Chromium maps them through the same rules. It is the layer that holds everything but WebRTC; the allowed origins add nothing it misses, and miss redirects and WebSockets as the README says.
  - `file:` is refused by the server for its tool ("Access to \"file:\" protocol is blocked") and by Chromium for page JS and `fetch`, whatever the origin layers.
  - For task 4.2: without `outputDir` the server writes `.playwright-mcp/` into its working directory.
  - For decision 12 and task 1.4, from 0.0.86's tool list: the run-code tool is `browser_run_code_unsafe` (not `browser_run_code`); `browser_network_request` returns a request's full headers and body, so the bearer token; `browser_get_config` returns the resolved config, `secrets` included; and `webmcp`, on by default, exposes tools a page registers. None is pre-approved; set `webmcp: false` anyway.
- [x] 1.2 With the owner: create the QA user on `vocab`'s test environment, and write `/ceh/targets/vocab/qa-login` as a SecureString JSON (`username`, `password`) in the factory's account, keeping the password out of the shell history. Then sign in to `https://test.vocab.logtion.app` from the container of task 1.1 with no origin limit, and record every origin the sign-in loads. Record the list here; any origin beyond the four in `design.md`, "Target config", goes into it.

  **Results (6 December 2026).** The owner created the QA user and wrote `/ceh/targets/vocab/qa-login` (SecureString, `alias/aws/ssm`, version 1). The probe read it with `--with-decryption` into a pipe to the container's stdin, so it never reached a command line, the history or the output. With Playwright in the probe image of task 1.1, from `https://test.vocab.logtion.app` ("Sign in", then the managed login's "Email address", "Password" and "Sign in"), the sign-in returned to the app showing the QA user and "Sign out", and `GET /me` answered 200. It loaded seven origins:

  | Origin | When | What |
  | --- | --- | --- |
  | `https://test.vocab.logtion.app` | app, after sign-in | document, script, `config.json` |
  | `https://api.test.vocab.logtion.app` | app, after sign-in | `/health`, `/me` |
  | `https://cognito-idp.eu-central-1.amazonaws.com` | sign-in, after | the discovery document |
  | `https://vocab-test.auth.eu-central-1.amazoncognito.com` | sign-in, after | `/oauth2/authorize`, `/login`, the token request |
  | `https://d2tpstq7myhvzo.cloudfront.net` | sign-in only | the managed login's scripts and stylesheets |
  | `https://dbe7caov46051.cloudfront.net` | sign-in only | the theme stylesheet (path: the app client id) |
  | `https://d1ko6fw60hv9lq.cloudfront.net` | sign-in only | the background image |

  Under the DNS rule of task 1.1 with only the four origins, the form rendered and its submit did nothing: the sign-in timed out on `/login`. With `https://d2tpstq7myhvzo.cloudfront.net` added, it signed in. So that one origin goes into the list; the theme and the image are left out. No WebSocket or service worker was seen.
- [x] 1.3 In the same container, with a throwaway script, follow the sign-in steps of `design.md`, "Target config", against `https://test.vocab.logtion.app` with the QA login, and save the storage state. Start a browser server on each viewport with `--isolated` and that state. Verify that:
  - the steps' roles and labels match the managed login page (correct them in `design.md` if not)
  - the app shows the QA user signed in on both viewports, and an API call it makes answers 200
  - with the browser tools of `design.md`, decision 12, no tool answer or snapshot holds the password or a token

  Record the results here. If the saved state does not sign the app in, stop and settle the sign-in with the owner.

  **Results (6 December 2026).** In the probe image of task 1.1, with the login piped in from SSM, under the DNS rule and WebRTC policy of decision 3 with task 1.2's five origins:
  - **The declared steps sign in as written:** `click` button "Sign in", `fill` "Email address" and "Password" (exact label), `click` button "Sign in", `wait` for the web origin and the username. No correction was needed. The saved state (mode 0400) holds 6 cookies, the app origin's `oidc.user:…` entry with the ID, access and refresh tokens, and Cognito's `LS_UBID` entry; it was removed after the run.
  - **Both viewports start signed in** from it, each server `--isolated` with the state as `contextOptions.storageState`: the snapshot shows the user and "Sign out", and `GET https://api.test.vocab.logtion.app/me` answered 200 on the first load. Desktop is 1280×800 with no touch; mobile is 390×844 with `maxTouchPoints` 1 and a mobile user agent. Verified with probe-only calls of `browser_network_requests` and `browser_evaluate`, which the role does not get.
  - **No answer or file held the password or a token**, with and without the backstop. Tools called on both servers: `browser_navigate`, `browser_wait_for`, `browser_snapshot`, `browser_hover`, `browser_click`, `browser_press_key`, `browser_take_screenshot`, `browser_navigate_back`; scanned: every answer and every file in the output folder (the snapshot `.yml` files and the PNG), for the password, the username and the 22 token-like strings of the state. The username appears wherever the app shows it; `secrets` redacts it as `<secret>`. The banned tools leak as expected: `browser_network_request` returns the bearer token, and `browser_evaluate` the tokens in `localStorage`, backstop or not. `browser_get_config` is not in 0.0.86's default tool set.
  - For task 1.4 and decision 12: element tools take `target` (a snapshot ref or selector), not `ref`. A navigation's answer links its snapshot as a `.yml` file in the output folder rather than inlining it, so the role reads snapshots through `browser_snapshot`, or Read needs the output folders. The default tool set also has `browser_handle_dialog`, which a page's `confirm()` (a delete, say) needs; decision 12 now allows it (owner, 6 December 2026).
  - **The QA user's username is the owner's personal email address,** and the app shows it on every signed-in page, so every published screenshot would show it. `secrets` redacts text answers, not pixels. The owner accepts this for now (6 December 2026): the user stays as it is.
- [x] 1.4 Write a live test (small budget) that runs one Agent SDK session with two stdio Playwright MCP servers named `desktop` and `mobile`, `strictMcpConfig`, `tools: [Read]`, and `allowedTools` with Read and the browser tools of `design.md`, decision 12, named one by one. Verify the tools' names, that `browser_evaluate` and any other tool not pre-approved are denied under `dontAsk`, and that no other MCP server is loaded. Record the results here.

  **Results (6 December 2026).** `factory/roles/test/qa-browser-tools.live.test.ts`, run with `FACTORY_QA_IMAGE=ceh-qa:probe` (task 1.1's image) on Haiku through `runProbe`, with `alterOptions` adding what the runner gains in task 3.1. Each server is a `docker run -i` of the QA image (no added capabilities, uid 10001), so the browser stays in a container; it answers `initialize` in about 0.5 s. Two sessions, $0.003 in all.
  - **Names:** `mcp__desktop__browser_*` and `mcp__mobile__browser_*`; init lists both servers `connected`, source `dynamic`.
  - **`tools` does not filter MCP tools.** With `tools: [Read]` the session lists all 25 tools of each server, `browser_evaluate`, `browser_run_code_unsafe` and `browser_network_request` among them; the built-in tools are Read and the SDK's `StructuredOutput`. Only `permissionMode: "dontAsk"` and the named `allowedTools` keep the rest from running.
  - **Denied under `dontAsk`:** `browser_evaluate` on both servers, `browser_run_code_unsafe` and `browser_network_requests`, each in the result's `permission_denials`. Allowed `browser_navigate` and `browser_snapshot` ran.
  - **No other MCP server:** with `strictMcpConfig: true` and `settingSources: []` only `desktop` and `mobile` load, with or without `settings: { disableClaudeAiConnectors: true }`: the subscription token from `claude setup-token` fetches no claude.ai connector today. The QA session sets it anyway, since a token with that scope would.
  - `alwaysLoad: true` on each server keeps its tools out of tool search, which would hide them behind a tool the role does not have.

## 2. Target config, report schema and ledger

- [x] 2.1 Write failing tests, then `environments.test.origins` and `qa` in `TargetSchema` and `targets/vocab/target.yaml` (`design.md`, "Target config", with task 1.2's origins). Amend ADR 0014. Verify `pnpm check` passes with the scenarios:
  - vocab's QA origins load
  - Origin with a path is refused
  - Origins without the web origin are refused
  - vocab's sign-in steps load
  - Sign-in step of an unknown kind is refused
  - Password outside a fill step is refused
- [x] 2.2 Write failing tests, then `QaReport` in `factory/artifacts`, and the schemas of the QA task's `next.json`, `input.json` and `outcome.json` (`design.md`, "Files of a QA run"). Verify with the scenarios:
  - Clean verdict with a failed scenario is refused
  - Skipped scenario needs a reason
- [x] 2.3 Write failing ledger tests, then `0010_qa.sql` (`work_items.qa_rounds`) and its queries, including the reset on an escalated `/resume`. Amend ADR 0003, with the `qa/` and `qa-evidence/` prefixes. Verify the tests cover counting a round, the reset, and an existing work item reading 0.

## 3. The role

- [x] 3.1 Write failing tests, then `runsIn: qa` and `mcpServers` in `RoleConfigSchema`, with browser tools pre-approved by name only, and the runner's QA container rules (`design.md`, "Roles"). Verify with the scenarios:
  - QA explorer cannot write files
  - QA explorer cannot run page scripts
  - Worker refuses the QA explorer
  - QA container refuses another role
- [x] 3.2 Write `factory/roles/qa-explorer.yaml` (`maxTurns: 60` and `maxBudgetUsd: 1.5`, D9) and `qa-explorer.md`, with tests that read the limits from the YAML. Verify with the scenario QA explorer has no Bash or web fetch.
- [x] 3.3 Write failing tests, then the classifier's QA mode and `overlays/classify-qa.md`, with the label precedence of `design.md`, decision 8. Verify with the scenario QA report is data.
- [x] 3.4 Write failing tests, then `qaFindings` in `BuildInput` and its fenced section in the test author's and the implementer's prompts. Verify with the scenario QA findings reach the implementer.

## 4. The QA task and its image

- [x] 4.1 Write failing tests, then `factory-qa` (`design.md`, "The QA task", steps 1 to 6) with a fake runner, a fake sign-in browser and `FsStore`. Cover a session that fails, which still leaves an outcome, and that the state file is removed. Verify with the scenarios:
  - QA task refuses a factory credential
  - Failed sign-in names its step
  - QA input holds no diff
  - QA explorer cannot read outside its folders
- [x] 4.2 Add the `qa` stage to the worker Dockerfile with task 1.1's versions and only the headless shell (`--only-shell`), a unit test that pins them, and a docker test. Amend ADR 0010. Verify `pnpm test:docker` passes with the scenario QA image has the pinned browser server.
- [x] 4.3 Write docker tests that start the browser servers as `factory-qa` configures them, in the QA image, against a local fixture site with an allowed and a disallowed hostname. Verify with the scenarios:
  - Navigation outside the origins is blocked
  - Redirect outside the origins is blocked
  - WebRTC outside the origins is blocked
  - File URL is blocked
  - Mobile viewport has touch
  - Protected page opens signed in (the fixture site has a sign-in page on a second allowed hostname, and a page that shows the user only when signed in)
- [x] 4.4 Write a live test in the QA image (small budget): `factory-qa` signs in to the fixture site by declared steps, then the QA explorer checks a signed-in page. Verify with the scenario Password is not in the transcript.
- [x] 4.5 Write ADR 0019, QA in its own container (`design.md`, "Decisions that need an ADR"). Verify it records D4 to D6 and decisions 2 to 5, 12 and 13 of `design.md` with their alternatives, and the accepted risk of the browser without its own sandbox.

## 5. Worker states

- [x] 5.1 Write failing tests, then CheckTest's new success path: no comment, the work item `qa`, the first QA attempt and its input written from the change's files at the reviewed head. Verify with the scenario Deployed change goes to QA.
- [x] 5.2 Write failing tests, then CheckQA's recording, its report checks and its retries (`design.md`, "CheckQA", steps 1 to 3). Verify with the scenarios:
  - Second failed sign-in escalates
  - Report missing a viewport is refused
  - Screenshot that is not an image is refused
  - Third failed QA attempt escalates
  - QA stopped on its turn cap escalates at once
  - QA attempt is recorded with its cost
- [x] 5.3 Write failing tests, then publishing the screenshots, the report on the pull request and the clean path (steps 4 and 5). Verify with the scenarios:
  - QA report is posted on the pull request
  - Repeated QA check posts the report once
  - Only the report's screenshots are published
  - Clean QA run is announced
- [x] 5.4 Write failing tests, then the classification and every route of step 6 but the fix round. Verify with the scenarios:
  - QA report is classified with one label
  - QA infra failure deploys again
  - Second QA infra failure escalates
  - QA spec ambiguity escalates
  - Third QA bug escalates
- [x] 5.5 Write failing tests, then the QA fix round: `reopenTasks` for a QA attempt with the `Factory-QA` trailer, Step's findings for a task a QA attempt reopened, and `freeTest` in `escalateWith`. Amend ADR 0017. Verify with the scenarios:
  - Failed scenario reopens its task
  - QA fix round keeps test
  - Escalation in a QA fix round frees test
- [x] 5.6 Update `docs/m4-review-preview-qa-release.md` (sections 2, 5, 10 and 11: QA after CheckTest, the fourth status, the label precedence, `design-flaw` escalating, `test` held through a fix round, the scripted sign-in instead of the login given to the role) and the brief (sections 3, 4 and 7). Verify the doc's section 5 matches `design.md`, decisions 1 to 13.

## 6. Commands and resuming

- [x] 6.1 Write failing tests, then `qa` in the busy states, `/status`'s QA rounds and last verdict, and `/abort` during QA. Verify with the scenarios:
  - Command during QA gets the busy reply
  - Status during QA
  - Abort during QA stops the QA task
- [x] 6.2 Write failing tests, then Adopt's `qa` entry, `qaEscalation` and its fix-round resume, and the `/resume` that needs text. Amend ADR 0016. Verify with the scenarios:
  - Resume after an abort in QA deploys again
  - Resume after a QA escalation starts a fix round
  - Resume after a QA escalation needs guidance

## 7. State machine and stack

- [x] 7.1 Write failing tests, then QA and CheckQA in `state-machine.ts`, its diagram and exit code 23 (`design.md`, "Flow"). Amend ADR 0002. Verify the tests cover every route of the flow, the QA task's crash retries and timeout, that states pass only pointers, and the scenario QA fix round is reviewed and deployed again.
- [x] 7.2 Write failing tests, then the QA task definition and its role, the worker's access to `qa/*` and `qa-evidence/*`, the distribution with origin access control and its bucket policy, the QA login parameter, `FACTORY_QA_EVIDENCE_URL`, and the state machine's permission to run the QA task. Verify with the infra scenarios:
  - QA task holds only the model credential and the QA login
  - Build task cannot forge a QA report
  - Distribution serves only QA evidence

## 8. Gates

- [x] 8.1 Run `pnpm gates coverage --change add-qa-explorer --tests factory --tests infra`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.
  - 2026-12-07: `pnpm check` passed (typecheck, lint, 1541 tests in 88 files, `openspec validate --all --strict` 7 of 7). `pnpm test:docker` passed (22 tests in 4 files). The coverage gate passed with no scenario missing, once task 9.2's cloud test named "QA boundaries hold on Fargate"; before it, that scenario was the only one missing.

## 9. In the cloud

- [x] 9.1 `pnpm infra:diff` with the owner, with no execution running. Verify it shows new images, the QA task definition and its role, the distribution, the bucket policy and the state machine, and no replacement of a stateful resource. Deploy once the owner confirms it.
- [x] 9.2 Write and run a cloud test (`pnpm test:cloud`) that runs the QA boundary check in a Fargate task of the QA task definition, against `test.vocab.logtion.app`. Verify with the scenario QA boundaries hold on Fargate.
  - The check runs in a test-only task definition, `QaBoundaryCheck`: the QA task with an `sh -c` entry point, since ECS overrides a command but never an entry point (owner decision, 2026-12-07; the build boundary check is the precedent). The cloud test checks that it matches the deployed QA task definition but for its family, entry point and command. It runs `qa-fixture/cloud-probe.ts`: `factory-qa` with the real target and QA login, signed in on `test`, and a stand-in session that asks the read guard and drives the browser servers. No model runs.
  - 2026-12-07, `pnpm test:cloud factory/worker/test/qa-boundaries.cloud.test.ts`: 2 passed. The QA task refused a decoy `FACTORY_LEDGER_SECRET` with exit 2, naming it and not its value. The check's environment held `CLAUDE_CODE_OAUTH_TOKEN` and `FACTORY_QA_LOGIN` besides what ECS sets; it signed in. The read guard denied `/proc/self/environ` and allowed the input folder. The browser was blocked from `https://example.com/` (`net::ERR_BLOCKED_BY_CLIENT`), which the task itself reached. `file:///proc/self/environ` showed nothing. WebRTC to the IP of a STUN server that answered the task gathered no candidate.
  - The first run failed at the sign-in's last step, for a reason in `vocab`, not the factory. `GET /me` timed out after 10 seconds while the paused test database resumed, and the page then shows no email, so the wait for the username timed out. The second run, with the database awake, passed. A QA run right after a deploy finds the database awake, but `vocab`'s `/me` should survive a resume.
- [x] 9.3 The proof, on **trajectories CRUD**, the `vocab` work item the M4 doc plans after this change (section 12, row 3): an issue the owner files and labels, for signed-in pages that create, list, rename and delete trajectories. Before filing it, check that its schema change falls inside the build roles' writable paths. Once the work item reaches Build, the owner `/abort`s, pushes a commit that breaks one scenario on the mobile viewport only, and `/resume`s. Record the executions, times, turns and cost in `design.md`. Verify that:
  - QA signs in by the declared steps, fails the broken scenario on `mobile` and passes the rest on both viewports, and the report with screenshots is on the pull request
  - if the reviewer catches the break before QA, that is recorded, and a subtler mobile-only break is seeded in a second round
  - the fix round reopens the scenario's task, keeps `test`, and the second QA run is clean
  - the issue's last comment names the web URL and that the work item holds `test`
  - 2026-12-11, done (`design.md`, "Proof run"): `vocab` #46, change `add-create-list-rename-and-delete`, pull request #47. It escalated twice in Build (task 1.1, whose scenarios the contracts satisfied, and task 1.4, which task 1.3 had built), fixed by `add-contract-tasks`. Review approved, `test` was deployed and QA attempt 1 reported `issues`: every trajectories call answered "internal error" (`operator does not exist: uuid = text` in the Lambda's log; the unit tests' fake database cannot see it, and Review missed it). The owner's seed (a `whiteSpace: "nowrap"` row, commit `085ce24`) was hidden behind it. CheckQA then failed with `UnknownError`: `publish` asked S3 whether each screenshot was under `qa-evidence/`, where the worker may only write, so the HEAD got a 403. Fixed by copying every time, with a test of a write-only store. After the resume, QA round 1 failed the phone scenario on the seed and its fix round removed it, while Review missed the seed in rounds 1 and 2 (it found the uuid bug, with the owner's guidance, and a test gap); QA round 2 was clean. The screenshots on pull request #47 did not show: the worker stored them with no content type, so CloudFront served `application/octet-stream` and GitHub's image proxy dropped them. `S3Store` now sends a content type by extension.
- [x] 9.4 Update `CLAUDE.md`: the M4 status, QA under "Cloud runs" (the QA task, its log stream, its files under `qa/` and the published screenshots), and the QA login's parameter. Verify every command and path it names exists.
  - 2026-12-11: the M4 status (changes 2 and 3 proved, `add-contract-tasks` beside them), the test deploy no longer "not yet deployed", a QA bullet under "Cloud runs" (the task, its secrets and the QA login's parameter, CheckQA's routing, the files under `qa/` and `qa-evidence/`, the log streams), the `qa` stage and `factory-qa` in the repo map, and contract tasks under Build. Every path, command and name it cites was checked against the repository, the stack's outputs and SSM.

## Workflow follow-up

- Archive with M4's other changes when M4 exits, after `add-reviewer` and `add-test-deploy`, since the MODIFIED requirements here start from their text.
- If the proof shows 60 turns are too few, raise the line in `qa-explorer.yaml` or settle the fallback, one session per viewport, with the owner (D9).
