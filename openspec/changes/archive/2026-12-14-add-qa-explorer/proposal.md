# Proposal

## Why

After `add-test-deploy`, each reviewed change runs on the target's `test` environment, but nothing uses it: no one checks that the scenarios work in a browser before the owner reads the pull request. The reviewer reads code and never runs it. A UI bug that the unit tests miss, such as a button that does nothing on a phone, reaches the owner. This is M4's third change (`docs/m4-review-preview-qa-release.md`, section 5 and row 3 of section 12). M4's exit run needs QA to catch a seeded UI bug (section 14).

## What Changes

- **A `qa-explorer` role** (`claude-sonnet-5-5`, 60 turns, $1.50 per session, both set only in its YAML). It exercises the change's scenarios on the deployed `test` environment with the Playwright MCP server, on two viewports: desktop 1280×800, and mobile 390×844 with touch. It sees the issue, `proposal.md` and the delta specs, and never the diff or the code. It writes no file: its screenshots come from the browser server.
- **A QA task in its own container.** The browser runs JavaScript from an agent-written app, and Chromium runs without its own sandbox on Fargate. So QA follows the build container's pattern (ADR 0011):
  - its own image (the worker's base, Playwright, Chromium and the Playwright MCP server, all pinned)
  - only the model credential and the target's QA login in its environment
  - no GitHub token and no ledger access
  - its files under a new prefix of the artifact bucket that build, synth and deployer tasks cannot reach
- **The browser reaches only the test environment.** Playwright MCP's allowed origins come from `target.yaml`. For `vocab` these are its web and API origins, the Cognito sign-in domain, the Cognito issuer and the host of the managed login's scripts. Page content is data, never instructions.
- **The QA login.** The owner creates a user on the target's test environment and stores the credential in ceh's SSM (`/ceh/targets/<name>/qa-login`). Before the session, the QA task signs in with a fixed script that follows sign-in steps declared in `target.yaml`, and hands both browsers the signed-in state. The model never sees the password, and no target code takes part in the sign-in. A failed sign-in spends no model session.
- **`qa-report.json`**, a zod schema. For each scenario and viewport it holds a status (`pass`, `fail`, `blocked` or `skipped`), the steps, the screenshots and a note. It also has findings with a severity, as in a review, and a verdict, `clean` or `issues`. The worker refuses a report that leaves out a scenario or viewport, or names a screenshot that doesn't exist.
- **The flow after a good deploy.** CheckTest goes on to QA instead of ending. QA runs, then the worker records the report and decides:
  - `clean`: the work item is `pr-open` and keeps `test`, as after a deploy today.
  - `issues`: the failure classifier labels the report.
    - `bug` starts a **QA fix round**. The tasks whose scenarios failed are reopened and rebuilt with the QA findings as evidence. Then Review, the test deploy and QA run again.
    - `infra` deploys once more.
    - `design-flaw` and `spec-ambiguity` escalate.
  - At most 2 QA fix rounds. The third `issues` escalates. The work item keeps `test` through its fix rounds.
- **The report on the pull request.** Each QA run posts one comment: a table of scenarios × viewports, the findings, and the screenshots as images. The images are served from a CloudFront distribution in front of the artifact bucket's `qa-evidence/` prefix only, at an unguessable path, kept 180 days (D5).
- **Every escalation frees `test`.** In a QA fix round, Build and Review run while the work item holds `test`, so their escalations now free it too.
- **Commands and resuming.** In the new state `qa`, commands get the busy reply, `/abort` stops it and frees `test`, and `/status` names the QA rounds. A work item stopped in `qa` resumes at Review. One escalated on a QA report resumes as a fix round on that report's findings, as after a review.
- **Target config:** `origins` in the `test` environment, and `qa` with the viewports and the sign-in steps, if QA signs in. `targets/` stays config only.

Out of scope:
- acceptance, the owner's `/revise` as QA feedback, `/question` answered by the reviewer, rejection, release and production deploys (change 4)
- the e2e gate and Playwright in the build container (M4.5)
- the target provisioning its own QA login (M4.5)
- QA in local runs (D7): `--until pr` is unchanged
- checking screenshots against a design system (M5)
- one QA session per viewport, the fallback if the exit run shows 60 turns are too few (D9)
- a sign-in module of code per target: the steps are declared, and `targets/` holds no code
- a separate signed-out browser: both browsers start signed in, and signed-out scenarios are checked last
- changes in `vocab`, apart from the owner creating the QA user on `test`

## Capabilities

### New Capabilities

### Modified Capabilities
- `orchestration`: QA after the test deploy, QA fix rounds and their limit, the redeploy after an infrastructure failure in QA, the report and its screenshots on the pull request, freeing `test` on every escalation, the commands, `/status` and resuming in and after QA.
- `roles`: the `qa-explorer` role, the QA container and its boundaries (allowed origins, the login without the password in the session, no file writes), `qa-report.json`, the target's origins and QA settings, and the failure classifier labelling a QA report.

## Impact

- `factory/target`, `targets/vocab/target.yaml`: `environments.test.origins` and `qa`.
- `factory/artifacts`: `QaReport`, and the QA task's input, next and outcome files.
- `factory/roles`: `qa-explorer.yaml` and `.md`, `runsIn: qa`, MCP servers in the runner, and the classifier's QA overlay.
- `factory/ledger`: migration `0010_qa.sql` (`work_items.qa_rounds`) and its queries.
- `factory/orchestrator`: CheckTest's success path, a `check-qa` handler, QA fix rounds through Step and `reopenTasks`, the state machine, commands, `/status`, Adopt, and `freeTest` on every escalation.
- `factory/worker`: the `factory-qa` entry point with its scripted sign-in, and a `qa` stage in the Dockerfile.
- `infra`: the QA task definition and its role, the `qa/` and `qa-evidence/` prefixes, a CloudFront distribution with origin access control, the QA login parameter, and the state machine's permission to run the QA task.
- New dependencies, pinned: `@playwright/mcp` and the Playwright Chromium it drives, in the QA image only.
- Docs: a new ADR on the QA container; amendments to ADRs 0002, 0003, 0010, 0014, 0016 and 0017; the M4 doc, the brief and `CLAUDE.md`.
- **Needs the owner:** a QA user on `vocab`'s test environment, and its credential written to SSM.
- Tagged `large`: two capabilities, new infrastructure, a public distribution and a login credential.
