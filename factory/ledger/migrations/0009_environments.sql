-- The environments a work item deploys to, and the queue of those waiting for one
-- (add-test-deploy design, "The lock"; ADR 0003 amendment). One work item holds a target's
-- `test` at a time; the others wait first come, first served, each with the task token of its
-- paused AcquireTest. A row is created on first use. Every change locks the environment's row,
-- after the work item's own when both are locked.
CREATE TABLE environments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository text NOT NULL,
  name text NOT NULL,
  holder bigint REFERENCES work_items (id),
  held_since timestamptz,
  UNIQUE (repository, name),
  CHECK ((holder IS NULL) = (held_since IS NULL))
);

-- The order of the queue is the id. A work item waits for at most one environment; asking again
-- replaces its token and keeps its place.
CREATE TABLE environment_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id bigint NOT NULL REFERENCES environments (id),
  work_item_id bigint NOT NULL UNIQUE REFERENCES work_items (id),
  task_token text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX environment_queue_order_idx ON environment_queue (environment_id, id);
