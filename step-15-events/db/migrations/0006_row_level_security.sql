-- Row-level security is the second guard behind the tool code. The connector
-- role sets app.tenant_id inside each transaction; every policy compares
-- org_id with that setting. With no setting, current_setting(..., true) is
-- null, so the policy matches nothing and the query fails closed.
--
-- Policies are FOR ALL TO PUBLIC (the default) and the tables are FORCEd, so
-- even the owning role cannot read across companies by accident. The seed and
-- data-matrix scripts set app.tenant_id the same way the Worker does.

ALTER TABLE sales.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.customers;
CREATE POLICY tenant_isolation ON sales.customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.categories;
CREATE POLICY tenant_isolation ON sales.categories
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.products;
CREATE POLICY tenant_isolation ON sales.products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.orders;
CREATE POLICY tenant_isolation ON sales.orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.order_items;
CREATE POLICY tenant_isolation ON sales.order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales_1nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales_1nf;
CREATE POLICY tenant_isolation ON staging.flat_sales_1nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_lines_2nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.order_lines_2nf;
CREATE POLICY tenant_isolation ON sales.order_lines_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The comparison view must respect the caller's RLS, not its owner's. Without
-- security_invoker, a view owned by the migration role would read every company.
ALTER VIEW staging.flat_sales_exploded SET (security_invoker = true);

-- The connector can read the teaching tables and read/write the business
-- tables, but it cannot create objects or change the schema.
GRANT USAGE ON SCHEMA sales, staging TO app_connector;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO app_connector;
GRANT SELECT ON sales.order_lines_2nf TO app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON sales.customers, sales.categories, sales.products,
     sales.orders, sales.order_items
  TO app_connector;
REVOKE CREATE ON SCHEMA sales, staging, public FROM app_connector;
REVOKE ALL ON public.step05_migrations FROM app_connector;
