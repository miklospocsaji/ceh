# Design

## Overview

`WordSummary` gets the field `lookups`, and `summarizeWords` fills it by counting how often each word occurs in the lookups it is given.

## Components

### `summarizeWords` (`app/domain/src/word-summary.ts`)

`export function summarizeWords(bookId: string, words: readonly string[]): WordSummary[]` keeps its signature. It returns one summary per distinct word, in the order the words first occur, with `lookups` set to how often the word occurs in `words`. It does not change its input.

### `wordLine` (`app/domain/src/word-line.ts`)

No change. It does not show the number.

## Contracts

`app/contracts/src/word-summary.ts`: `WordSummary` gets `lookups`, for now optional.

### Interim forms

| id | file | interim form | final form | waits for |
| --- | --- | --- | --- | --- |
| I1 | `app/contracts/src/word-summary.ts` | `WordSummary.lookups` is `z.number().int().positive().optional()` | `WordSummary.lookups` is `z.number().int().positive()` | `summarizeWords` returns it, and the `WordSummary` data in `app/domain/test/word-line.test.ts` holds it |

## Decisions that need an ADR

None.

## Risks

- Until task 1.1 is done, a summary without its number of lookups is still valid. It never leaves the branch.

## Open questions

None.
