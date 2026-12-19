-- Step 15: MCP Tasks backed by the step 13 Workflow runs. One row is one task,
-- keyed by the caller's company and the Workflow instance ID: the task ID *is*
-- the run ID, so any stateless copy of the Worker can answer a task lookup by
-- reading durable state instead of keeping it in memory. Row-level security
-- keeps another company's task IDs invisible (a foreign ID looks like a
-- missing one), and the connector role cannot change the schema.

CREATE TABLE IF NOT EXISTS sales.tasks (
  org_id text NOT NULL,
  task_id text NOT NULL,                  -- the Workflow instance ID
  user_id text NOT NULL,                  -- the signed-in user who started it
  year integer NOT NULL,
  status text NOT NULL DEFAULT 'working'
    CHECK (status IN ('working', 'input_required', 'completed',
                      'failed', 'cancelled')),
  status_message text,                    -- real progress from the Workflow steps
  cancel_reason text,
  input_responses jsonb,                  -- answers sent with tasks/update
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tasks_pkey PRIMARY KEY (org_id, task_id)
);

CREATE INDEX IF NOT EXISTS tasks_user_idx
  ON sales.tasks (org_id, user_id, created_at DESC);

ALTER TABLE sales.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.tasks;
CREATE POLICY tenant_isolation ON sales.tasks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales.tasks TO app_connector;
