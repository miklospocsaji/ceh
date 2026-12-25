# Proposal

## Why

The word list shows each word of a book, but not how often it was looked up. Learners want to start with the words they look up most.

## What Changes

- Every word summary holds the number of lookups of its word in its book.
- A word summary without that number is no longer valid.
- Out of scope: showing the number in the word list, and ordering the list by it.

## Capabilities

### New Capabilities

### Modified Capabilities
- `vocab-import`: word summaries hold their number of lookups.

## Impact

- `app/contracts`: the existing `WordSummary` contract gets a new required field.
- `app/domain`: the function that makes the summaries counts the lookups.
