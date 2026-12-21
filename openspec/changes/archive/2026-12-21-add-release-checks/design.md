# Design

## Context

See `proposal.md` for the motivation. What shapes the approach:

- **The deployer already checks the assembly.** `checkAssembly` (`factory/worker/src/assembly.ts`) reads the assembly's JSON, takes the account, region and stacks from the target in the image, and answers a rule and a detail. `deploy.ts` turns a refusal into the outcome `assembly-refused`, which escalates with no classifier, for `test` and `prod`. It never opens a template beyond checking that the file exists.
- **`vocab`'s templates are plain.** Synthesised at `5f0dfab` on 14 December 2026, the two hold 26 resource types between them. Every role trusts a `Service` only. Every allowed resource is a `Ref` or `Fn::GetAtt` of the same template, an SSM parameter's value, or the CDK asset bucket. The one `*` is for CloudFront invalidations. The only managed policy is `AWSLambdaBasicExecutionRole`.
- **The environments differ by one parameter:** `/vocab/base/<env>/database-secret-arn`. Both use the same cluster ARN, so the secret is what keeps `test` out of prod's database.
- **CheckQA already refuses reports.** `reportProblem` (`check-qa.ts`) checks scenarios, viewports and screenshots. A refused report is an `invalid-result` attempt, retried with its evidence up to 3 times.
- **What QA did in the exit run,** counted from its reports on `vocab` pull request #51:

  | QA attempt | Checked on a viewport | Skipped on one viewport after checking the other |
  | --- | --- | --- |
  | 3 (`clean`) | 15 of 38 | 9, one of them rightly (a phone-only scenario) |
  | 4 (`clean`) | 15 of 38 | 7, one of them rightly |

**Prototype.** A throwaway version of the rules below, run on both real templates, passed each against its own lists. It refused `prod`'s template against `test`'s lists, and all eight seeded violations: a prod parameter, a secret on `*`, a literal ARN, a foreign trust, `AdministratorAccess`, a policy on a literal role name, a dynamic reference and an IAM user.

## Goals / Non-Goals

**Goals:**
- An agent's mistake in a template cannot reach the other environment or open the account, whether or not the reviewer sees it.
- `clean` means QA checked everything it could, on both viewports.

**Non-Goals:**
- Stopping a determined attacker. The app's code still runs with whatever the template legitimately grants.
- Checking templates for quality, cost or anything that is not about access.
- Making QA cover what a browser cannot see. Unit tests do that.

## Decisions

1. **Allow lists, not deny lists.** A rule such as "no mention of `prod`" misses a name built with `Fn::Join` and anything nobody thought of. The check names what may be there and refuses the rest, including an intrinsic function it cannot resolve.
   - *Rejected:* `cdk-nag` or CloudFormation Guard. Both bring general rule sets and a dependency, and neither knows which parameter belongs to which environment.

2. **It runs in the deployer, inside `checkAssembly`,** in a file of its own, `factory/worker/src/template.ts`: a pure function from a parsed template and its lists to a rule and a detail. The deployer is the last step before CloudFormation, runs no agent code, and covers `test` and `prod`. The rules get their own names: `resource-type`, `parameter`, `reference`, `trust` and `access`.
   - *Rejected:* in the synth task. Agent code runs there, so it could change the result.

3. **Resource types and parameters are the target's; the rest is code.** `environments.resourceTypes` is one list for both environments, since one app stack is deployed twice. `environments.test.parameters` and `environments.prod.parameters` are lists of names. Work items cannot change them, as with stacks and writable globs. The service-only trust, the managed policy, the actions allowed on `*` and the asset bucket's name are constants beside the check, since they hold for any CDK target.
   - *Rejected:* types as a constant in code. A second target would have other types.

4. **How a value is resolved.** The check turns a value into text. `Ref` of a pseudo parameter becomes its real value. `Ref` or `Fn::GetAtt` of a resource of the template, or of a listed parameter, becomes a marker. `Fn::Join` and `Fn::Sub` are put together from their parts. Anything else is unresolved, and refused where the check needs it. A resource is the stack's own when its text is one marker, optionally followed by a suffix that starts with `/` or `:`.

5. **Every policy statement is found by walking the template,** not by a list of places: any object with an `Effect` and an `Action` or `NotAction`. So bucket policies, inline role policies and later queue policies are covered without a change. `Deny` statements pass. `NotAction`, `NotResource` and `NotPrincipal` in an allowing statement are refused.

6. **A skip reason is a field, and `unchecked` is a status.** The worker needs something it can compare, and a note is free text. `skipReason` is required on every entry, `null` unless the status is `skipped`, so structured output always has it. `unchecked` gives an honest model a true answer. Without it, a session that ran out of turns must choose between `skipped` and `blocked`, as attempt 2 did.
   - *Rejected:* treating `unchecked` as `blocked`. The report would go to the classifier, which deploys again or starts a fix round for something no build role can fix.

7. **The skip rule needs no judgement.** If QA checked a scenario on one viewport, then a browser can observe it, its files are there and the situation can be arranged. So `not-observable`, `missing-file` or `cannot-arrange` on the other viewport is a contradiction. `other-viewport` is the one exception, for a scenario that is about one viewport. The model could misuse it, and the report's table on the pull request would show that.

8. **An incomplete report is a failed attempt, not a new outcome.** It uses the existing retry: the next attempt gets the list as evidence and runs the whole plan again. The third failure escalates. No state, exit code or migration is added. A report with real issues counts although incomplete, since the fix round ends in a fresh QA run anyway.
   - `maxTurns` rises from 60 to 100. Attempts 3 and 4 took 50 and 47 turns, and would have had 8 and 6 more scenarios to run.
   - *Rejected for now:* one session per viewport, D9's fallback in the M4 document. It doubles the set-up, and is the next step if 100 turns are too few.

9. **M4.5 ends with this change.** The brief and the M4 document record it, with the owner's confirmation in task 4.1:
   - the template check: done here
   - the e2e gate: after the UX direction (M5), since its tests would cover a UI that is about to change
   - auto-merge: until QA's verdict has proved itself over several real features
   - the QA login provisioned by the target: dropped, as the owner's works. A QA user of its own, so that screenshots stop showing the owner's email address, stays open
   - M5 (UX directions) moves after M6's `vocab` workload

**ADRs.** No new one. Amend 0018 (the template check), 0014 (the target's lists) and 0019 (the statuses, the skip rule and QA's own data).

## Risks / Trade-offs

- **A refused template is found late,** after Build and Review. → The escalation names the rule and the resource. If the design is right and the list is short, the owner adds the type or parameter in `ceh`, deploys, and `/resume`s. An issue that needs new infrastructure gets its lists extended first: M6's enrichment will need queue types and an API key's parameter. If it happens often, the check can move before Review.
- **A CDK upgrade can change what templates hold.** → It is already a deliberate change in both repositories. The "vocab's templates pass" test uses real templates, regenerated with the upgrade.
- **What the check does not see:** what deployed code does with its permissions; and Route 53 records, since the hosted zone is shared and a `test` template could add a record under prod's name. CloudFormation refuses to create one that exists already. Accepted.
- **QA may fail more often,** and three refused reports in a row escalate. → The evidence names exactly what was missing, and the cap is higher. Watch the first three work items.
- **The model can call an unchecked scenario `not-observable` on both viewports.** The skip rule cannot catch that. → The coverage count and the reasons in the table show it to the owner.
- **QA deletes its own entries at the end,** so a session that stops early leaves them behind. → The next one doesn't rely on what it finds.

## Migration Plan

1. Deploy with no execution running or paused, and no work item stopped in `qa`: a stored report without `skipReason` no longer parses, and `/resume` of such a work item would not find its findings.
2. No ledger migration, and no change to the state machine, IAM or `vocab`.
3. Rollback: deploy the previous commit, under the same condition.

## Proof run (task 4.3)

`vocab` issue #53 (pull request #54), resumed by the owner's `/revise` after the deploy of 17 December 2026. It was released on 21 December 2026, after `add-qa-skip-check` was deployed. Times are CET.

| Time | Step |
|---|---|
| 18 Dec 18:36 | `/revise`; Triage reopens task 1.2 (18:38) |
| 18:53 to 19:24 | Review asks for a fix on task 1.5, then approves |
| 19:27 | `test` deploy 2: the template check passes; the deploy fails, since Aurora was paused |
| 19:33 | `test` deploy 4: refused by CloudFormation (`UPDATE_ROLLBACK_FAILED`); escalated at 19:34 |
| 19 Dec 09:18 | `VocabApp-test` repaired with `continue-update-rollback` |
| 10:39 | `/resume`; Review approves at 10:40 |
| 10:43 to 10:45 | `test` deploy 6: the template check and the deploy pass |
| 10:46 to 10:58 | QA attempts 3 to 5, all refused; escalated at 10:58 |
| 21 Dec 19:37 | `/resume`, with `add-qa-skip-check` deployed |
| 19:39 to 19:43 | `test` deploy 7: the template check and the deploy pass |
| 19:43 to 20:07 | QA attempts 6 to 12: the run ends `clean`, and acceptance is asked |
| 20:48 | `/approve`; the archive, then the factory merges #54 as `1447360` |
| 20:54 to 20:56 | production deploy 8: the template check and the deploy pass, and the smoke check answers with `1447360` |

**Template check.** It accepted `VocabApp-test` in deploys 2, 6 and 7, and `VocabApp-prod` in deploy 8. It refused nothing, so the run shows only that it lets a right template through.

**QA under this change.** The change has 59 scenarios on two viewports, 118 results. All three reports said `clean` and were refused for their `unchecked` scenarios:

| Attempt | pass | skipped | unchecked | Turns (of 100) | Estimated cost |
|---|---|---|---|---|---|
| 3 | 48 | 3 | 67 | 91 | $0.67 |
| 4 | 18 | 1 | 99 | 32 | $0.26 |
| 5 | 39 | 55 | 24 | 69 | $0.56 |

- The rule held: before it, attempt 2's report (17 December) skipped 77 of the 118 and was accepted as `clean`.
- The only scenario skipped on one viewport alone was "Trajectory page fits a phone", as `other-viewport`.
- Attempts 4 and 5 stopped with turns left, though each was given the scenarios the last one had not checked.
- Each attempt starts from nothing, so passes are not carried over. A change of this size needs the continuation attempts that `add-qa-skip-check` proposes.

**The accepted QA report** came from `add-qa-skip-check`'s run (its `design.md`, "Proof run", has each session's turns and cost: 6 sessions and an estimated $7.59).
- The only scenario skipped on one viewport alone is "Trajectory page fits a phone" on `desktop`, as `other-viewport`.
- The acceptance comment says that QA checked 31 of 33 browser scenarios and that 26 more are covered by tests, as the report does.
