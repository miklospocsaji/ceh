-- Acceptance and release (add-acceptance-release design, "Ledger"; ADR 0003 amendment). The work
-- item states `awaiting-acceptance`, `releasing`, `released` and `rejected` need no change:
-- work_items.state has no check constraint. A production deploy is one `deploy` attempt in state
-- `releasing`; Triage's reviewer attempt is in state `reviewing`, naming the `/revise` comment.

-- After a clean QA run the owner accepts the change as built: an approval of kind `acceptance`.
ALTER TABLE approvals DROP CONSTRAINT approvals_kind_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check CHECK (kind IN ('proposal', 'design', 'acceptance'));

-- An acceptance is also closed when its pull request is closed unmerged (`rejected`) or merged by
-- hand (`merged-by-hand`). No pull request exists while a proposal or design awaits approval.
ALTER TABLE approvals DROP CONSTRAINT approvals_outcome_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_outcome_check CHECK (outcome IN ('approved', 'revise', 'aborted', 'rejected', 'merged-by-hand'));
ALTER TABLE approvals ADD CONSTRAINT approvals_outcome_kind CHECK (outcome NOT IN ('rejected', 'merged-by-hand') OR kind = 'acceptance');
