-- Step 7 adds two things the tenant layer needs: a control-plane registry that
-- says which isolation tier a company uses, and a per-company settings table in
-- the business schema. The registry deliberately has no row-level security: the
-- connector must read it before it knows which database to open. It holds no
-- customer data, only routing metadata.
CREATE TABLE IF NOT EXISTS public.tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL DEFAULT 'shared'
    CHECK (tier IN ('shared', 'dedicated')),
  database_binding text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenants_binding_check
    CHECK (tier = 'shared' OR database_binding IS NOT NULL)
);

GRANT SELECT ON public.tenants TO app_connector;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.tenants FROM app_connector;
REVOKE CREATE ON SCHEMA public FROM app_connector;

-- Settings are business data, so they stay in the tenant database and get the
-- same row-level security as every other sales table. One row per company.
CREATE TABLE IF NOT EXISTS sales.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD'
    CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL DEFAULT 1
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

ALTER TABLE sales.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.company_settings;
CREATE POLICY tenant_isolation ON sales.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON sales.company_settings TO app_connector;
