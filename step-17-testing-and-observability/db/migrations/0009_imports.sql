-- Background order imports. Each import is one tenant-scoped job; per-row
-- status lets retries and the dead-letter queue finish the import without
-- duplicating orders. Idempotency key: (org_id, import_id, row_number).

CREATE TABLE IF NOT EXISTS sales.imports (
  org_id text NOT NULL,
  import_id text NOT NULL,
  user_id text NOT NULL,
  status text NOT NULL DEFAULT 'processing',   -- processing / finished / refused
  refused_reason text,
  total_rows integer NOT NULL DEFAULT 0,
  rows_done integer NOT NULL DEFAULT 0,
  rows_failed integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT imports_pkey PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS sales.import_rows (
  org_id text NOT NULL,
  import_id text NOT NULL,
  row_number integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',      -- pending / done / failed
  reason text,                                 -- failure reason when failed
  order_id text,                               -- created order when done
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_rows_pkey PRIMARY KEY (org_id, import_id, row_number)
);

CREATE INDEX IF NOT EXISTS imports_user_idx
  ON sales.imports (org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS import_rows_status_idx
  ON sales.import_rows (org_id, import_id, status);

ALTER TABLE sales.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.imports;
CREATE POLICY tenant_isolation ON sales.imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.import_rows;
CREATE POLICY tenant_isolation ON sales.import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE
  ON sales.imports, sales.import_rows
  TO app_connector;
