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
                 AwaitAcceptance ── /revise ──▶ Triage ─▶ Fix ─▶ Review ─▶ DeployTest ─▶ QA
                    │                (the reviewer maps the comment onto the plan's tasks)
                    │ /approve, or a merge by hand        pull request closed unmerged ─▶ Rejected
                    ▼
                 Archive ─▶ Merge ─24─▶ WaitMerge ─▶ Merge      (on the branch, or a follow-up after a hand merge)
                    ▼
                 PrepareProd ─▶ SynthProd ─▶ DeployProd ─▶ CheckProd      (the default branch's head)
                    ▼
                 Released      (test is freed: a lock release, nothing deployed)
```

A pull request merged by hand in any other state stops what runs and starts a new execution, whose Adopt enters Release (AcquireRelease, then Archive). A pull request closed unmerged rejects the work item in any state but `released`.

- The **pull request is opened after Review approves**, not before. The owner never sees a pull request the reviewer would have sent back.
- **The test environment is held from AcquireTest until the work item is `released` or `rejected`,** or aborted or escalated. It is held through a QA fix round's Build and Review, through acceptance, and through Release, where it is the release lock: one release at a time, and no older production deploy finishes after a newer one. The work item's own merge closes its issue, and that frees nothing. Every escalation, in any state, frees it. Every earlier state runs for any number of work items in parallel, as today. Freeing `test` deploys nothing: it keeps the last deployed change until the next deploy.
- **QA follows a good deploy at once.** CheckTest does not comment; the owner hears once, when QA has run (section 5).
- **Every fix goes through the same path:** the build loop, then Review, then a fresh test deploy and QA. A fix never skips a check that came before it. A failed test deploy is not a fix round: it escalates, and `/resume` after the owner's fix goes through Review again.

## 3. Reviewer

- **Role:** `reviewer`, `claude-opus-5-6` at `high` effort, Read, Grep and Glob only, in the worker. No writable paths, 25 turns, $3.00 per session (Sonnet 5.5 until 24 December 2026, with $0.75 at first and $1.50 since 4 December 2026; ADR 0021). It has no Bash, so it never runs the code it reads.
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
  - Released: CheckProd frees it once the production smoke check passes (section 7)
  - Rejected: the pull request was closed unmerged
  - `/abort`, which also applies to a `pr-open` work item that holds `test`
  - an escalation of the holder: in PrepareTest, CheckTest, Release, or the `escalate` task after a crash
  - the issue closing while its pull request is not merged. A merged pull request is released instead, and its own merge closing the issue frees nothing (add-acceptance-release, decision 17)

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
   - **Passed:** the first QA attempt is written, and the work item is `qa` and keeps `test`. Nothing is commented: the owner hears once, when QA has run (section 5).
   - **Failed:** the failure classifier labels it (the log fenced as untrusted data). `infra`, or a task that left no outcome, deploys once more after 60 seconds. Anything else, a second infra failure, or a refused assembly (never classified) escalates: one comment with the step, the commit, the label and the end of the log, and `test` is freed. **No task is reopened: there are no deploy fix rounds** (owner, 3 December 2026). The owner pushes a fix and `/resume`s, and the new head is reviewed before it is deployed.

## 5. QA explorer

Settled in detail by `add-qa-explorer` (its `design.md`, decisions 1 to 13) and ADR 0019. `add-qa-skip-check` changed what a QA run checks and how it is judged (ADR 0019, amendment of 21 December 2026), and this section says it as changed. In short:

- **Role:** `qa-explorer`, `claude-opus-5-6` at `medium` effort, with Read on its input folder and two Playwright MCP servers. 150 turns and $5.00 a session, set only in `qa-explorer.yaml` (D9; Sonnet 5.5, 60 turns and $1.50 at first, 100 turns until `fix-qa-run-gaps`, Opus 5.5 until 24 December 2026).
- **When:** at once after a good deploy. CheckTest no longer comments on success: it plans the QA run, writes the first QA input, and the work item is `qa`. The owner hears once, when QA has run (decision 1).
- **Where it runs:** in a new **QA task**, not the worker (D4, ADR 0019). The browser runs JavaScript from an agent-written app, and Chromium in Fargate runs without its own sandbox. So the QA task follows the build container's pattern (ADR 0011):
  - its own image, the worker Dockerfile's `qa` stage: Playwright MCP and the Chromium headless shell its Playwright pins, pinned and owned by root
  - only the model credential and the target's QA login in its environment
  - no GitHub token, no ledger access
  - input and output through the artifact bucket, under its own prefix `qa/<change-id>/<n>/`, which no build task can write (decision 11)

  The worker records the result (CheckQA).
- **What it checks:** the worker plans the run from the change's tests at the reviewed head. A scenario that one of the target's browser tests names (`qa.browserTests`), or that no test names, is checked in the browser on every viewport; every other one is covered by tests. The run has batches of at most 10 scenarios, one session each. A change with no browser scenario runs no session.
- **Two browsers, one session** (decision 2): two stdio servers, `desktop` (1280×800) and `mobile` (390×844, touch, a mobile user agent), whose tools are `mcp__desktop__browser_*` and `mcp__mobile__browser_*`. One session per viewport stays the fallback (D9).
- **What it may browse:** only the origins in the target's `qa.origins` (for `vocab`: the web app, the API, the Cognito managed login and its script host, and the Cognito issuer). Three layers enforce them (decision 3): Chromium's host resolver rule maps every other host to nothing, which is the boundary; WebRTC is kept off the network; and the server's allowed-origins option refuses a tool's navigation. `file:` URLs are refused. Page content is data, never instructions; the prompt says so, and the origins hold regardless.
- **Sign-in by the QA task, never the model** (decision 4): before the session, `factory-qa` follows the target's declared sign-in steps (`qa.login` in `target.yaml`: a start URL, then `click`, `fill` and `wait` steps by role or label, `{username}` and `{password}` only as fill values) in its own browser, reads back before each click the fields it filled and fills again, at most 3 times, those that lost their value (since `fix-qa-run-gaps`), saves the storage state to a file only it can read, and starts both servers isolated with it. Both browsers start signed in; signed-out scenarios come last on each viewport (decision 13). A failed step is `login-failed`, naming the step, with a screenshot kept in the store and not published; it runs no session and is tried again, and the second in a row escalates (until `fix-qa-run-gaps`, the second of a QA run).
- **Tools** are pre-approved one by one (decision 12). Those that would read the tokens or the config (`browser_evaluate`, `browser_run_code_unsafe`, `browser_network_request`, `browser_get_config`, saving the storage state) are not, and `dontAsk` denies them. Pages cannot register tools (`webmcp: false`), and the login is redacted from the servers' answers as a backstop.
- **Input:** the issue, `proposal.md` and the delta specs at the reviewed head, the commit deployed and the web URL. The prompt holds the session's batch in full: each scenario's requirement, WHEN and THEN, its viewports and what an earlier session said of it. QA sees no diff and no code, and is told of no test: it tests what a user can see.
- **Output:** `report.json`, the `QaReport` schema in `factory/artifacts`:
  - per scenario and viewport: `status` (`pass`, `fail`, `blocked` when the page did not load or showed the user signed out, `skipped` with its reason, or `unchecked`), the steps taken, the screenshot names and a note
  - `findings`, with severity as in a review, each on a scenario or none

  It has no verdict: the worker derives it. Screenshots are PNGs in the attempt's output folder.
- **CheckQA judges a report check by check** (a check is one scenario on one viewport) and merges it into the QA run:
  - A `pass` with no note, or with a screenshot that is not an uploaded PNG of at most 5 MB, leaves its check open. So do `unchecked`, a check left out, and a first skip; a second session's skip settles it. Only a report that cannot be read, or that names a scenario the session was not given, is refused as a whole.
  - The next session gets the next batch, then what is still open. A settled check is not given again, and a failure does not stop the run.
  - A session that failed, left no outcome or settled nothing is a failed attempt, and its batch is given again with the evidence, in two halves after a stop on the turn cap or the budget.
  - The run ends when every check is settled, when a session's checks are all `blocked`, at the third failed attempt in a row, or at its session limit (the batches at the start plus 4). At a limit with no known defect it escalates and lists the open checks. Two failed sign-ins in a row escalate too. A session that got past its sign-in starts that count again, and a task without an outcome does not.
- **The verdict** is the worker's: `issues` when a check is `fail` or `blocked` or a finding is a `blocker` or `major`, `clean` when every check is settled and none of that holds.
- **Issues:** the classifier labels the run's report once, with the precedence `spec-ambiguity`, `design-flaw`, `infra`, `bug` (decision 8). `flaky` counts as `infra`, and a failed classifier as `bug`.
  - `bug`: a fix round. The tasks whose `tasks.json` entries name a failed or blocked scenario are reopened (one naming none reopens the last task), with the trailer `Factory-QA`; the implementer rebuilds them with their QA findings, then Review, then the test deploy and QA again (decision 9).
  - `infra` (the environment did not answer): deployed again after a wait, once per QA round; the second escalates.
  - `design-flaw` and `spec-ambiguity` escalate. Going back to Design while holding `test` would hold it for hours, and QA sees no design.
  - At most 2 QA rounds (`work_items.qa_rounds`); the third report labelled `bug` escalates.
- **`test` is held through a QA fix round** (decision 5): the work item keeps it through Build and Review, AcquireTest lets it through at once, and the others keep waiting. Every escalation, in any state, frees `test` (decision 6).
- **The report on the pull request:** one comment per QA run that ended with a verdict, with a table of the browser scenarios × viewports, the scenarios covered by tests, each session's turns and cost, the notes and findings fenced as untrusted data, and the screenshots of the settled checks that were not skipped as images. A skipped check's screenshots are neither published nor shown: they stay in the artifact bucket with the session's output (`fix-qa-reporting`). The others are copied to `qa-evidence/<128 random bits>/<viewport>-<k>.png`, named by the worker, and served by CloudFront from that prefix only, kept 180 days (D5). A repeated CheckQA posts the report once.
- **Clean:** the work item awaits acceptance, holding `test` (section 6). The acceptance comment replaces the clean run's own comment on the issue (add-acceptance-release).
- **The QA login:** the owner creates a user on the target's test environment (D6), kept in ceh's SSM as `/ceh/targets/<name>/qa-login`, a SecureString JSON `{ "username", "password" }`, the QA task's only secret besides the model credential.

## 6. Acceptance

Settled by `add-acceptance-release` (ADR 0020).

- **AwaitAcceptance is an approval of kind `acceptance`.** It is a `waitForTaskToken` worker task with no timeout, like the other approvals, and reuses their token handling, busy replies and per-stage counts (5 revisions, 10 questions). The execution history holds only the decision, `approve` or `revise`. A clean CheckQA leads to it, and the work item is `awaiting-acceptance` and keeps `test`.
- **The acceptance comment** goes once per acceptance round, on the issue and on the pull request, found again by a marker with the approval's id. It has the test web URL and the deployed commit, the review rounds and the last verdict, the QA rounds, the last verdict and a link to the QA report's comment, how many browser scenarios QA checked, which it could not and how many are covered by tests, and the cost so far. It ends: "Try it on `<web URL>`. Reply `/approve` to release it, `/revise` with what to change, `/question` to ask about it, or close the pull request to reject it."
- **`/approve`** (owner only, as always) closes the approval, makes the work item `releasing`, and the execution goes on to Release.
- **`/revise <text>`** is mapped by the reviewer in **Triage**, in Review's place: the reviewer, with the overlay `overlays/revise.md`, reads the change as built and the comment, fenced as the owner's feedback, and must answer `changes-requested` with findings naming the plan's tasks. The reopened tasks are built again with the findings and the owner's text, then Review, a test deploy and QA run again, and acceptance is asked again. An acceptance revision starts the review and QA round counts again. Triage retries an invalid answer up to 3 attempts, then escalates. At most 5 revisions.
- **`/question`** is answered by a read-only session of the reviewer, with the question overlay, Review's input folder at the branch head and the last QA report: the same mechanism and limits as M3.5's.
- **A pull request event goes to the `command` task.** The webhook routes `pull_request.closed` to `command --pull-request <n>`, whoever closed it. The task reads the pull request from the forge, never from the payload, and finds the work item by the head branch:
  - **closed unmerged: rejected, for good.** Anything running is stopped as `/abort` stops it, the approval is closed `rejected`, `test` is freed (or the queue left), and the work item is `rejected`. The issue gets one comment and stays open, and the branch is left as it is.
  - **merged by hand: released, whatever the state.** At acceptance it is `/approve`, with the approval closed `merged-by-hand`. In a running state the execution and its task are stopped first; after an abort or an escalation nothing runs. Then a new execution, `issue-<n>-release-<pr>`, enters Release, waiting for `test` first. Release archives the change in a follow-up pull request (section 7).
  - the follow-up's own pull request, a work item `released` or `rejected`, or no work item at all: nothing, and no reply.
- **A closed issue whose pull request is merged belongs to the release:** `command --closed` does nothing for it. In `releasing`, the factory's own merge closed it.
- **Auto-merge** for small changes (brief section 8) moved to M4.5, and was postponed on 14 December 2026 (section 12): every change waits for the owner.

## 7. Release

Settled by `add-acceptance-release` (ADR 0020). Every Release state runs in the work item that holds `test`, as `releasing`.

1. **Archive, on the branch, in the worker.** The branch's head must be the commit QA tested, the one the approving review read. Otherwise the branch moved after acceptance: the work item escalates, and `/resume` reviews the new head. The worker refuses a `tasks.md` with an unticked task (`openspec archive --yes` archives it anyway) and a target that pins another OpenSpec. Then it runs `openspec archive <id> --yes` with ceh's pinned OpenSpec, `TZ=UTC` (the folder's date is the UTC date), `NO_COLOR=1`, no telemetry and stdin closed. It commits `chore(<id>): archive the change` as `ceh-app[bot]` and pushes, never forced. A refusal pushes nothing and escalates, quoting the end of OpenSpec's output. A branch already archived is not archived again. The pull request then carries its own archive, and the default branch never holds a released change that is still active.
2. **Merge, by the factory.** `merge.checks` in `target.yaml` names the checks a merge waits for (`vocab`: `[check]`), each matched by name: the newest check run of that name, and the newest commit status of that context. The combined status is never read, since it is `pending` for a commit with no statuses.
   - all named checks succeeded on the archive commit: a merge commit, guarded by that commit's SHA
   - one pending or missing: exit 24, WaitMerge (60 seconds), then Merge again, for up to 60 minutes from the archive commit's time
   - a failed check, or the 60 minutes passing: escalate, naming the check and its link
   - a head that is not the archive commit (the owner pushed after it): escalate, saying that a merge by hand releases the change
   - GitHub refusing the merge (a conflict, a protection rule): escalate with its message
3. **Deploy production from the default branch's head.** PrepareProd checks that the head contains the merge commit and writes the deploy's input with `environment: prod`. A later merge rides along. SynthProd synthesises it with the `prod` synth command and no secret. DeployProd checks the assembly against the `prod` stacks only and deploys it. CheckProd polls the `prod` smoke URL until it answers with that commit. Each production deploy is one `deploy` attempt in state `releasing`, under the same `deploys/<change-id>/<n>/` as the test deploys, numbered after them.
   - **A failed production deploy escalates at once**, with no classifier and no second deploy (the tasks' crash retries stay). CloudFormation rolls the stack back, but the default branch already holds the change, so the owner decides. The comment names the step, the commit and the end of the log.
   - `/resume` deploys again: the new execution waits for `test`, and archives and merges nothing again.
4. **Report.** One comment on the issue: released, the production web URL, the commit, and the final cost per role. The pull request's body shows the release. The work item becomes `released`, and the merge closed the issue (`Closes #n`).
5. **`test` is freed** once the work item is `released` (section 4). The factory's merge closing the issue freed nothing.

**After a merge by hand,** step 1 archives on a branch `archive-<id>` from the default branch's head and opens a pull request "Archive `<id>`" with `Refs #<n>`, or reuses the open one. Step 2 merges that pull request the same way, and production is deployed only after it. If the default branch no longer holds the change's active folder (it was archived by hand), there is nothing to archive, and production is deployed at once.

The retro role stays in M7.

## 8. Target config

`targets/<name>/target.yaml` gains `environments`, `merge` and `qa`. `add-test-deploy` settled the account, the region and `test`, `add-qa-explorer` `origins` and `qa`, and `add-acceptance-release` `prod` and `merge` (ADR 0014):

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
    # Always the default branch: deployed by Release after the factory's merge.
    synth: pnpm infra:synth --env prod --out {out}
    stacks: [VocabApp-prod]
    smoke: https://api.vocab.logtion.app/health
    web: https://vocab.logtion.app
merge:
  # The checks a merge waits for on the pull request's head; vocab's CI job.
  checks: [check]
qa:
  viewports: [desktop, mobile]
  # timezone, browserTests and files came later (ADR 0014)
  login: true        # the credential is in ceh's SSM, /ceh/targets/vocab/qa-login
```

`vocab`'s writable paths follow its new layout (`add-app-foundations`). This is needed before its first M4 work item, and goes with the first change:

- **Implementer:** `app/*/src/**` except `app/contracts/**`, plus `infra/src/app-stack.ts` and `infra/src/app/**`. Never `infra/src/base/**`, `infra/bin/**`, `infra/config.ts` or `infra/scripts/**`.
- **Test author:** `app/*/test/**` and `infra/test/**`.
- **Unit tests:** `unitTestPath` becomes a list (`app/`, `infra/`), so the gates run the infra tests too. The coverage gate reads them from Vitest's report.

The loader's existing checks apply to the new commands: plain words, no shell. The synth command holds `{out}` once; the URLs are literal `https` URLs, never a stack output, since outputs come from an agent-written template; and the `test` branch is never the default branch. `prod` has no branch and no origins, since it is always the default branch and QA never runs there. A stack may not be listed for both environments, and `prod` and `merge` are required.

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
- **Cost:** three more task kinds per work item, each a Fargate start of about a minute. A test deploy with CloudFront updates takes a few minutes. Model spend grows by a review (about $0.50) and a QA run (about $1.50; more since `add-qa-skip-check`, which runs one Opus session per batch) per round. That is an estimate, and not charged per token while cloud runs use the subscription (ADR 0006, amendment of 4 December 2026): it counts towards the plan's usage limits and the $80 per work item ($20 until 21 December 2026, $50 until 24 December 2026). In `api-key` mode it is real money, inside the $5 per work item, though tighter.

## 10. Ledger

- Work item states gain `reviewing`, `awaiting-test`, `deploying-test`, `qa`, `awaiting-acceptance`, `releasing`, `released` and `rejected`. `stopped_in` (M3.5) covers each of them for `/resume`.
- New: `environments` and its queue (section 4).
- Attempts for `reviewer` and `qa-explorer`, and one `deploy` attempt per test deploy, in state `deploying-test`, whose failure reason names the step (`synth-failed`, `assembly-refused`, `deploy-failed`, `smoke-failed`, `no-outcome`) and whose result is the deployed commit. Their files (`review.json`, `qa-report.json`, a deploy's input, assembly and outcomes) are in the artifact bucket.
- A `qa-explorer` attempt per QA attempt, in state `qa`, opened by the worker when it writes the attempt's input, with the QA run's report so far as its result (since `add-qa-skip-check`), its messages and cost replayed from `messages.jsonl`, and the classifier's label on it. A failed sign-in closes it `login-failed`, with no messages and no cost. Its files are under `qa/<change-id>/<n>/` in the artifact bucket, and the published screenshots under `qa-evidence/`. A task reopened by QA names the QA attempt in `reopened_by`.
- `review_rounds` and `qa_rounds` per work item, for the limits. `qa_rounds` counts the reports labelled `bug` since the start or since a `/resume` of an escalation.
- An approval kind `acceptance`, with outcomes `approved`, `revise`, `aborted`, `rejected` (the pull request was closed unmerged) and `merged-by-hand` (migration 0011). The work item states need no constraint; `stopped_in` also records where a `rejected` work item was.
- Triage's mapping is a `reviewer` attempt in state `reviewing`, naming the `/revise` comment; a review counts toward the rounds only in state `review`. A question at acceptance is an attempt in state `acceptance-question`. An acceptance revision starts `review_rounds` and `qa_rounds` again, as an escalated `/resume` does.
- A production deploy is one `deploy` attempt in state `releasing`, with the test deploys' failure reasons and the deployed commit as its result. A deploy's number, and its folder `deploys/<change-id>/<n>/`, follows every deploy of the change: it is kept in the attempt's store prefix, since the ledger numbers attempts per state.

## 11. Owner commands in the new states

| State | `/approve` | `/revise` | `/question` | `/abort` | `/resume` |
| --- | --- | --- | --- | --- | --- |
| `reviewing`, `deploying-test`, `qa`, `releasing` | busy reply | busy reply | busy reply | stops (frees test) | "running" |
| `awaiting-test` | "nothing awaits; waiting for test, held by #n" | same | same | stops, leaves the queue | "running" |
| `pr-open`, holding `test` (an execution from before change 4) | "the pull request is open" | same | same | frees test; the work item is `aborted` | "the pull request is open" |
| `awaiting-acceptance` | releases | Triage, then a fix round | answered by the reviewer | stops, frees test | "running" |
| `released`, `rejected` | "done" | "done; open a new issue" | "done" | "nothing runs" | "done; open a new issue" |

`/status` names the state, the review rounds, the last QA verdict (or that there is no QA report yet), the QA fix rounds used, at most their limit, and, in `qa`, how many checks are settled and the session's number, the acceptance revisions (of 5), the release step (archive, waiting for checks, merged, deploying production) and, once released, the production commit, whether the work item holds `test` (with the web URL) or waits behind its holder, and the cost so far. A work item stopped at acceptance resumes at Review, and so deploys and runs QA again before acceptance is asked again. One stopped in `releasing` resumes in Release, skipping what is done (the archive commit, the merge, a production deploy whose smoke check passed). The exception is an unmerged pull request whose head is neither the accepted head nor its archive commit: that one resumes at Review. A merged pull request enters Release from any state. A work item stopped at or after its test deploy, in QA included, resumes at Review (ADR 0016). A work item escalated on a QA report (a third `bug`, `design-flaw` or `spec-ambiguity`) resumes as a fix round on that report, and its `/resume` must say what the builders should change; `/resume` after a failed sign-in or a QA limit deploys again and starts a new QA run with every check open.

## 12. Delivery: four OpenSpec changes in ceh, then M4.5

| # | Change | Scope | Proves | `vocab` workload that can run after it |
| --- | --- | --- | --- | --- |
| 1 | `add-reviewer` | the `reviewer` role, Review and fix rounds (reopened tasks), OpenPullRequest after Review, `pnpm factory run --until pr` (with Review), role limits named on escalation, `vocab`'s new writable paths and test paths, `CLAUDE.md`'s `AWS_PROFILE=ceh` | a seeded bug in a branch is sent back and fixed in the cloud | **auth with Cognito** (`large`): up to a reviewed pull request, merged by hand, archived by hand |
| 2 | `add-test-deploy` | environments in `target.yaml`, the lock and its queue, the `test` branch, the synth task, the deployer image and task with its assembly check, the smoke check, freeing `test` as a lock release (no ReleaseTest, no deploy fix rounds); ADR 0018 on deploying agent-written infrastructure | a work item's change on `test.vocab.logtion.app`, and `test` freed for the next work item when its issue closes | — |
| 3 | `add-qa-explorer` | the QA image and task, Playwright MCP with allowed origins, `qa-report.json`, screenshots on the pull request (served by a CloudFront distribution in front of the artifact bucket's `qa-evidence/` prefix only), QA rounds, the QA login; an ADR on the QA container | QA passes a scenario and fails a broken one on both viewports | **trajectories CRUD** |
| 4 | `add-acceptance-release` | AwaitAcceptance and its commands, Rejected, the archive commit on the branch, the factory's merge, the production deploy, `released` | the exit run (section 14) | **upload of `vocab.db`** with a minimal UI, as the exit run |

Each change is archived when M4 exits, as in M3.5. Changes 2 and 3 can be built in either order after 1. Change 4 needs both.

**M4.5** (proposed on 27 November 2026, settled on 14 December 2026 as one change, `add-release-checks`; since 21 December 2026 it has four; **done on 23 December 2026**, when the last had shipped):
- the e2e gate (Playwright tests in the build container against the local Vite build, and `app/e2e/` in the coverage gate): **after M5**, since its tests would cover a UI that is about to change
- a deterministic template check before every deploy: **done in `add-release-checks`** (ADR 0018, amendment of 14 December 2026). It narrows the risk `vocab` accepted in its ADR 0006
- auto-merge for `small` changes on an approving review and a clean QA report (brief section 8): **postponed** until QA's verdict has proved itself over several real features
- the target's QA login provisioned by the target itself instead of by hand: **dropped**, as the owner's works. A QA user of its own, so that screenshots stop showing the owner's email address, stays open

Added from the exit run's findings, in the same change: a QA report names why it skipped a scenario, has the status `unchecked`, and is refused when it leaves out what QA could have checked; QA works on data of its own; and its turn cap is 100 (ADR 0019, amendment of 14 December 2026). The refusal is replaced by the second change below.

Added on 21 December 2026, after `vocab` #53 stopped in Build and in QA:
- `add-qa-skip-check`: the worker plans the QA run, gives it out in batches, keeps what is settled and derives the verdict, and QA runs Opus 5.5 with $5.00 a session (section 5; ADR 0019, amendment of 21 December 2026)
- `fix-qa-run-gaps`, after it, from what #53's QA run showed: the sign-in checks what it typed, only two failed sign-ins in a row escalate, the explorer is told what to do with a state too brief to see and with a word its data lacks, and its turn cap is 150 (section 5; ADR 0019, second amendment of 21 December 2026)
- `add-test-defect-route`, last: a failed green gate caused by the task's own test goes back to its test author, at most twice per task, and the last patch is then checked on the corrected tests with no new session (ADR 0017, amendment of 21 December 2026)

All four are deployed and archived; the last was proven on `vocab` #58 (its `design.md`, "Proof run"). M6 is next, before M5.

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
- [x] The e2e gate waits for M4.5 (on 14 December 2026: until after M5, section 12).

Then, from the open list:

- [x] **D1. Pull request after Review:** it opens only once Review approves.
- [x] **D2. Fix rounds reopen tasks:** the tasks the review, QA or the owner names are reopened and rebuilt through Step with the findings as evidence. At most 2 review rounds and 2 QA rounds. No "fix" task is appended.
- [x] **D3. Acceptance is `/approve`, and the factory merges.** The archive goes on the branch, and auto-merge later only skips the wait. A hand merge counts as `/approve`, with the archive in a follow-up pull request.
- [x] **D4. QA in its own task**, with only the model key and the QA login.
- [x] **D5. Screenshots** at a public, unguessable path in the artifact bucket behind CloudFront, kept 180 days.
- [x] **D6. The QA login** is created by the owner on the target's test environment and kept in ceh's SSM. ~~M4.5 lets the target provision it~~ (dropped on 14 December 2026, section 12).
- [x] **D7. Local runs stop at Review** (`--until pr`, which now includes Review and opens the pull request only once Review approves; the name `pr` stays, owner, 27 November 2026, in add-reviewer's planning). Test deploy, QA and release run in the cloud only. The reason is the lock: who holds `test` is in the ledger, and a local run's ledger can't see the cloud's, so a local and a cloud run could both reset and deploy `test`. QA's browser would also run agent-written code beside the laptop's credentials. Local test deploys would need a lock both can see (a GitHub check on `test`, or a DynamoDB item); not planned.
- [x] **D8. Four changes** in the order of section 12, with `vocab`'s auth work item after change 1.
Settled with the owner on 3 December 2026, in `add-test-deploy`'s planning (ADR 0018):

- [x] **A deployed work item keeps `test` until its issue closes.** A merge closes it; `/abort` frees it for a pull request closed unmerged. Rejected: freeing `test` right after the smoke check, so the owner could never try the change; and the `pull_request.closed` event now, which is change 4's. Replaced on 11 December 2026 by `add-acceptance-release` (ADR 0018's amendment): `test` is held until the work item is released or rejected, and its merge closing the issue frees nothing.
- [x] **Freeing `test` is only a lock release; there is no ReleaseTest.** The next deploy starts from the default branch anyway. Cost: an aborted change stays live on `test` until the next deploy.
- [x] **A failed deploy escalates; there are no deploy fix rounds.** Only `infra` is deployed again, once. A CloudFormation error names no plan task; fix rounds can come later if deploys fail often.
- [x] **The deployer checks the assembly, including a list of allowed stacks.** Without it, an agent-written stack named `VocabApp-prod` would be deployed over production.

- [x] **D9. Per-session budgets:** reviewer $0.75 ($1.50 since 4 December 2026, $3.00 since 24 December 2026) and 25 turns, QA explorer $1.50 and 60 turns ($5.00 and 100 turns since 21 December 2026, 150 turns with `fix-qa-run-gaps`), measured in the exit run. **They must be easy to change:** each limit is one line in its role's YAML (`maxTurns`, `maxBudgetUsd`), as for every role today, and nothing else holds it. No code, test or prompt repeats a number; tests read the YAML. When a session stops on a limit, the escalation and the summary name the role, the limit and its value, so it's clear which line to raise. A change takes effect with the next image deploy. If the exit run shows QA's 60 turns are too few, the fallback is one QA session per viewport.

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
