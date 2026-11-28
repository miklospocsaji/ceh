-- Review and fix rounds (add-reviewer design, "Ledger"; ADR 0003 amendment). The work item
-- state `reviewing` needs no change: work_items.state has no check constraint.

-- The `changes-requested` reviews counted since the work item started or the last `/resume`
-- that met it escalated, for the limit of 2 rounds.
ALTER TABLE work_items ADD COLUMN review_rounds integer NOT NULL DEFAULT 0 CHECK (review_rounds >= 0);

-- The review attempt that reopened a task for a fix round; null for a task never reopened.
-- A task's retry limits count from the later of its plan attempt and this one.
ALTER TABLE tasks ADD COLUMN reopened_by bigint REFERENCES attempts (id);
