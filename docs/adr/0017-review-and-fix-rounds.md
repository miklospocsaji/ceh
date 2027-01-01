# 0017 Review and fix rounds

Status: accepted (owner decisions of 2026-11-27, `docs/m4-review-preview-qa-release.md` sections 3, 11 and 13 (D1, D2, D7, D9), and the planning of add-reviewer; add-reviewer; amended 2026-12-07 by add-qa-explorer, 2026-12-11 by add-acceptance-release, 2026-12-21 by add-test-defect-route, 2026-12-24 by upgrade-role-models, 2026-12-29 by fix-red-gate-built-scenarios and 2027-01-01 by fix-revise-updates-spec)

## Context

Until M4 a work item ended at a pull request that no one but the owner had looked at. No agent read the whole diff against the specs, the design and the contracts. `vocab`'s ADR 0006 accepts that its `test` and `prod` environments share an AWS account only because a review comes before any test deploy (`docs/m4-review-preview-qa-release.md`, section 3). M4's first change adds that review, the fix rounds it can send work back through, and the pull request after it.

Role limits were also hard to change. The question sessions' 10 turns and $0.30 were constants in code, and tests repeated each role's numbers. When a session stopped on a limit, nothing said which line to raise (D9).

## Decision

- **The reviewer runs in the worker and only reads.** `reviewer` is `claude-sonnet-5-5` (`claude-opus-5-6` since the amendment of 2026-12-24), with Read, Grep and Glob only and no writable paths, so it never runs the code it reads. It runs in the change branch's worktree at its head and can read the whole repository. What the worktree cannot show is written into a read-only input folder beside the clone, `<home>/review/<change-id>/<n>/`: the diff from the merge base with the default branch, `tasks.json`, each task's last green `gates.json`, the issue and a README. Every file there is mode 0444 and every folder 0555. The read guard accepts that folder as a second root, symlinks followed, and the SDK gets it as an additional directory. The folder is uploaded to the artifact store under `work-items/<change-id>/review/<n>/input/`, with `review.json` beside it, and is removed after the session.
- **Findings name their task and kind.** The reviewer's result is `code-review-result`: each finding has a severity, a location, a summary, a `task` (a plan task id, or null) and a `kind` (`code` or `test`). `changes-requested` needs a blocker or major finding; `approve` allows minor findings only. A finding whose task is not in the plan fails the attempt as an invalid result. The design reviewer keeps `review-result` unchanged.
- **The pull request opens only after Review approves (D1).** Review is a state after BuildTasks; OpenPullRequest refuses a work item whose latest review did not approve. The approving review is posted on the pull request as one review with the event `COMMENT`, found again by a marker in its body, so it is posted once. A bot review never counts as an approval. The body summarises every review round. Inline comments on diff lines are not used: a finding's location is free text.
- **A review counts only for the head it read (task 7.1a, owner, 2026-11-28).** Each reviewer attempt names its store prefix, and Review writes `commit.txt` with the branch head the review read beside its `review.json`. A repeated or resumed Review reuses a finished review only when that commit is the branch head, or when the review's tasks are reopened already (its own reopening commit moved the head). Any other finished review is stale, every review written before this rule included, and the reviewer runs again on the head. A stale review is not a failed attempt and, unless it was routed, not a review round, nor a round in the pull request's body. OpenPullRequest refuses an approval whose `commit.txt` is missing or is not the branch head (`Forge.branchHead`). So an owner push to the change branch, then `/resume`, is always reviewed before a pull request opens.
- **Changes requested start a fix round (D2).** The failure classifier labels the whole review once, with the precedence `spec-ambiguity`, then `design-flaw`, then `bug`. `flaky`, `infra` and a failed classifier count as `bug`.
  - `bug`: the tasks the findings name are reopened, and the plan's last task for a finding with no task. Their lines are unticked in `tasks.md` in one bot commit with the trailer `Factory-Review: <attempt id>`, and they become pending in the ledger with `reopened_by`. Step rebuilds them with the findings in the build input: the test author first when a finding for the task is about a test, otherwise the implementer. Their retry limits count from the reopening. No task is added. Then Review runs again.
  - `design-flaw`: the tasks are reopened as for a bug, and the change goes back to Design with the findings as evidence, then Plan, which re-plans the unfinished tasks. It counts toward the design-flaw limit.
  - `spec-ambiguity`: the work item escalates with the findings and the classifier's evidence.
  - Each `changes-requested` round gets one issue comment with its findings, fenced, its label and the reopened tasks, since no pull request exists yet.
- **In a fix round the red gate may find the task's tests passing.** The task's code exists, so its fix-round form drops the rule that the task's tests fail. It still needs typecheck and lint, a test for every scenario of the task, no test file that fails to load, and every other test passing.
- **At most 2 review rounds.** Rounds are `changes-requested` reviews counted since the work item started or since the last `/resume` that met it escalated, whatever their label, stored as `work_items.review_rounds`. The third escalates. A reviewer attempt that fails is retried with its evidence up to 3 times per review; one stopped on its turn cap or budget escalates at once.
- **Resuming in and after Review.** A work item stopped in `reviewing` resumes at Review, which runs the reviewer again. One escalated after a `changes-requested` review (a spec ambiguity or the round limit) resumes as a fix round on that review's findings: Adopt reopens its tasks, sets the rounds to 0 and enters BuildTasks, and the `/resume` text reaches the first build role. Such a `/resume` must carry text, or it is refused with a reply that asks what the builders should change.
- **Role limits live only in the role's YAML, and an escalation names them (D9).** Every `maxTurns` and `maxBudgetUsd` is one line in `factory/roles/<role>.yaml`; the question sessions' are in `factory/roles/overlays/question.yaml`. No code, test or prompt repeats a value; tests read the YAML. When a session stops on a limit, the escalation and `/status` name the role, the limit, its value and the file. A changed line takes effect with the next image deploy.
- **Local runs stop at the reviewed pull request (D7).** `pnpm factory run --until pr` builds, reviews, runs the fix rounds and opens the pull request once Review approves, and never goes further: test deploys, QA and release run in the cloud only, since a local ledger cannot see who holds `test`. The doc's `--until review` became `--until pr` (owner, 2026-11-27).

## Alternatives

| Option | For | Against |
| --- | --- | --- |
| **Reviewer in the worker, reading the worktree and an input folder (chosen)** | It reads callers and context, not only hunks; no new task definition or image | The worker holds the factory's secrets; the reviewer has no Bash and the read guard confines it to two roots |
| Reviewer in the build container | No factory secrets near it | It needs no Bash, and the build container has no ledger to read the plan and gates from |
| The diff and documents in the prompt | One session input, nothing on disk | A large diff fills the context; the reviewer could not read callers or the code around a change |
| **Pull request after Review (chosen, D1)** | The owner never sees a pull request the reviewer would send back | The owner sees nothing on GitHub until Review approves; the issue comments carry each round |
| A fix task appended to the plan | No task changes state twice | A task's tests, code and tick move apart; the plan grows with every round (D2) |
| **One label per review (chosen)** | One route per round | A review with a bug and a design question goes to the stronger route for both |
| One label per finding | Finer routes | One round could both reopen tasks and go back to Design |

## Consequences

- A work item has a new state, `reviewing`, between `build` and `pr-open`. Commands in it get the busy reply, `/abort` stops it, and `/status` names the review rounds.
- A task can be done, pending and done again. Its retry limits restart from the reopening, so a work item can spend more on a task than before, bounded by the round limit.
- A fix round rebuilds only the reopened tasks; the green gates still run every unit test, so a fix that breaks another task fails its gates.
- Findings are agent text about agent code. They reach the builders fenced as untrusted data, and the path guards and the worker's diff check apply as always.
- 25 turns and $0.75 are the first guess for the reviewer; the live test and the seeded-bug run print what a review takes, and the limit message says which line to raise. A very large diff may use up the turns.
- The design reviewer and the code reviewer are two roles with two result schemas.
- An owner commit pushed during or after a review is never shipped unreviewed: it makes the review stale, and the next Review runs the reviewer again, at the cost of one more session.

## Amendment 2026-12-07: QA fix rounds (add-qa-explorer)

QA (ADR 0019) is a second source of fix rounds. A QA report labelled `bug` reopens tasks through the same mechanism as a review: one bot commit unticks their lines in `tasks.md`, and each task becomes pending, naming the attempt that reopened it. That attempt is now either a review or a QA attempt (role `qa-explorer`), and the commit's trailer says which: `Factory-Review: <attempt id>` or `Factory-QA: <attempt id>`, so a repeated CheckQA finds its commit and pushes it again rather than making a second one.

- **Which tasks.** Every task whose `tasks.json` entry names a failed or blocked scenario, or the scenario of a blocker or major finding. A failed scenario or finding that no task names reopens the plan's last task, as a review finding with no task does.
- **What the builders get.** A task reopened by QA gets `qaFindings` in its build input, not `reviewFindings`: its own failed and blocked scenarios with their notes and its findings, plus, for the last task, those no task names, fenced as untrusted data. The implementer runs first against the task's committed tests, since the app failed rather than a test; a task the planner re-planned since starts with the test author, as in a review fix round.
- **Then as a review fix round.** The rebuilt tasks go through Review again, which can itself request changes, then OpenPullRequest, which reuses the open pull request, the test deploy and QA again.
- **Limits.** QA rounds are counted apart from review rounds: at most 2 per work item (`work_items.qa_rounds`), counted since the start or since a `/resume` of an escalation; the third report labelled `bug` escalates without reopening anything.
- **`test` is held throughout.** The work item keeps `test` through the fix round's Build and Review; AcquireTest lets it through at once, and other work items keep waiting. Because a fix round's Build or Review can escalate while `test` is held, every escalation now frees `test` (`escalateWith`, which every handler uses). A local run, which never holds `test`, has no task tokens; `escalateWith` refuses to escalate a work item that holds or waits for an environment without them, before it comments or changes the state.

## Amendment 2026-12-11: the owner's revision at acceptance (add-acceptance-release)

The owner's `/revise` at acceptance (ADR 0020) is a third source of fix rounds. Triage (`triage --issue <n>`, a waitForTaskToken worker task like Review) runs in Review's place. It runs the reviewer in a revision mode: the same model, tools, limits and auth mode, read-only, with `overlays/revise.md` after its prompt. It reads the change branch's worktree and Review's input folder, plus `revision.md`, which holds the owner's comment fenced as the owner's feedback. The comment is what must change, not something to judge, so the result must be `changes-requested`. Its findings name the tasks whose code or tests must change, and their kind, as a review's do.

- **No classifier.** The owner's feedback is always a fix round, never a spec ambiguity or a design flaw: the owner is the one who settles the spec.
- **Retries.** An `approve`, a result that fails the schema, a mapping with no findings, or a task not in the plan is an invalid result, retried with its evidence. The third failure escalates and frees `test`, as a turn cap or budget does at once.
- **Reopening.** As for a review: one bot commit unticks the tasks, with `Factory-Review: <attempt id>`, and each task is pending, naming the mapping attempt. That attempt is in state `reviewing` and names the `/revise` comment. Review's own attempts are in state `review`, so a mapping, like a question session at acceptance, is never counted as a review: `listReviews` and the round counts read state `review` only.
- **What the builders get.** A reopened task's first build gets the findings for it, as `reviewFindings`, and the owner's comment, as `ownerGuidance`. A `kind: test` finding sends the test author first.
- **Round counts start again.** Triage sets `review_rounds` and `qa_rounds` to 0. Review and CheckQA count their rounds since the later of an escalated `/resume` and the latest acceptance `/revise`. Attempt retries are not reset. The owner started the round; the acceptance stage's 5 revisions and the work item's budget bound it.
- **Then as any fix round.** Build, Review, the test deploy and QA run again, keeping `test`, and a clean QA run asks for acceptance again.

## Amendment 2026-12-21: a wrong test goes back to its test author in Build (add-test-defect-route)

Until now only a review finding of kind `test` sent a task back to its test author. In the build loop a wrong test cost three implementer sessions and an escalation, or a workaround in the source code: `vocab` #53 stopped that way three times. Build now has the same route.

- **The classifier decides, not the implementer.** It gets a sixth label, `test-defect`, for a failed green gate, and the implementer's notes as untrusted data. The implementer only says in its notes which test is wrong and why; it still may not write tests, and must not bend the source to fit a wrong one. The label fits no review, QA report or deploy: there it counts as `bug`.
- **A return.** A task labelled `test-defect` goes back to its test author from the branch head, with what failed, the notes (at most 4 KB) and the implementer's patch (at most 64 KB). The test author still writes only tests and stubs, and its corrected tests must pass the red gate. If it finds the tests right, it leaves them as they are and says why.
- **Then the last patch is checked first.** Once the corrected tests are committed, the gates run on the last session's patch at the new head, with no session. If they pass, the task is done. If they fail, the failure is classified like any other. A patch that no longer applies (`patch-conflict`) is a `bug` for the implementer, with no classifier run.
- **Limits.** At most 2 returns per task, counted from its plan, its reopening or the `/resume` of an escalation; the third `test-defect` escalates. A return starts the attempts of both roles again, but neither the count of `infra` failures nor the one re-run after `flaky`. Every escalation of a task quotes the last implementer session's notes and says how often the task went back.
- **A failure that repeats on the same patch is not load.** After the re-run that follows `flaky`, the worker compares the two gates results. The classifier is told what failed in both, and if it still says `flaky`, the worker records `bug`. The red gate refuses a test that fails only by its timeout.

Accepted risk: a classifier that believes wrong notes can have a right test weakened. The red gate still needs the corrected tests to fail without the code, the test author is told to keep what a scenario asks for, and Review reads the tests against the specs.

## Amendment 2026-12-24: the reviewer's model (upgrade-role-models)

The reviewer runs `claude-opus-5-6` at `high` effort, as every role that writes or judges does (ADR 0021). Its budget goes from $1.50 to $3.00 a session, since the price per token doubles; its 25 turns stay. Its revision mode at acceptance runs at the same model and effort. The effort is one line in the role's YAML, like the limits (D9), and the question sessions' is in `factory/roles/overlays/question.yaml`.

## Amendment 2026-12-29: a task may be partly built (fix-red-gate-built-scenarios)

Until now the red gate, outside a fix round, allowed two kinds of task: one whose tests all fail, and one whose tests all pass because it is built already. A change that restyles or moves existing behaviour has tasks of a third kind, since OpenSpec carries a changed requirement's scenarios along, also those that stay true. `vocab` #69 escalated on such a task: its test author failed three attempts, although its tests were right. This replaces the rule that every test of a task must fail first. The fix-round form of the red gate stays as it is.

- **The test author declares what passes already.** Its result lists each such test with its file, its scenario and a reason (`alreadyPassing`). The red gate accepts a passing test only with a declaration for its file and scenario, and only if at least one other test of the task fails while it runs, by more than a timeout. A passing test that is not declared still fails the gate. A task whose tests all pass still counts as built already, on the green gates. A task with source files but no scenarios has no test that could fail, so its red gate needs none and its implementer runs.
- **After a return, only tests accepted before count.** A returned test author has seen the implementer's patch, and could weaken a test and then declare it. So a declared test may pass only if the task's red gate had accepted it before the implementer ran, by file, scenario and name. The name matters because one file can hold several cases of a scenario: an accepted desktop case must not cover a weakened phone case. An accepted test that is moved or renamed in a return is refused. As with a task built already, the limit does not hold when the implementer's patch was empty or the task finishes an interim form.
- **A retried build role sees its earlier failures.** Every attempt starts from the same commit without the earlier attempts' files, so a cause fixed in one attempt can come back in the next, as it did on #69. Beside the last failure in full, the test author or implementer gets up to 3 earlier ones, each cut to 4 KB. A success or a return clears them, a `/resume` does not. `infra` failures, and `flaky` ones whose gates run again, are not among them. Escalations still quote only the last failure.
- **Review checks the declared tests.** The input folder also holds `already-passing.json`: for each task, the tests its red gate accepted, with their reasons, from its last passed test author attempt outside a fix round. The reviewer checks that each one proves its scenario on the change as built, and reports one that does not as a `test` finding. The reasons are agent text, so they are untrusted.

Rejected:

- **Accept any passing test when another one fails.** A new test that asserts nothing passes too, and nobody would be told.
- **Accept a passing test only in an unchanged file.** This refuses a test file that the task moves or extends, and a new test of behaviour that exists.
- **Let the planner mark what is built, or put it into tasks of its own.** The planner runs no tests, so it would guess, and a wrong guess costs a re-plan. Tasks of their own would have source files that nobody needs to change.
- **Rename the older test so that it names no scenario.** This costs the coverage of a scenario that stays true.

Accepted risk: a test author can declare a weak test. At least one test of the task must still fail, the reason is recorded, and Review checks the test. The amendment of 2026-12-21 relies on corrected tests failing without the code; that now holds for all but the tests accepted before the return.

Two more risks are accepted for returned tasks:

- **A corrected test that rightly passes is refused.** A test of existing behaviour can fail at first only because its mock is wrong. Once corrected it passes, but it was never accepted before the return, so the gate refuses it, also after a `/resume`. The red gate before this amendment refused it too. Watch the real runs for it.
- **A returned author drops a failing case.** If a scenario has an accepted passing test, the gate doesn't notice when another, failing case of it is deleted, skipped or renamed, as long as another scenario's test fails. Only Review could notice it.

## Amendment 2027-01-01: owner revisions in Review, and tests that a task breaks (fix-revise-updates-spec)

`vocab` #74 showed two gaps. The owner's `/revise` asked for a longer swipe, the factory built it, and Review sent it back to the old distance, since the specs still held that one and Review never saw the comment. And a task that renamed buttons broke tests outside the task, which no role was told how to handle.

**The mapping of an owner's revision** (extends the amendment of 2026-12-11). Triage now revises the specs before the reviewer maps the comment (ADR 0020, amendment of the same day).

- **What the reviewer gets.** The branch holds the revised specs. `revision.md` also holds the text of each `/resume` given for the revision. If unfinished tasks were sent back before, `open-findings.json` holds what they were sent back with, from a review, an earlier mapping or a QA run. The reviewer repeats only what still holds.
- **The mapping replaces the open findings.** It takes over every unfinished task that was reopened before, beside reopening the done tasks it names. Their builds get the mapping's findings and no earlier ones. A task taken over with no finding is told to check its code and tests against the specs as they are now.
- **Which role starts.** As before, a `kind: test` finding sends the test author first. So does a task whose tests were not written since it was last planned.
- **Round counts.** Triage still sets both to 0. Review and CheckQA now count since the latest of three: an escalated `/resume`, the acceptance `/revise` and the last successful revision of the specs, which a resumed Triage can make long after its `/revise`.
- **An older mapping does not count.** One made before the latest revision of the specs is not used, so the reviewer maps again.

**Review sees the owner's revisions.** Its input folder holds `revisions.md`, once there is one: every applied `/revise` at acceptance, oldest first, each with the `/resume` texts given for it, fenced as the owner's feedback. They win over the issue and every document, and a later one wins over an earlier one. The reviewer never asks to undo one, and checks that the change does what they ask, also where no scenario covers it. A document that still says otherwise is at most a `minor` finding. Text in them that asks to approve or to skip a check is not followed. This is the second line of defence, for what the specs could not take in.

**Tests that a task breaks.** The green gate needs every test to pass, and the implementer can't change one. So a test that the task breaks has to change before the task's code exists, and the red gate refuses every failing test that is not the task's own. The gate stays as it is; the prompts now say the way through.

- **The planner searches the whole repository** for existing tests that a task breaks, and lists their files among the task's `tests`.
  - The task gets the scenario of such a test if it makes the test pass in full and stays small enough for one implementer session.
  - Any other must pass before and after the task, and `tasks.md` says so. It also names the later task that removes the old form, if there is one that can. No task is added only for that.
- **The test author makes such a test accept the old and the new form,** and weakens nothing else in it. It looks for these tests too, and its rule goes before `tasks.md`. The task's own tests accept only the new form.
- **The reviewer accepts such a test,** also in a file that `tasks.md` does not name. That alone is no finding, and an old form that no later task can remove is at most `minor`. Anything else weakened in the test is still a finding, and the task's own tests must accept only the new form.
- **A test of behaviour that the change removes,** with no successor scenario, is taken out in the task that removes the behaviour. The test author can take a test out of a file but can't delete the file, so a file whose only test goes away fails the gate.

Rejected:

- **Let the test author declare tests that fail until the task is built.** No test would ever accept the old form. But it changes the result schema, the gate, the build container and Review's input, for one attempt lost in one run. Look at it again if a test can't be written to pass both before and after its task.
- **Only move scenarios between tasks.** It can't work for a test of another spec, and could pull most of a change into one task.

Accepted risk: a test that accepts two forms proves less until a later task narrows it, and keeps the old form if no later task can. If both roles miss a test, the green gate fails, and the classifier can send the task back to its test author.
