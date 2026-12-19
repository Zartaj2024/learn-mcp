-- Step 15: transactional outbox for MCP Events. The event row is written in
-- the SAME transaction as the order/threshold change that caused it, so a
-- rolled-back order never emits an event and a committed order never loses one.
-- A queue publishes from the outbox after the tool call has returned.
-- Every event has a stable ID so clients can ignore duplicate deliveries.

CREATE TABLE IF NOT EXISTS sales.event_outbox (
  event_id text PRIMARY KEY,
  org_id text NOT NULL,
  name text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  payload jsonb NOT NULL,                 -- small, actionable fields only
  envelope jsonb NOT NULL,                -- step 7 tenant envelope
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE INDEX IF NOT EXISTS event_outbox_pending_idx
  ON sales.event_outbox (org_id, created_at) WHERE published_at IS NULL;

-- The fallback tool and polling list a company's recent events, published or
-- not, so they need the non-partial index too.
CREATE INDEX IF NOT EXISTS event_outbox_recent_idx
  ON sales.event_outbox (org_id, created_at DESC);

-- Exactly one threshold event per company and month, even when two orders
-- commit at the same moment and both pass the pre-insert check.
CREATE UNIQUE INDEX IF NOT EXISTS event_outbox_threshold_once_idx
  ON sales.event_outbox (org_id, ((payload->>'month')))
  WHERE name = 'sales.threshold_reached';

ALTER TABLE sales.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.event_outbox;
CREATE POLICY tenant_isolation ON sales.event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales.event_outbox TO app_connector;

-- Per-company threshold configuration. Owners set it through a tool; the
-- outbox writer reads it inside the order transaction.
CREATE TABLE IF NOT EXISTS sales.event_settings (
  org_id text PRIMARY KEY,
  threshold numeric(12, 2) NOT NULL DEFAULT 1000.00,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sales.event_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.event_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.event_settings;
CREATE POLICY tenant_isolation ON sales.event_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales.event_settings TO app_connector;
