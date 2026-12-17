# Proposal

## Why

`vocab` issue #53 (browse a trajectory's words) reached acceptance on 17 December 2026 with a QA report labelled `clean`. The report covered 59 scenarios on two viewports, 118 cells. 41 cells passed, none failed, and 77 were `skipped`:

| | pass | skipped |
| --- | --- | --- |
| desktop | 31 | 28 |
| mobile | 10 | 49 |

- **Most skips are scenarios a browser could check.** 55 skipped cells give the reason "Not checked: test budget ran out". Among them are "A to Z order", "Sentences follow the chosen book", "Back link returns to the list" and almost every scenario on mobile.
  - Others give a reason that is really an ordering problem. For example, "Empty trajectory details hold zero totals" was skipped on mobile because "the trajectory was already filled by the time mobile ran".
  - The QA explorer's prompt allows `skipped` only when "no browser can observe it", and says "A scenario you could have checked but did not is never `skipped`".
- **The budget had not run out.** The session ended normally after 37 of its 60 turns and $0.38 of its $1.50, in under two minutes. The prompt tells the explorer to "work economically: you have a limited number of turns", without saying how many. It stopped early and called what it left `skipped`.
- **The run could not have covered the change anyway.** 118 cells do not fit in 60 turns. A large change needs more than one session to check, and today a session that hits its turn cap escalates at once.
- **CheckQA checks only the shape of a report.** It checks that every cell is present, that each skip has a note and that the screenshots exist. It then routes on the explorer's own verdict. A `clean` report with two thirds of its cells unchecked goes to acceptance, and the acceptance comment calls it `clean`.

The owner then reads `clean` and may `/approve` a change that nothing has tried in a browser.

## What Changes

- **A new cell status, `unchecked`.** It means a browser could check the scenario, but this session did not: it ran short of turns or budget, or the app's state no longer allowed it.
  - `skipped` keeps its meaning: no browser can observe the scenario, or it needs a file QA was not given.
  - The explorer's prompt says to report `unchecked` honestly and never to call it `skipped`. It replaces "work economically" with the session's actual turn cap and budget, and asks the explorer to check desktop and mobile in turn, scenario by scenario, so that both viewports get covered.
- **Skips of browser scenarios are refused, cell by cell.**
  - A scenario is a *browser scenario* when one of its tests is under the target's browser test paths, a new list under `qa` in `target.yaml` (`vocab`: `app/web/test/**`). CheckQA finds a scenario's tests as the coverage gate does, by the scenario's title in the test names.
  - CheckQA turns a `skipped` cell of a browser scenario into `unchecked`, keeping its note, and records the change in `check.json`. It does not refuse the whole report, so the cells that were checked are kept.
  - A scenario with no browser test may still be checked in a browser, and often is, such as "Large trajectory is paged". Its skip is accepted when the note gives a reason, as today.
- **Continuation attempts check the rest.**
  - When an accepted report has `unchecked` cells and no `fail` or `blocked` cell, the next QA attempt gets only the unchecked cells as its scenarios.
  - CheckQA merges that attempt's results with the ones already accepted in the QA run. A cell's latest result counts.
  - At most 2 continuation attempts follow a report in a QA run. They count toward neither the 3 failed attempts nor the QA rounds.
  - A report with a `fail` or `blocked` cell, or a `blocker` or `major` finding, is `issues` as today, whatever is still unchecked. Its fix round's QA checks every cell again.
- **CheckQA sets the verdict.** It derives the verdict from the merged cells instead of taking the explorer's:
  - `issues` as today
  - `clean` only when no cell is `unchecked`
  - `incomplete` when cells are still `unchecked` after the last continuation attempt

  An `incomplete` run goes to acceptance like a clean one. The pull request's report and the "Ready for acceptance" comment say "incomplete" and list the unchecked cells, so the owner knows what to try.
- **Reporting.**
  - The QA report on the pull request shows `unchecked` cells and the skips CheckQA turned into `unchecked`.
  - `/status` names the last verdict as `clean`, `issues` or `incomplete`.
  - The acceptance comment gives the counts per status and viewport.

Affected capabilities:
- `orchestration`: CheckQA's checks, continuation attempts, the verdict and its routing, and the acceptance comment.
- `roles`: the QA explorer's prompt and report schema, and the target config's browser test paths.

Milestone: M4.5. M4.5 is still only proposed (brief section 7), so adding this change to its scope is the owner's decision.

## Out of scope

- **Judging skip notes by their text.** Checking a `skipped` note's wording, such as rejecting "budget", with a pattern or a model. The test-path rule and the new status replace that.
- **Browser checks for non-browser scenarios.** Making a scenario that only an API test covers count as a browser scenario. The explorer still checks those where it can.
- **Raising the explorer's limits.** Changing the QA explorer's turn cap or budget, its timeout, or the number of QA rounds. Continuation attempts are the way to cover a large change.
- **More logins.** A second QA login for scenarios about another user's data. These stay `skipped`.
- **A QA-only rerun command.** A command that re-runs QA on a work item that awaits acceptance.
- **Re-checking #53.** Its report stays as posted; the owner checks its skipped cells by hand.
