-- 3NF: each fact lives in the table that describes it. Customer details move
-- to customers, category and catalog price to categories/products, and the
-- order date to orders. unit_price stays on order_items on purpose: the price
-- paid at the time of sale must not change when the catalog price changes.
CREATE TABLE IF NOT EXISTS sales.customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  CONSTRAINT customers_pkey PRIMARY KEY (org_id, customer_id),
  CONSTRAINT customers_email_key UNIQUE (org_id, email),
  CONSTRAINT customers_email_check CHECK (position('@' in email) > 1)
);

CREATE TABLE IF NOT EXISTS sales.categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL,
  CONSTRAINT categories_pkey PRIMARY KEY (org_id, category_id),
  CONSTRAINT categories_name_key UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS sales.products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  name text NOT NULL,
  category_id text NOT NULL,
  catalog_price numeric(10, 2) NOT NULL,
  CONSTRAINT products_pkey PRIMARY KEY (org_id, product_id),
  CONSTRAINT products_name_key UNIQUE (org_id, name),
  CONSTRAINT products_category_fkey FOREIGN KEY (org_id, category_id)
    REFERENCES sales.categories (org_id, category_id) ON DELETE RESTRICT,
  CONSTRAINT products_catalog_price_check CHECK (catalog_price >= 0)
);

CREATE TABLE IF NOT EXISTS sales.orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  order_date date NOT NULL,
  CONSTRAINT orders_pkey PRIMARY KEY (org_id, order_id),
  CONSTRAINT orders_customer_fkey FOREIGN KEY (org_id, customer_id)
    REFERENCES sales.customers (org_id, customer_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS sales.order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL,
  product_id text NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  CONSTRAINT order_items_pkey PRIMARY KEY (org_id, order_id, line_no),
  CONSTRAINT order_items_order_product_key UNIQUE (org_id, order_id, product_id),
  CONSTRAINT order_items_order_fkey FOREIGN KEY (org_id, order_id)
    REFERENCES sales.orders (org_id, order_id) ON DELETE RESTRICT,
  CONSTRAINT order_items_product_fkey FOREIGN KEY (org_id, product_id)
    REFERENCES sales.products (org_id, product_id) ON DELETE RESTRICT,
  CONSTRAINT order_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT order_items_unit_price_check CHECK (unit_price >= 0)
);

INSERT INTO sales.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id,
  'C-' || md5(customer_email) AS customer_id,
  customer_name,
  customer_email,
  customer_city
FROM sales.order_lines_2nf
ORDER BY org_id, customer_email, order_date
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO sales.categories (org_id, category_id, name)
SELECT DISTINCT
  org_id,
  'CAT-' || upper(regexp_replace(category_name, '[^A-Za-z0-9]+', '-', 'g')) AS category_id,
  category_name
FROM sales.order_lines_2nf
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO sales.products (org_id, product_id, name, category_id, catalog_price)
SELECT
  org_id,
  product_id,
  max(product_name) AS name,
  'CAT-' || upper(regexp_replace(max(category_name), '[^A-Za-z0-9]+', '-', 'g')) AS category_id,
  max(catalog_price) AS catalog_price
FROM sales.order_lines_2nf
GROUP BY org_id, product_id
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT
  org_id,
  order_id,
  'C-' || md5(customer_email) AS customer_id,
  order_date
FROM sales.order_lines_2nf
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  org_id,
  order_id,
  row_number() OVER (PARTITION BY org_id, order_id ORDER BY product_id)::integer AS line_no,
  product_id,
  quantity,
  unit_price
FROM sales.order_lines_2nf
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
