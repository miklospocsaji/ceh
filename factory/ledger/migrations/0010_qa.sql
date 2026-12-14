-- QA after the test deploy (add-qa-explorer design, "Ledger"; ADR 0003 amendment). The work item
-- state `qa` needs no change: work_items.state has no check constraint. QA attempts and their
-- classifier's are in state `qa`; a QA explorer attempt's result is its report.

-- The QA reports labelled `bug` counted since the work item started or the last `/resume` that
-- met it escalated, for the limit of 2 QA fix rounds.
ALTER TABLE work_items ADD COLUMN qa_rounds integer NOT NULL DEFAULT 0 CHECK (qa_rounds >= 0);
