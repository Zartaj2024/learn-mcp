-- The messy spreadsheet. One row is one order, but customer and product facts
-- are repeated on every row, and a few cells hold several products at once.
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_1 text,
  category_1 text,
  price_1 text,
  qty_1 text,
  product_2 text,
  category_2 text,
  price_2 text,
  qty_2 text,
  product_3 text,
  category_3 text,
  price_3 text,
  qty_3 text,
  CONSTRAINT flat_sales_pkey PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, customer_name, customer_email, customer_city,
  product_1, category_1, price_1, qty_1,
  product_2, category_2, price_2, qty_2,
  product_3, category_3, price_3, qty_3
) VALUES
  ('org-demo', '1001', '2025-01-12', 'Ava Patel', 'ava@northwind.example', 'Lahore', 'Laptop', 'Electronics', '999.00', '1', 'Mouse', 'Accessories', '25.00', '2', NULL, NULL, NULL, NULL),
  ('org-demo', '1002', '2025-02-03', 'Ben Carter', 'ben@bright.example', 'Karachi', 'Monitor', 'Electronics', '189.00', '1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1003', '2025-02-18', 'Ava Patel', 'ava@northwind.example', 'Karachi', 'Laptop', 'Electronics', '949.00', '1', 'Keyboard', 'Accessories', '45.00', '1', NULL, NULL, NULL, NULL),
  ('org-demo', '1004', '2025-03-07', 'Cara Singh', 'cara@retail.example', 'Islamabad', 'Desk', 'Furniture', '220.00', '2', 'Chair', 'Furniture', '130.00', '2', NULL, NULL, NULL, NULL),
  ('org-demo', '1005', '2025-03-21', 'Dev Khan', 'dev@shop.example', 'Lahore', 'Laptop|Mouse', 'Electronics|Accessories', '999.00|25.00', '1|2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1006', '2025-04-09', 'Eli Ahmed', 'eli@market.example', 'Multan', 'Notebook', 'Stationery', '12.50', '10', 'Pen', 'Stationery', '2.00', '20', NULL, NULL, NULL, NULL),
  ('org-demo', '1007', '2025-05-14', 'Ava Patel', 'ava@northwind.example', 'Lahore', 'Monitor', 'Electronics', '189.00', '1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1008', '2025-06-02', 'Fiza Noor', 'fiza@style.example', 'Karachi', 'Desk', 'Furniture', '230.00', '1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1009', '2025-07-19', 'Ben Carter', 'ben@bright.example', 'Karachi', 'Chair', 'Furniture', '120.00', '3', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1010', '2025-08-11', 'Gina Roy', 'gina@corner.example', 'Peshawar', 'Notebook', 'Stationery', '12.50', '5', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1011', '2025-09-25', 'Hina Iqbal', 'hina@zone.example', 'Lahore', 'Laptop', 'Electronics', '999.00', '1', 'Mouse', 'Accessories', '25.00', '1', 'Keyboard', 'Accessories', '45.00', '1'),
  ('org-demo', '1012', '2025-10-06', 'Cara Singh', 'cara@retail.example', 'Islamabad', 'Monitor', 'Electronics', '189.00', '2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1013', '2025-11-17', 'Omar Farooq', 'omar@store.example', 'Quetta', 'Pen', 'Stationery', '2.00', '50', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('org-demo', '1014', '2025-12-28', 'Ava Patel', 'ava@northwind.example', 'Lahore', 'Notebook', 'Stationery', '12.50', '8', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
ON CONFLICT (org_id, order_id) DO NOTHING;
