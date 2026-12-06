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

- [ ] 1.1 In a local container from the worker's base with `@playwright/mcp` and its Chromium (latest release), run as the non-root user with Docker's default seccomp and `--cap-drop ALL`, against a local fixture site on two hostnames. Check that Chromium starts with `--no-sandbox`, and how the allowed-origins option and a `--host-resolver-rules` rule each treat:
  - a navigation to another origin
  - a redirect to another origin
  - a subresource, a `fetch` and a worker on another origin
  - a `file:` URL

  Record the results and the versions chosen here. If a case leaves both layers open, stop and change `design.md`, decision 3, with the owner.
- [ ] 1.2 With the owner: create the QA user on `vocab`'s test environment, and write `/ceh/targets/vocab/qa-login` as a SecureString JSON (`username`, `password`) in the factory's account, keeping the password out of the shell history. Then sign in to `https://test.vocab.logtion.app` from the container of task 1.1 with no origin limit, and record every origin the sign-in loads. Record the list here; any origin beyond the four in `design.md`, "Target config", goes into it.
- [ ] 1.3 In the same container, with a throwaway script, follow the sign-in steps of `design.md`, "Target config", against `https://test.vocab.logtion.app` with the QA login, and save the storage state. Start a browser server on each viewport with `--isolated` and that state. Verify that:
  - the steps' roles and labels match the managed login page (correct them in `design.md` if not)
  - the app shows the QA user signed in on both viewports, and an API call it makes answers 200
  - with the browser tools of `design.md`, decision 12, no tool answer or snapshot holds the password or a token

  Record the results here. If the saved state does not sign the app in, stop and settle the sign-in with the owner.
- [ ] 1.4 Write a live test (small budget) that runs one Agent SDK session with two stdio Playwright MCP servers named `desktop` and `mobile`, `strictMcpConfig`, `tools: [Read]`, and `allowedTools` with Read and the browser tools of `design.md`, decision 12, named one by one. Verify the tools' names, that `browser_evaluate` and any other tool not pre-approved are denied under `dontAsk`, and that no other MCP server is loaded. Record the results here.

## 2. Target config, report schema and ledger

- [ ] 2.1 Write failing tests, then `environments.test.origins` and `qa` in `TargetSchema` and `targets/vocab/target.yaml` (`design.md`, "Target config", with task 1.2's origins). Amend ADR 0014. Verify `pnpm check` passes with the scenarios:
  - vocab's QA origins load
  - Origin with a path is refused
  - Origins without the web origin are refused
  - vocab's sign-in steps load
  - Sign-in step of an unknown kind is refused
  - Password outside a fill step is refused
- [ ] 2.2 Write failing tests, then `QaReport` in `factory/artifacts`, and the schemas of the QA task's `next.json`, `input.json` and `outcome.json` (`design.md`, "Files of a QA run"). Verify with the scenarios:
  - Clean verdict with a failed scenario is refused
  - Skipped scenario needs a reason
- [ ] 2.3 Write failing ledger tests, then `0010_qa.sql` (`work_items.qa_rounds`) and its queries, including the reset on an escalated `/resume`. Amend ADR 0003, with the `qa/` and `qa-evidence/` prefixes. Verify the tests cover counting a round, the reset, and an existing work item reading 0.

## 3. The role

- [ ] 3.1 Write failing tests, then `runsIn: qa` and `mcpServers` in `RoleConfigSchema`, with browser tools pre-approved by name only, and the runner's QA container rules (`design.md`, "Roles"). Verify with the scenarios:
  - QA explorer cannot write files
  - QA explorer cannot run page scripts
  - Worker refuses the QA explorer
  - QA container refuses another role
- [ ] 3.2 Write `factory/roles/qa-explorer.yaml` (`maxTurns: 60` and `maxBudgetUsd: 1.5`, D9) and `qa-explorer.md`, with tests that read the limits from the YAML. Verify with the scenario QA explorer has no Bash or web fetch.
- [ ] 3.3 Write failing tests, then the classifier's QA mode and `overlays/classify-qa.md`, with the label precedence of `design.md`, decision 8. Verify with the scenario QA report is data.
- [ ] 3.4 Write failing tests, then `qaFindings` in `BuildInput` and its fenced section in the test author's and the implementer's prompts. Verify with the scenario QA findings reach the implementer.

## 4. The QA task and its image

- [ ] 4.1 Write failing tests, then `factory-qa` (`design.md`, "The QA task", steps 1 to 6) with a fake runner, a fake sign-in browser and `FsStore`. Cover a session that fails, which still leaves an outcome, and that the state file is removed. Verify with the scenarios:
  - QA task refuses a factory credential
  - Failed sign-in names its step
  - QA input holds no diff
  - QA explorer cannot read outside its folders
- [ ] 4.2 Add the `qa` stage to the worker Dockerfile with task 1.1's versions, a unit test that pins them, and a docker test. Amend ADR 0010. Verify `pnpm test:docker` passes with the scenario QA image has the pinned browser server.
- [ ] 4.3 Write docker tests that start the browser servers as `factory-qa` configures them, in the QA image, against a local fixture site with an allowed and a disallowed hostname. Verify with the scenarios:
  - Navigation outside the origins is blocked
  - Redirect outside the origins is blocked
  - File URL is blocked
  - Mobile viewport has touch
  - Protected page opens signed in (the fixture site has a sign-in page on a second allowed hostname, and a page that shows the user only when signed in)
- [ ] 4.4 Write a live test in the QA image (small budget): `factory-qa` signs in to the fixture site by declared steps, then the QA explorer checks a signed-in page. Verify with the scenario Password is not in the transcript.
- [ ] 4.5 Write ADR 0019, QA in its own container (`design.md`, "Decisions that need an ADR"). Verify it records D4 to D6 and decisions 2 to 5, 12 and 13 of `design.md` with their alternatives, and the accepted risk of the browser without its own sandbox.

## 5. Worker states

- [ ] 5.1 Write failing tests, then CheckTest's new success path: no comment, the work item `qa`, the first QA attempt and its input written from the change's files at the reviewed head. Verify with the scenario Deployed change goes to QA.
- [ ] 5.2 Write failing tests, then CheckQA's recording, its report checks and its retries (`design.md`, "CheckQA", steps 1 to 3). Verify with the scenarios:
  - Second failed sign-in escalates
  - Report missing a viewport is refused
  - Screenshot that is not an image is refused
  - Third failed QA attempt escalates
  - QA stopped on its turn cap escalates at once
  - QA attempt is recorded with its cost
- [ ] 5.3 Write failing tests, then publishing the screenshots, the report on the pull request and the clean path (steps 4 and 5). Verify with the scenarios:
  - QA report is posted on the pull request
  - Repeated QA check posts the report once
  - Only the report's screenshots are published
  - Clean QA run is announced
- [ ] 5.4 Write failing tests, then the classification and every route of step 6 but the fix round. Verify with the scenarios:
  - QA report is classified with one label
  - QA infra failure deploys again
  - Second QA infra failure escalates
  - QA spec ambiguity escalates
  - Third QA bug escalates
- [ ] 5.5 Write failing tests, then the QA fix round: `reopenTasks` for a QA attempt with the `Factory-QA` trailer, Step's findings for a task a QA attempt reopened, and `freeTest` in `escalateWith`. Amend ADR 0017. Verify with the scenarios:
  - Failed scenario reopens its task
  - QA fix round keeps test
  - Escalation in a QA fix round frees test
- [ ] 5.6 Update `docs/m4-review-preview-qa-release.md` (sections 2, 5, 10 and 11: QA after CheckTest, the fourth status, the label precedence, `design-flaw` escalating, `test` held through a fix round, the scripted sign-in instead of the login given to the role) and the brief (sections 3, 4 and 7). Verify the doc's section 5 matches `design.md`, decisions 1 to 13.

## 6. Commands and resuming

- [ ] 6.1 Write failing tests, then `qa` in the busy states, `/status`'s QA rounds and last verdict, and `/abort` during QA. Verify with the scenarios:
  - Command during QA gets the busy reply
  - Status during QA
  - Abort during QA stops the QA task
- [ ] 6.2 Write failing tests, then Adopt's `qa` entry, `qaEscalation` and its fix-round resume, and the `/resume` that needs text. Amend ADR 0016. Verify with the scenarios:
  - Resume after an abort in QA deploys again
  - Resume after a QA escalation starts a fix round
  - Resume after a QA escalation needs guidance

## 7. State machine and stack

- [ ] 7.1 Write failing tests, then QA and CheckQA in `state-machine.ts`, its diagram and exit code 23 (`design.md`, "Flow"). Amend ADR 0002. Verify the tests cover every route of the flow, the QA task's crash retries and timeout, that states pass only pointers, and the scenario QA fix round is reviewed and deployed again.
- [ ] 7.2 Write failing tests, then the QA task definition and its role, the worker's access to `qa/*` and `qa-evidence/*`, the distribution with origin access control and its bucket policy, the QA login parameter, `FACTORY_QA_EVIDENCE_URL`, and the state machine's permission to run the QA task. Verify with the infra scenarios:
  - QA task holds only the model credential and the QA login
  - Build task cannot forge a QA report
  - Distribution serves only QA evidence

## 8. Gates

- [ ] 8.1 Run `pnpm gates coverage --change add-qa-explorer --tests factory --tests infra`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.

## 9. In the cloud

- [ ] 9.1 `pnpm infra:diff` with the owner, with no execution running. Verify it shows new images, the QA task definition and its role, the distribution, the bucket policy and the state machine, and no replacement of a stateful resource. Deploy once the owner confirms it.
- [ ] 9.2 Write and run a cloud test (`pnpm test:cloud`) that runs the QA boundary check in a Fargate task of the QA task definition, against `test.vocab.logtion.app`. Verify with the scenario QA boundaries hold on Fargate.
- [ ] 9.3 The proof, on **trajectories CRUD**, the `vocab` work item the M4 doc plans after this change (section 12, row 3): an issue the owner files and labels, for signed-in pages that create, list, rename and delete trajectories. Before filing it, check that its schema change falls inside the build roles' writable paths. Once the work item reaches Build, the owner `/abort`s, pushes a commit that breaks one scenario on the mobile viewport only, and `/resume`s. Record the executions, times, turns and cost in `design.md`. Verify that:
  - QA signs in by the declared steps, fails the broken scenario on `mobile` and passes the rest on both viewports, and the report with screenshots is on the pull request
  - if the reviewer catches the break before QA, that is recorded, and a subtler mobile-only break is seeded in a second round
  - the fix round reopens the scenario's task, keeps `test`, and the second QA run is clean
  - the issue's last comment names the web URL and that the work item holds `test`
- [ ] 9.4 Update `CLAUDE.md`: the M4 status, QA under "Cloud runs" (the QA task, its log stream, its files under `qa/` and the published screenshots), and the QA login's parameter. Verify every command and path it names exists.

## Workflow follow-up

- Archive with M4's other changes when M4 exits, after `add-reviewer` and `add-test-deploy`, since the MODIFIED requirements here start from their text.
- If the proof shows 60 turns are too few, raise the line in `qa-explorer.yaml` or settle the fallback, one session per viewport, with the owner (D9).
