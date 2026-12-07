# M4 Review, test deploy, QA and release

Settled with the owner on 27 November 2026 (section 13). Brief section 7 points here, and brief section 8 records the decisions. They go to ADRs when the first change starts. The first change, `add-reviewer`, settled the rest of Review in its `design.md` ("Decisions") and in ADR 0017. The second, `add-test-deploy`, settled the test deploy with the owner on 3 December 2026 (section 13) and in ADR 0018: there is no ReleaseTest, and no deploy fix rounds.

## 1. Why, and what changed since the brief

In M3.5 a work item ends at a pull request that no one but the owner has looked at. No agent reviews the whole diff, nothing runs the app, and nothing happens after the merge: the change stays active in `openspec/changes/`, and `openspec/specs/` never learns about it. M4 closes the loop from pull request to production:

- a fresh-context **reviewer** checks the whole change
- the change is **deployed to a test environment**
- a **QA explorer** exercises its scenarios in a browser
- the **owner accepts** it
- the factory **releases** it to production and **archives** the change

The brief's M4 was written when the factory and the app shared one repository. Three things have changed since:

- **No preview stack per pull request.** The target has one long-lived `test` environment, holding one work item at a time (section 4). For `vocab`: `test.vocab.logtion.app` and `api.test.vocab.logtion.app`, deployed from a `test` branch that is `master` plus one feature branch.
- **The app's base is hand-built in the target.** No role may write manifests or install packages, so the frame every feature fills in was built by the owner in `vocab` as the OpenSpec change `add-app-foundations`. That covers the packages, dependencies, CDK app, environments and database. `vocab` documents it in its own words (its ADRs 0006 and 0007) and knows nothing about ceh. This doc covers only ceh's side.
- **The target has its own AWS account** (`vocab`: 100159507559), bootstrapped to trust the factory's account (943081072466) in eu-central-1. The factory deploys there and nowhere else.

## 2. The flow after M4

```
… Plan ─▶ BuildTasks ─▶ Review ──changes-requested──▶ Fix ─▶ Review
                          │ approve                      (reopened tasks, max 2 rounds)
                          ▼
                    OpenPullRequest
                          ▼
                    AcquireTest  (waits while another work item holds test)
                          ▼
                    PrepareTest ─▶ SynthTest ─▶ DeployTest ─▶ CheckTest   (merge, push test, synth, deploy, smoke)
                          │ a failed deploy: infra once more, anything else escalates
                          ▼
                          QA ─▶ CheckQA ──bug──▶ Fix ─▶ Review ─▶ DeployTest ─▶ QA
                          │ clean   (max 2 rounds; infra deploys once more; design-flaw and spec-ambiguity escalate)
                          ▼
                 AwaitAcceptance ── /revise ──▶ Fix ─▶ Review ─▶ DeployTest ─▶ QA
                    │ /approve        │ pull request closed unmerged
                    ▼                 ▼
                 Release           Rejected
                    ▼                 ▼
                  Done              Done      (test is freed: a lock release, nothing deployed)
```

- The **pull request is opened after Review approves**, not before. The owner never sees a pull request the reviewer would have sent back.
- **The test environment is held from AcquireTest until the work item's issue closes** (a merge closes it), or it is rejected, aborted or escalated. It is held through a QA fix round's Build and Review too, so the change being fixed is not replaced; every escalation, in any state, frees it. Every earlier state runs for any number of work items in parallel, as today. Freeing `test` deploys nothing: it keeps the last deployed change until the next deploy. Until change 4, a work item whose QA is clean is `pr-open` and holds `test` while the owner reads its pull request.
- **QA follows a good deploy at once.** CheckTest does not comment; the owner hears once, when QA has run (section 5).
- **Every fix goes through the same path:** the build loop, then Review, then a fresh test deploy and QA. A fix never skips a check that came before it. A failed test deploy is not a fix round: it escalates, and `/resume` after the owner's fix goes through Review again.

## 3. Reviewer

- **Role:** `reviewer`, `claude-sonnet-5-5`, Read, Grep and Glob only, in the worker. No writable paths, 25 turns, $1.50 per session (doubled from $0.75 on 4 December 2026). It has no Bash, so it never runs the code it reads.
- **Input**, as files the runner writes into a read-only scratch folder beside the clone, never as transcripts:
  - the change's diff from the merge base with the default branch to the branch head
  - `proposal.md`, the delta specs, `design.md`, `tasks.md` and the contracts
  - the last `gates.json` of each task
  - the issue
- **What it checks:**
  - the diff against the delta specs' scenarios, `design.md` and the contracts
  - tests that prove what their scenario says
  - code outside the tasks' files, and dead or duplicated code
  - for infrastructure changes, the target's own isolation rules as its ADRs state them. For `vocab`: nothing in `test` may reach `prod`'s database, secrets or stacks, and nothing in `infra/src/base/` changes (ADR 0006 in `vocab`).

  ADR 0006 in `vocab` rests on this check: the reviewer runs before any test deploy.
- **Output:** the existing `ReviewResult`, with `verdict` (`approve` or `changes-requested`) and `findings` (`severity` `blocker`, `major` or `minor`, a file, and the text). M4 adds two fields to each finding:
  - `task`: the task id the finding belongs to, from `tasks.json`, or `null`
  - `kind`: `code` or `test`
- **Changes requested:** the classifier labels the findings, as the brief says for a review verdict.
  - `bug`: a **fix round**. The tasks the findings name are reopened and built again through Step with the findings as evidence: the test author first if any finding is `kind: test`, then the implementer, then the gates. Findings with no task reopen the plan's last task.
  - `design-flaw`: back to Design, as from the build loop.
  - `spec-ambiguity`: escalates to the owner.
- **Limits:** at most 2 review rounds per work item; the third `changes-requested` escalates. Minor findings alone never request changes: the schema already refuses that.
- **Where it shows:** the findings are posted on the pull request as one review with the event `COMMENT`. A bot review never counts as an approval. The verdict is recorded in the ledger and summarised in the pull request's body.

## 4. The test environment

### Holding it

- A ledger table **`environments`** has `(repository, name)`, `holder` (a work item, or null), `held_since`, and a FIFO **queue**, `environment_queue`, of waiting work items, each with its task token (migration 0009, ADR 0003).
- **AcquireTest** is a `waitForTaskToken` worker task with no timeout, so waiting costs nothing.
  - If `test` is free, the work item takes it and the token is sent at once.
  - Otherwise the work item queues, and the issue gets one comment naming the holder and how `test` is freed.
  - Freeing `test` hands it to the first in the queue whose execution still lives, through the same code.
- **What frees it:**
  - the issue closing (merging the pull request closes it); a `pr-open` work item stays `pr-open`
  - Rejected (the pull request was closed unmerged; change 4)
  - `/abort`, which also applies to a `pr-open` work item that holds `test`
  - an escalation of the holder: in PrepareTest, CheckTest, or the `escalate` task after a crash

  A work item that stops while it waits leaves the queue. A resumed work item goes through Review again and queues again. The owner's "one work item in test at a time" is this lock; nothing else waits on it.
- **Freeing `test` is only a lock release** (owner, 3 December 2026). This doc first had a ReleaseTest state that reset `test` to the default branch and deployed it; it was removed as overengineered, since every deploy starts from the default branch anyway. An aborted or rejected change stays live on `test` until the next deploy.

### Deploying it

1. **PrepareTest, in the worker.** Only the holder, and only its reviewed head: the change branch's head must be the commit the approving review read, or the work item escalates (the owner may push while it waits). In a detached worktree at the default branch's head, the worker merges that commit with `--no-ff` as `ceh-app[bot]`, writes the deploy's `input.json` and `next.json`, and force-pushes the merge commit to `test` (`Forge.pushCommit`, the only push that forces).
   - A merge conflict escalates with the conflicting paths, pushing nothing. The owner resolves it on the feature branch, then `/resume`s.
   - `test`'s ruleset forbids updates and force pushes; `ceh-app` is its one bypass actor.
2. **SynthTest, in a synth task.** The target's build image with **no secrets at all**: no model key, no GitHub token, no ledger; it refuses to start with one. It clones `test` at the pushed commit with no token, runs the target's install and its `synth` command (`vocab`: `pnpm infra:synth --env test --out <dir>`), and uploads the assembly as an archive with its outcome. Synth is agent-written code, so it runs where there is nothing to steal.
3. **DeployTest, in a deployer task.** The worker image's `deployer` stage, with the factory's pinned `aws-cdk` CLI and nothing from the target. It unpacks the archive (regular files and folders only), then **checks the assembly** before anything is deployed:
   - only the artifact types a CDK app of the target's makes, and no `missing` context
   - exactly the stacks the target lists (`vocab`: `VocabApp-test`), each in the target's account and region; role ARNs in that account only
   - file assets inside the assembly with no `executable`, and no Docker images

   It waits up to 30 minutes for a stack still busy from an aborted deploy, then runs `cdk deploy --app <dir> <stacks> --require-approval never --no-notices` in an empty folder. No outputs file is read: the worker never uses a stack's outputs.
   - Its task role may only read the deploy's files and write its outcome, and assume the target account's CDK deploy and file-publishing roles in the target's region.
   - It holds no GitHub token, no ledger access and no model key, and runs no repository code.
4. **CheckTest, in the worker.** It reads both outcomes, then asks the target's smoke URL, a literal `https` URL in `target.yaml` (`vocab`: `https://api.test.vocab.logtion.app/health`), every 5 seconds for up to 2 minutes, following no redirect. It passes once the answer is 200 with a JSON `commit` equal to the pushed commit.
   - **Passed:** the work item is `pr-open` and holds `test`; the issue and the pull request each get one comment with the web URL, the commit and how `test` is freed.
   - **Failed:** the failure classifier labels it (the log fenced as untrusted data). `infra`, or a task that left no outcome, deploys once more after 60 seconds. Anything else, a second infra failure, or a refused assembly (never classified) escalates: one comment with the step, the commit, the label and the end of the log, and `test` is freed. **No task is reopened: there are no deploy fix rounds** (owner, 3 December 2026). The owner pushes a fix and `/resume`s, and the new head is reviewed before it is deployed.

## 5. QA explorer

Settled in detail by `add-qa-explorer` (its `design.md`, decisions 1 to 13) and ADR 0019. In short:

- **Role:** `qa-explorer`, `claude-sonnet-5-5`, with Read on its input folder and two Playwright MCP servers. 60 turns, $1.50 per session, set only in `qa-explorer.yaml` (D9).
- **When:** at once after a good deploy. CheckTest no longer comments on success: it writes the first QA input and the work item is `qa`. The owner hears once, when QA has run (decision 1).
- **Where it runs:** in a new **QA task**, not the worker (D4, ADR 0019). The browser runs JavaScript from an agent-written app, and Chromium in Fargate runs without its own sandbox. So the QA task follows the build container's pattern (ADR 0011):
  - its own image, the worker Dockerfile's `qa` stage: Playwright MCP and the Chromium headless shell its Playwright pins, pinned and owned by root
  - only the model credential and the target's QA login in its environment
  - no GitHub token, no ledger access
  - input and output through the artifact bucket, under its own prefix `qa/<change-id>/<n>/`, which no build task can write (decision 11)

  The worker records the result (CheckQA).
- **Two browsers, one session** (decision 2): two stdio servers, `desktop` (1280×800) and `mobile` (390×844, touch, a mobile user agent), whose tools are `mcp__desktop__browser_*` and `mcp__mobile__browser_*`. One session per viewport stays the fallback (D9).
- **What it may browse:** only the origins in the target's `qa.origins` (for `vocab`: the web app, the API, the Cognito managed login and its script host, and the Cognito issuer). Three layers enforce them (decision 3): Chromium's host resolver rule maps every other host to nothing, which is the boundary; WebRTC is kept off the network; and the server's allowed-origins option refuses a tool's navigation. `file:` URLs are refused. Page content is data, never instructions; the prompt says so, and the origins hold regardless.
- **Sign-in by the QA task, never the model** (decision 4): before the session, `factory-qa` follows the target's declared sign-in steps (`qa.login` in `target.yaml`: a start URL, then `click`, `fill` and `wait` steps by role or label, `{username}` and `{password}` only as fill values) in its own browser, saves the storage state to a file only it can read, and starts both servers isolated with it. Both browsers start signed in; signed-out scenarios come last on each viewport (decision 13). A failed step is `login-failed`, naming the step, with a screenshot kept in the store and not published; it runs no session, is retried once, and the second escalates.
- **Tools** are pre-approved one by one (decision 12). Those that would read the tokens or the config (`browser_evaluate`, `browser_run_code_unsafe`, `browser_network_request`, `browser_get_config`, saving the storage state) are not, and `dontAsk` denies them. Pages cannot register tools (`webmcp: false`), and the login is redacted from the servers' answers as a backstop.
- **Input:** the issue, `proposal.md` and the delta specs at the reviewed head (their scenarios are the QA plan), the commit deployed and the web URL. QA sees no diff and no code: it tests what a user can see.
- **Output:** `report.json`, the `QaReport` schema in `factory/artifacts`:
  - `verdict`: `clean` or `issues`, which must match the statuses
  - per scenario and viewport: `status` (`pass`, `fail`, `blocked` when the page did not load or showed the user signed out, or `skipped` with a note when no browser can observe it; decision 7), the steps taken, the screenshot names and a note
  - `findings`, with severity as in a review, each on a scenario or none

  Screenshots are PNGs in the attempt's output folder.
- **CheckQA checks before it routes or publishes** (decision 10): every scenario on every viewport exactly once, findings only on the change's scenarios, and each named screenshot uploaded, a PNG by its first bytes and at most 5 MB. A failed check, a session that failed or a task that left no outcome is retried with its evidence, up to 3 attempts per QA run; a session stopped on its turn cap or budget escalates at once.
- **Issues:** the classifier labels the report once, with the precedence `spec-ambiguity`, `design-flaw`, `infra`, `bug` (decision 8). `flaky` counts as `infra`, and a failed classifier as `bug`.
  - `bug`: a fix round. The tasks whose `tasks.json` entries name a failed or blocked scenario are reopened (one naming none reopens the last task), with the trailer `Factory-QA`; the implementer rebuilds them with their QA findings, then Review, then the test deploy and QA again (decision 9).
  - `infra` (the environment did not answer): deployed again after a wait, once per QA round; the second escalates.
  - `design-flaw` and `spec-ambiguity` escalate. Going back to Design while holding `test` would hold it for hours, and QA sees no design.
  - At most 2 QA rounds (`work_items.qa_rounds`); the third report labelled `bug` escalates.
- **`test` is held through a QA fix round** (decision 5): the work item keeps it through Build and Review, AcquireTest lets it through at once, and the others keep waiting. Every escalation, in any state, frees `test` (decision 6).
- **The report on the pull request:** one comment per accepted report, with a table of scenarios × viewports, the notes and findings fenced as untrusted data, and the screenshots the report names as images. They are copied to `qa-evidence/<128 random bits>/<viewport>-<k>.png`, named by the worker, and served by CloudFront from that prefix only, kept 180 days (D5). A repeated CheckQA posts the report once.
- **Clean:** the issue gets one comment with the web URL, the commit, the verdict and how `test` is freed, and the work item is `pr-open`, holding `test` (until change 4).
- **The QA login:** the owner creates a user on the target's test environment (D6), kept in ceh's SSM as `/ceh/targets/<name>/qa-login`, a SecureString JSON `{ "username", "password" }`, the QA task's only secret besides the model credential.

## 6. Acceptance

- **AwaitAcceptance** is a `waitForTaskToken` state, like the approvals. The factory comments on the issue and the pull request with:
  - the test URL
  - the review summary
  - the QA report
  - the cost so far
  - the commands that apply: "Try it on `<test URL>`. Reply `/approve` to release it, `/revise` with what to change, or close the pull request to reject it."
- **`/approve`** (owner only, as always) accepts, and the execution goes on to Release.
- **`/revise <text>`** is the owner's own QA feedback. It goes to the classifier like a QA finding: a fix round with the comment as evidence, then Review, DeployTest, QA, and acceptance is asked again. At most 5 revisions, as for proposals.
- **`/question`** is answered by a read-only session of the reviewer, about the change as built: the same mechanism as M3.5's, with the same limits.
- **Closing the pull request unmerged rejects** the work item. The webhook gains `pull_request.closed`, and the work item becomes `rejected`, which frees `test`.
- **Merging by hand** is treated as `/approve` (the webhook sees `pull_request.closed` with `merged: true`). Release then archives in a follow-up pull request, since the archive commit can no longer go on the branch (section 7).
- **Auto-merge** for small changes (brief section 8) moves to M4.5: in M4 every change waits for the owner.

## 7. Release

1. **Archive, on the branch.** The worker runs `openspec archive <id> --yes` on the feature branch, with the target's pinned OpenSpec, as the gates do. It commits `chore(<id>): archive the change` and pushes. The pull request then carries its own archive, and master never holds a shipped change that is still active.
2. **Merge, by the factory.** The worker waits for the pull request's required checks (the target's CI) on that commit, then merges it with a merge commit. `vocab`'s master requires a pull request and its `check` status, with no approving review, so `ceh-app[bot]` can merge once CI is green. A red CI after the archive escalates.
3. **Deploy production.** The synth task synthesises the default branch's merge commit for `prod`, the deployer deploys it, and the worker runs the smoke check.
   - A failed production deploy escalates at once, with no retry. CloudFormation rolls the stack back, but master already holds the change, so the owner decides.
   - `/resume` retries the deploy.
4. **Report.** A comment on the issue: released, the production URL, the commit, and the final cost per role. The work item becomes `released`, and the issue is closed by the merge (`Closes #n`).
5. **`test` is freed** (section 4): the merge closed the issue.

If the pull request was merged by hand, step 1 becomes a follow-up pull request `archive-<id>` that the factory opens and merges once CI is green. The production deploy waits for that merge.

The retro role stays in M7.

## 8. Target config

`targets/<name>/target.yaml` gains `environments`. `add-test-deploy` settled the account, the region and `test` (ADR 0014); `origins`, `prod` and `qa` are still a sketch for changes 3 and 4:

```yaml
environments:
  account: "100159507559"
  region: eu-central-1
  test:
    branch: test
    synth: pnpm infra:synth --env test --out {out}
    stacks: [VocabApp-test]
    smoke: https://api.test.vocab.logtion.app/health
    web: https://test.vocab.logtion.app
    origins: [https://test.vocab.logtion.app, https://api.test.vocab.logtion.app]
  prod:
    synth: pnpm infra:synth --env prod --out {out}
    stacks: [VocabApp-prod]
    smoke: https://api.vocab.logtion.app/health
qa:
  viewports: [desktop, mobile]
  login: true        # the credential is in ceh's SSM, /ceh/targets/vocab/qa-login
```

`vocab`'s writable paths follow its new layout (`add-app-foundations`). This is needed before its first M4 work item, and goes with the first change:

- **Implementer:** `app/*/src/**` except `app/contracts/**`, plus `infra/src/app-stack.ts` and `infra/src/app/**`. Never `infra/src/base/**`, `infra/bin/**`, `infra/config.ts` or `infra/scripts/**`.
- **Test author:** `app/*/test/**` and `infra/test/**`.
- **Unit tests:** `unitTestPath` becomes a list (`app/`, `infra/`), so the gates run the infra tests too. The coverage gate reads them from Vitest's report.

The loader's existing checks apply to the new commands: plain words, no shell. The synth command holds `{out}` once; the URLs are literal `https` URLs, never a stack output, since outputs come from an agent-written template; and the `test` branch is never the default branch.

## 9. Infrastructure in ceh

- **New task definitions:**
  - `synth`: the target's build image, no secrets
  - `deployer`: its own image and role
  - `qa`: its own image, the model key and the QA login

  Each has a role that reaches only its own files. The deploy's files are under `deploys/<change-id>/` in the artifact bucket, which a build task cannot reach: synth may read the deploy's input and write its synth outputs, the deployer may read the deploy's files and write its outcome. The deployer's role may additionally assume `cdk-hnb659fds-deploy-role-<account>-<region>` and `cdk-hnb659fds-file-publishing-role-<account>-<region>` in the target account, and nothing else. Synth and the deployer run in the build security group, which the ledger does not admit.
- **New images:** `deployer` (a stage on the worker image, with the pinned `aws-cdk`) and `qa` (with Playwright and Chromium), assembled like the build image (ADR 0010). Synth has no image of its own: it is the target's build image with another entry point. The deployer's CLI version must stay at least as new as the target's `aws-cdk-lib`. `vocab` pins both to ceh's versions, and an upgrade is agreed in both repositories.
- **The state machine** gains Review, OpenPullRequest (moved after Review), AcquireTest, PrepareTest, SynthTest, DeployTest, CheckTest and WaitDeploy (exit 22: deploy again after an infrastructure failure), QA, AwaitAcceptance, Release and Rejected. There is no ReleaseTest (section 4). The fix-round Choices go back into BuildTasks with the reopened task ids.
- **The webhook** subscribes to `pull_request` events (`closed`), and the GitHub App gains that subscription. The App's existing permissions cover pushing `test`, merging and reviews. Reading CI status needs `checks: read` and `statuses: read`, which the first change verifies.
- **Repository settings in the target, by the owner:** the `test` branch, under a ruleset that forbids updates, force pushes and deletion, with the `ceh-app` App as its one bypass actor (set and checked on 6 December 2026, ADR 0009).
- **Cost:** three more task kinds per work item, each a Fargate start of about a minute. A test deploy with CloudFront updates takes a few minutes. Model spend grows by a review (about $0.50) and a QA run (about $1.50) per round. That is an estimate, and not charged per token while cloud runs use the subscription (ADR 0006, amendment of 4 December 2026): it counts towards the plan's usage limits and the $20 per work item. In `api-key` mode it is real money, inside the $5 per work item, though tighter.

## 10. Ledger

- Work item states gain `reviewing`, `awaiting-test`, `deploying-test`, `qa`, `awaiting-acceptance`, `releasing`, `released` and `rejected`. `stopped_in` (M3.5) covers each of them for `/resume`.
- New: `environments` and its queue (section 4).
- Attempts for `reviewer` and `qa-explorer`, and one `deploy` attempt per test deploy, in state `deploying-test`, whose failure reason names the step (`synth-failed`, `assembly-refused`, `deploy-failed`, `smoke-failed`, `no-outcome`) and whose result is the deployed commit. Their files (`review.json`, `qa-report.json`, a deploy's input, assembly and outcomes) are in the artifact bucket.
- A `qa-explorer` attempt per QA attempt, in state `qa`, opened by the worker when it writes the attempt's input, with the report as its result, its messages and cost replayed from `messages.jsonl`, and the classifier's label on it. A failed sign-in closes it `login-failed`, with no messages and no cost. Its files are under `qa/<change-id>/<n>/` in the artifact bucket, and the published screenshots under `qa-evidence/`. A task reopened by QA names the QA attempt in `reopened_by`.
- `review_rounds` and `qa_rounds` per work item, for the limits. `qa_rounds` counts the reports labelled `bug` since the start or since a `/resume` of an escalation.
- An approval kind `acceptance`, with outcomes `approved`, `revise`, `rejected` and `merged-by-hand`.

## 11. Owner commands in the new states

| State | `/approve` | `/revise` | `/question` | `/abort` | `/resume` |
| --- | --- | --- | --- | --- | --- |
| `reviewing`, `deploying-test`, `qa`, `releasing` | busy reply | busy reply | busy reply | stops (frees test) | "running" |
| `awaiting-test` | "nothing awaits; waiting for test, held by #n" | same | same | stops, leaves the queue | "running" |
| `pr-open`, holding `test` (until change 4) | "the pull request is open" | same | same | frees test; the work item is `aborted` | "the pull request is open" |
| `awaiting-acceptance` | accepts | a fix round | answered by the reviewer | stops, frees test | "running" |
| `released`, `rejected` | "done" | "done; open a new issue" | "done" | "nothing runs" | "done" |

`/status` names the state, the review and QA rounds and the last QA verdict, whether the work item holds `test` (with the web URL) or waits behind its holder, and the cost so far. A work item stopped at or after its test deploy, in QA included, resumes at Review (ADR 0016). A work item escalated on a QA report (a third `bug`, `design-flaw` or `spec-ambiguity`) resumes as a fix round on that report, and its `/resume` must say what the builders should change; `/resume` after a failed sign-in or a QA limit deploys and runs QA again.

## 12. Delivery: four OpenSpec changes in ceh, then M4.5

| # | Change | Scope | Proves | `vocab` workload that can run after it |
| --- | --- | --- | --- | --- |
| 1 | `add-reviewer` | the `reviewer` role, Review and fix rounds (reopened tasks), OpenPullRequest after Review, `pnpm factory run --until pr` (with Review), role limits named on escalation, `vocab`'s new writable paths and test paths, `CLAUDE.md`'s `AWS_PROFILE=ceh` | a seeded bug in a branch is sent back and fixed in the cloud | **auth with Cognito** (`large`): up to a reviewed pull request, merged by hand, archived by hand |
| 2 | `add-test-deploy` | environments in `target.yaml`, the lock and its queue, the `test` branch, the synth task, the deployer image and task with its assembly check, the smoke check, freeing `test` as a lock release (no ReleaseTest, no deploy fix rounds); ADR 0018 on deploying agent-written infrastructure | a work item's change on `test.vocab.logtion.app`, and `test` freed for the next work item when its issue closes | — |
| 3 | `add-qa-explorer` | the QA image and task, Playwright MCP with allowed origins, `qa-report.json`, screenshots on the pull request (served by a CloudFront distribution in front of the artifact bucket's `qa-evidence/` prefix only), QA rounds, the QA login; an ADR on the QA container | QA passes a scenario and fails a broken one on both viewports | **trajectories CRUD** |
| 4 | `add-acceptance-release` | AwaitAcceptance and its commands, Rejected, the archive commit on the branch, the factory's merge, the production deploy, `released` | the exit run (section 14) | **upload of `vocab.db`** with a minimal UI, as the exit run |

Each change is archived when M4 exits, as in M3.5. Changes 2 and 3 can be built in either order after 1. Change 4 needs both.

**M4.5** (proposed, settled when M4 exits):
- the e2e gate: Playwright tests in the build container against the local Vite build, and `app/e2e/` in the coverage gate
- a deterministic template check before every deploy: no IAM trust outside the account, no access to the other environment's secrets, only allowed resource types. This narrows the risk `vocab` accepted in its ADR 0006
- auto-merge for `small` changes on an approving review and a clean QA report (brief section 8)
- the target's QA login provisioned by the target itself instead of by hand

Not M4.5: a stage environment (owner, 27 November 2026: not now).

## 13. Decisions

Settled with the owner on 27 November 2026:

- [x] One long-lived `test` environment and branch instead of a preview per pull request; one work item in `test` at a time, with every other stage free to run in parallel.
- [x] ~~`test` is reset to `master` after each merged or rejected work item~~ (replaced on 3 December 2026, below), and its database is rebuilt on every deploy.
- [x] The target's base (packages, dependencies, environments, database) is built by hand in the target, as `vocab`'s `add-app-foundations`.
- [x] The target has its own AWS account; the factory deploys there with roles it assumes, never in its own account. `test` and `prod` share that account (an accepted risk in `vocab`'s ADR 0006).
- [x] Synth runs without credentials; the deploy runs only an assembly, with ceh's pinned CDK CLI.
- [x] Preview database (brief section 8): one cluster with one database per environment. The `test` database is rebuilt on every deploy.
- [x] Auth is built by the factory, as M4's first `vocab` work item.
- [x] The e2e gate waits for M4.5.

Then, from the open list:

- [x] **D1. Pull request after Review:** it opens only once Review approves.
- [x] **D2. Fix rounds reopen tasks:** the tasks the review, QA or the owner names are reopened and rebuilt through Step with the findings as evidence. At most 2 review rounds and 2 QA rounds. No "fix" task is appended.
- [x] **D3. Acceptance is `/approve`, and the factory merges.** The archive goes on the branch, and auto-merge later only skips the wait. A hand merge counts as `/approve`, with the archive in a follow-up pull request.
- [x] **D4. QA in its own task**, with only the model key and the QA login.
- [x] **D5. Screenshots** at a public, unguessable path in the artifact bucket behind CloudFront, kept 180 days.
- [x] **D6. The QA login** is created by the owner on the target's test environment and kept in ceh's SSM. M4.5 lets the target provision it.
- [x] **D7. Local runs stop at Review** (`--until pr`, which now includes Review and opens the pull request only once Review approves; the name `pr` stays, owner, 27 November 2026, in add-reviewer's planning). Test deploy, QA and release run in the cloud only. The reason is the lock: who holds `test` is in the ledger, and a local run's ledger can't see the cloud's, so a local and a cloud run could both reset and deploy `test`. QA's browser would also run agent-written code beside the laptop's credentials. Local test deploys would need a lock both can see (a GitHub check on `test`, or a DynamoDB item); not planned.
- [x] **D8. Four changes** in the order of section 12, with `vocab`'s auth work item after change 1.
Settled with the owner on 3 December 2026, in `add-test-deploy`'s planning (ADR 0018):

- [x] **A deployed work item keeps `test` until its issue closes.** A merge closes it; `/abort` frees it for a pull request closed unmerged. Rejected: freeing `test` right after the smoke check, so the owner could never try the change; and the `pull_request.closed` event now, which is change 4's.
- [x] **Freeing `test` is only a lock release; there is no ReleaseTest.** The next deploy starts from the default branch anyway. Cost: an aborted change stays live on `test` until the next deploy.
- [x] **A failed deploy escalates; there are no deploy fix rounds.** Only `infra` is deployed again, once. A CloudFormation error names no plan task; fix rounds can come later if deploys fail often.
- [x] **The deployer checks the assembly, including a list of allowed stacks.** Without it, an agent-written stack named `VocabApp-prod` would be deployed over production.

- [x] **D9. Per-session budgets:** reviewer $0.75 ($1.50 since 4 December 2026) and 25 turns, QA explorer $1.50 and 60 turns, measured in the exit run. **They must be easy to change:** each limit is one line in its role's YAML (`maxTurns`, `maxBudgetUsd`), as for every role today, and nothing else holds it. No code, test or prompt repeats a number; tests read the YAML. When a session stops on a limit, the escalation and the summary name the role, the limit and its value, so it's clear which line to raise. A change takes effect with the next image deploy. If the exit run shows QA's 60 turns are too few, the fallback is one QA session per viewport.

## 14. Exit

On a fresh `vocab` issue (the upload of `vocab.db` with a minimal UI), in the cloud, after all four changes:

1. **The seeded bug.** The work item runs to the end of Build. The owner `/abort`s it, pushes a commit with a deliberate UI bug to the feature branch (for example, the upload button does nothing on the mobile viewport), and `/resume`s it.
2. **Caught.** The reviewer or the QA explorer catches the bug. A fix round removes it, and a second QA run is clean on both viewports.
3. **The lock.** While the work item holds `test`, a second labelled issue that reaches AcquireTest waits, and gets `test` when the first is freed.
4. **Owner QA.** The owner tries the feature on `test.vocab.logtion.app`, sends one `/revise`, and then `/approve`s.
5. **Released.** The factory archives the change on the branch, merges once CI is green, deploys `prod`, and the smoke check passes on `api.vocab.logtion.app/health` with the merge commit. `openspec/specs/` on master reflects the change, and `test` is free for the next work item.

Rejection (a closed pull request), the hand-merge path and production deploy failures are proved by unit tests against `FakeForge` and the local ledger, and by `pnpm test:cloud` where they touch AWS.

## 15. Brief edits (made 27 November 2026)

- Section 3: states 9 to 11 (Preview + QA becomes Test deploy + QA, and acceptance and release as above), the Deployer component (a synth task plus a deployer task), Environments (`test` instead of a preview per pull request), and the security bullet on deploys.
- Section 4: the reviewer's and QA explorer's rows (QA in its own task, allowed origins, budgets).
- Section 7: M4's deliverables, workload and exit point here, and M4.5 is added.
- Section 8: the preview-database item is settled as above, and auto-merge moves to M4.5.
- `CLAUDE.md`: `AWS_PROFILE=ceh` instead of `vocab`, plus the new tasks, logs and the test environment under "Cloud runs".
