-- 1NF: one value per cell. The pipe-delimited cells from the spreadsheet are
-- exploded into one row per product. Customer and product facts are still
-- repeated, which is expected here: this migration only fixes the shape.
CREATE TABLE IF NOT EXISTS staging.flat_sales_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  quantity integer NOT NULL,
  CONSTRAINT flat_sales_1nf_pkey PRIMARY KEY (org_id, order_id, product_name)
);

-- The view reads the original spreadsheet, so compare_designs can query the
-- messy source without changing it or writing dynamic SQL.
CREATE OR REPLACE VIEW staging.flat_sales_exploded AS
WITH slots AS (
  SELECT 1 AS slot_no UNION ALL SELECT 2 UNION ALL SELECT 3
), parts AS (
  SELECT 1 AS part_no UNION ALL SELECT 2 UNION ALL SELECT 3
), cells AS (
  SELECT
    f.org_id,
    f.order_id,
    f.order_date,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    p.part_no,
    CASE s.slot_no WHEN 1 THEN f.product_1 WHEN 2 THEN f.product_2 ELSE f.product_3 END AS product_cell,
    CASE s.slot_no WHEN 1 THEN f.category_1 WHEN 2 THEN f.category_2 ELSE f.category_3 END AS category_cell,
    CASE s.slot_no WHEN 1 THEN f.price_1 WHEN 2 THEN f.price_2 ELSE f.price_3 END AS price_cell,
    CASE s.slot_no WHEN 1 THEN f.qty_1 WHEN 2 THEN f.qty_2 ELSE f.qty_3 END AS qty_cell
  FROM staging.flat_sales AS f
  CROSS JOIN slots AS s
  CROSS JOIN parts AS p
), exploded AS (
  SELECT
    org_id,
    order_id,
    order_date,
    customer_name,
    customer_email,
    customer_city,
    NULLIF(coalesce(trim(split_part(product_cell, '|', part_no)), ''), '') AS product_name,
    NULLIF(coalesce(trim(split_part(category_cell, '|', part_no)), ''), '') AS category_name,
    NULLIF(coalesce(trim(split_part(price_cell, '|', part_no)), ''), '') AS unit_price,
    NULLIF(coalesce(trim(split_part(qty_cell, '|', part_no)), ''), '') AS quantity
  FROM cells
)
SELECT
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category_name,
  unit_price::numeric(10, 2) AS unit_price,
  quantity::integer AS quantity
FROM exploded
WHERE product_name IS NOT NULL;

INSERT INTO staging.flat_sales_1nf (
  org_id, order_id, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, unit_price, quantity
)
SELECT
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category_name,
  unit_price,
  quantity
FROM staging.flat_sales_exploded
ON CONFLICT (org_id, order_id, product_name) DO NOTHING;
