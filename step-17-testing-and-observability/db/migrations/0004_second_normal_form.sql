-- 2NF: the composite key is (org_id, order_id, product_id), but customer and
-- product facts still depend on only part of that key. This table is kept so
-- NOTES.md can show the exact columns that 3NF removes.
CREATE SCHEMA IF NOT EXISTS sales;

CREATE TABLE IF NOT EXISTS sales.order_lines_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  product_id text NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  order_date date NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  catalog_price numeric(10, 2) NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  CONSTRAINT order_lines_2nf_pkey PRIMARY KEY (org_id, order_id, product_id)
);

INSERT INTO sales.order_lines_2nf (
  org_id, order_id, product_id, customer_name, customer_email, customer_city,
  order_date, product_name, category_name, catalog_price, quantity, unit_price
)
SELECT
  org_id,
  order_id,
  CASE product_name
    WHEN 'Laptop' THEN 'P-LAPTOP'
    WHEN 'Mouse' THEN 'P-MOUSE'
    WHEN 'Monitor' THEN 'P-MONITOR'
    WHEN 'Keyboard' THEN 'P-KEYBOARD'
    WHEN 'Desk' THEN 'P-DESK'
    WHEN 'Chair' THEN 'P-CHAIR'
    WHEN 'Notebook' THEN 'P-NOTEBOOK'
    WHEN 'Pen' THEN 'P-PEN'
    ELSE 'P-' || upper(regexp_replace(product_name, '[^A-Za-z0-9]+', '-', 'g'))
  END AS product_id,
  customer_name,
  customer_email,
  customer_city,
  order_date,
  product_name,
  category_name,
  unit_price AS catalog_price,
  quantity,
  unit_price
FROM staging.flat_sales_1nf
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
