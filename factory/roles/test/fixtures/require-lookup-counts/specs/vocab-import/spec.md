## ADDED Requirements

### Requirement: Word summaries hold their number of lookups
Every word summary SHALL hold the number of lookups of its word in its book, a whole number of at least 1. The `WordSummary` contract SHALL require that number: a word summary without it SHALL be refused.

#### Scenario: Summary holds its number of lookups
- **WHEN** a book's lookups are "serendipity", "quixotic" and "serendipity"
- **THEN** its word summaries say 2 lookups for "serendipity" and 1 for "quixotic"

#### Scenario: Summary without its number of lookups is refused
- **WHEN** a word summary that holds a word and a book but no number of lookups is checked against the `WordSummary` contract
- **THEN** it is refused
