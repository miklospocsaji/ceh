# Tasks

## 1. Lookup counts

- [ ] 1.1 Count the lookups of each word summary
  - Scenarios: Summary holds its number of lookups; Summary without its number of lookups is refused
  - Files: `app/domain/src/word-summary.ts`, `app/contracts/src/word-summary.ts`
  - Tests: `app/domain/test/word-summary.test.ts`, `app/domain/test/word-line.test.ts` (its `WordSummary` data)
  - Finishes I1: `WordSummary.lookups` is `z.number().int().positive()`
