# Tasks

A gap found by the preflight of `add-acceptance-release`'s exit run (task 10.3). A local Claude Code session builds it in `ceh`; no factory role changes the factory.

How it is built:
- Each task's tests are written first and fail for the right reason before its code is written.
- Every push, deploy, AWS write and GitHub write is confirmed with the owner first.

## 1. QA files

- [x] 1.1 Write failing tests, then `qa.files` in the target schema and loader, and `vocab`'s three files. Verify with the scenarios vocab's QA files load, QA file with a path is refused and Missing QA file is refused.
- [x] 1.2 Write failing tests, then the copies in `factory-qa` and their paths in the prompt. Verify with the scenarios QA prompt lists the files per browser and QA files are not kept as evidence.
- [x] 1.3 Write failing tests, then the `qa-explorer` prompt. Verify with the scenarios Scenario without its file is skipped and QA explorer knows its browsers share a user.
- [x] 1.4 Write docker tests with an upload page on the fixture site. Verify with the scenarios Browser uploads a QA file and Browser refuses a file outside its folders.
- [x] 1.5 Amend ADR 0014 (the target's `qa.files` and `qa-files/`) and ADR 0019 (how the files reach the browsers), and the `targets/<name>` line of `CLAUDE.md`.

## 2. Gates and the cloud

- [x] 2.1 Run `pnpm gates coverage --change add-qa-files --tests factory`, `pnpm check` and `pnpm test:docker`. Verify all three pass, and record the results here.
  - 2026-12-13: all three pass. Coverage: no scenario missing. `pnpm check`: 1757 tests in 99 files, specs 10 passed. `pnpm test:docker`: 24 tests in 4 files. The first docker run failed on Worker image holds no secrets, which refuses a file named `vocab.db` in any image; the copies were renamed, and that test is unchanged. The test for QA files are not kept as evidence passed before its code, since only the PNG files directly in an output folder were ever uploaded.
- [x] 2.2 `pnpm infra:diff` with the owner, with no execution running, then deploy once the owner confirms. Verify in `add-acceptance-release`'s exit run that QA uploads `vocab.db` on both viewports. Record the result here.
  - The owner diffed and deployed on 2026-12-13 (`Factory` `UPDATE_COMPLETE`). 2026-12-14, `vocab` #49: QA uploaded `kindle-older.db`, `kindle.db` and `not-a-database.db` on both viewports (attempts 1 and 4), and the app showed the expected counts and refusal. Details in `add-acceptance-release`'s `design.md`, "Exit run".
