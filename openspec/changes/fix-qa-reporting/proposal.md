# Proposal

## Why

On `vocab` issue #60 (25 December 2026) QA ended `clean`, and the factory waited for acceptance. Two things it wrote misled the owner:

- `/status` said "QA: 0 of 2 QA rounds, last QA verdict: `clean`". A round there is a fix round that QA caused, but the line reads as if no QA had run, and the owner took the work item for stuck.
- The QA report on pull request #64 opened its screenshots with eight images of one skipped scenario, "Progress is requested at most every three seconds". The explorer had taken them as a stopwatch on its second try. They show nothing that the skip's note doesn't say, and they push the useful images down.

## What Changes

- `/status` gives QA's last verdict first, and calls the count what it is: "QA: last verdict `clean`; 0 of 2 QA fix rounds used". Before the first report it says "QA: no QA report yet; 0 of 2 QA fix rounds used".
- The count shown never goes over the limit. Today a third report labelled `bug`, which escalates and starts no fix round, shows as "3 of 2".
- The screenshots of a skipped check are neither published nor shown in the QA report. The table still gives the reason for the skip, and the notes still explain it. The files stay in the artifact bucket with the session's other output.

Out of scope:

- `/status`'s review line, and the "QA rounds" and "Review rounds" lines of the acceptance comment and the pull request's body
- the QA explorer's prompt: it already says that a skipped scenario needs no screenshot, and evidence of a try is harmless in the artifact bucket
- a limit on the screenshots of passed, failed or blocked checks
- the minor findings QA reported on #60, which are `vocab`'s
- QA reports already posted

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `orchestration`: what `/status` says about QA, and which screenshots a QA run publishes and its report shows

## Impact

- Code: `factory/orchestrator/src/commands/replies.ts`, `qa-comment.ts` and `check-qa.ts`, with their tests
- Docs: `CLAUDE.md` and `docs/m4-review-preview-qa-release.md`
- No change to the ledger, the artifact schemas, the state machine, the roles or the infrastructure. It takes effect with new images.
