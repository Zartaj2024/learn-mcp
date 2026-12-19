-- Step 15: durable sales-report runs. Each row is one Workflow run, keyed by
-- the company and the Workflow instance ID. A retried step upserts the same
-- row, so replaying a run never creates a second report, and the status tool
-- can find a run by the ID the model was given. Row-level security keeps one
-- company's reports invisible to another.

CREATE TABLE IF NOT EXISTS sales.reports (
  org_id text NOT NULL,
  run_id text NOT NULL,
  user_id text NOT NULL,                 -- the signed-in user who started it
  year integer NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'awaiting_approval',
                      'approved', 'published', 'refused', 'failed')),
  current_step text,                      -- the step the run is working on
  summary jsonb,                          -- monthly/product/customer totals
  approver_id text,
  decided_at timestamptz,
  refusal_reason text,                    -- set when the run is refused
  error_reason text,                      -- set when a step fails
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CONSTRAINT reports_pkey PRIMARY KEY (org_id, run_id)
);

CREATE INDEX IF NOT EXISTS reports_user_idx
  ON sales.reports (org_id, user_id, created_at DESC);

ALTER TABLE sales.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.reports;
CREATE POLICY tenant_isolation ON sales.reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales.reports TO app_connector;
