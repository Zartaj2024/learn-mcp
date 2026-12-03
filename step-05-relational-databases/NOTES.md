# Step 05 notes — Stockroom sales database

## What changed from Step 4

Step 5 keeps Better Auth in D1 and drops the Workers KV notes store. The signed-in company (`orgId`) still comes from the verified OAuth access token, but the MCP server now exposes three read-only tools over a Neon Postgres sales database:

- `describe_schema` — tables, columns and keys from `information_schema`.
- `answer_business_question` — one of ten named, fixed, parameterized SQL queries.
- `compare_designs` — the same question against `staging.flat_sales` and the 3NF tables, plus the anomalies the flat sheet causes.

No tool accepts SQL from the model. Every business query binds the company ID from the token as `$1`. No tool accepts a company ID or user ID from the model either.

The Worker is named `learn-mcp-step-05`. Auth data remains in D1 (`learn-mcp-step-05-auth`); business data lives in Neon on a branch named `step-05`. A separate `step-05-dev` branch is used for experiments so this branch stays intact for grading.

## Database setup

The connection string is a Wrangler secret named `DATABASE_URL`:

```bash
npx wrangler secret put DATABASE_URL
cp .dev.vars.example .dev.vars   # then replace the placeholders locally only
npm run db:migrate
npm run db:seed                  # set SEED_ORG_ID to your company ID from the token
npm run deploy
```

`.dev.vars` is never committed. Only `.dev.vars.example` is in git.

Numbered migrations in `db/migrations/` run once and in order; `public.step05_migrations` records what has been applied:

1. `0002_staging_flat_sales.sql` — the messy spreadsheet in `staging.flat_sales`, owned by `org_id`.
2. `0003_first_normal_form.sql` — `staging.flat_sales_1nf` and a view over the raw sheet for comparisons.
3. `0004_second_normal_form.sql` — the teaching snapshot `sales.order_lines_2nf`.
4. `0005_third_normal_form.sql` — the final `sales.customers`, `categories`, `products`, `orders` and `order_items` tables.

The sample company is `org-demo`. `npm run db:seed` copies its rows into your own `SEED_ORG_ID` so the signed-in account sees the data.

## The flat spreadsheet and its anomalies

`staging.flat_sales` has one row per order, but customer and product facts repeat on every row, and order 1005 puts `Laptop|Mouse` in one product cell. These are the three anomalies the raw design causes. The queries below are read-only; the insert and delete statements described after them were not run.

### Update anomaly

```sql
SELECT customer_email,
       string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
FROM staging.flat_sales
WHERE org_id = 'org-demo'
GROUP BY customer_email
HAVING count(DISTINCT customer_city) > 1
ORDER BY customer_email;
```

Result: `ava@northwind.example | Karachi, Lahore`.

Ava's city is stored in several rows. Updating the city on order 1003 leaves orders 1001, 1007 and 1014 saying Lahore, so the same customer has two homes.

### Insert anomaly

A new customer who has not ordered cannot be stored: `order_id` and `order_date` are `NOT NULL` and part of the primary key. An `INSERT` with only customer details fails. The company would have to invent a fake order before it can record a real customer.

### Delete anomaly

```sql
SELECT order_id, customer_email, customer_city
FROM staging.flat_sales
WHERE org_id = 'org-demo' AND order_id = '1014';
```

That one row is the only record of Ava's eight notebooks. Deleting the order deletes the only evidence of that purchase and leaves no separate customer row behind.

## First normal form (1NF)

**Rule:** each cell holds one value; there are no repeating groups such as `product_1`, `product_2` and `product_3`.

**What breaks it:** order 1005 has `Laptop|Mouse`, `Electronics|Accessories`, `999.00|25.00` and `1|2` in a single slot. The slot columns are repeating groups.

**Migration:** `0003_first_normal_form.sql` creates `staging.flat_sales_1nf`. A view, `staging.flat_sales_exploded`, splits each pipe-delimited cell into one row per product. The table primary key is `(org_id, order_id, product_name)`, so one order can have several product lines without multi-valued cells.

**What is still wrong:** customer name, email and city still depend only on `order_id`; product name, category and catalog price repeat on every line.

## Second normal form (2NF)

**Rule:** the table must already be in 1NF, and every non-key column must depend on the whole key, not just part of it.

**What breaks it:** in `flat_sales_1nf` the key is `(org_id, order_id, product_name)`, but `customer_email` and `order_date` depend only on `(org_id, order_id)`, while `category_name` depends only on `product_name`. Those are partial dependencies.

**Migration:** `0004_second_normal_form.sql` creates the teaching snapshot `sales.order_lines_2nf` with an explicit `product_id` and a composite key `(org_id, order_id, product_id)`. It shows the partial dependencies clearly so the next step can remove them.

**What is still wrong:** `customer_city` depends on `customer_email`, not on the key, and `category_name` and `catalog_price` depend on `product_id`. Those are transitive dependencies.

## Third normal form (3NF)

**Rule:** the table must be in 2NF, and no non-key column depends on another non-key column.

**What breaks it:** in `order_lines_2nf`, `customer_city` is a fact about the customer (`customer_email`), while `category_name` and `catalog_price` are facts about the product (`product_id`). Changing a customer's city would require updating every order line.

**Migration:** `0005_third_normal_form.sql` moves each fact to the table that describes it:

- `sales.customers(org_id, customer_id, name, email, city)` with `UNIQUE (org_id, email)`.
- `sales.categories(org_id, category_id, name)` with `UNIQUE (org_id, name)`.
- `sales.products(org_id, product_id, name, category_id, catalog_price)` with a foreign key that includes `org_id`.
- `sales.orders(org_id, order_id, customer_id, order_date)` with `PRIMARY KEY (org_id, order_id)`.
- `sales.order_items(org_id, order_id, line_no, product_id, quantity, unit_price)` with foreign keys that include `org_id`.

Constraints include `NOT NULL` on business columns, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`, `CHECK (catalog_price >= 0)`, a basic email check, and unique constraints on natural keys. Every key and foreign key starts with `org_id`, so a row cannot point to another company's parent row.

### The copy we keep on purpose

`order_items.unit_price` deliberately breaks 3NF. It is the price actually paid on that order. `products.catalog_price` is the current catalog price. If the catalog price changes, old orders must keep their original sale price, otherwise historical revenue changes silently. `unit_price_drift` and `catalog_vs_sale_price` show this on purpose.

## Entity relationship diagram

```mermaid
erDiagram
  CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
  CATEGORIES ||--o{ PRODUCTS : "groups (org_id, category_id)"
  PRODUCTS ||--o{ ORDER_ITEMS : "appears in (org_id, product_id)"
  ORDERS ||--o{ ORDER_ITEMS : "contains (org_id, order_id)"

  CUSTOMERS {
    text org_id PK
    text customer_id PK
    text name
    text email UK
    text city
  }
  CATEGORIES {
    text org_id PK
    text category_id PK
    text name UK
  }
  PRODUCTS {
    text org_id PK
    text product_id PK
    text name UK
    text category_id FK
    numeric catalog_price
  }
  ORDERS {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
  }
  ORDER_ITEMS {
    text org_id PK
    text order_id PK
    integer line_no PK
    text product_id FK
    integer quantity
    numeric unit_price
  }
```

## The ten named questions

`answer_business_question` accepts only these enum values:

- `monthly_revenue`
- `top_products`
- `best_customers`
- `orders_by_month`
- `average_order_value`
- `products_by_category`
- `customer_cities`
- `recent_orders`
- `catalog_vs_sale_price`
- `unit_price_drift`

`compare_designs` accepts `monthly_revenue`, `top_products`, `best_customers` or `customer_cities`.

## Verification

`npm run typecheck` and `npm test` pass locally (8 tests). The test suite uses a fake database client to prove the tools bind the company from the token, never accept SQL, and report the flat-sheet anomalies. Local tests do not contact Neon.

### Deployed server

- Worker: `learn-mcp-step-05`
- MCP endpoint: `https://learn-mcp-step-05.zartajalichanna25.workers.dev/mcp`
- Deployment version ID: `45403ca1-6c61-43ca-bf28-9473841b7480`
- Auth D1 database: `learn-mcp-step-05-auth` (`a22aa788-ea7e-4f59-adcf-1c2df962e398`)
- Neon project: `learn-mcp-step-05` (`proud-firefly-45174528`)
- Neon grading branch: `step-05` (`br-misty-poetry-bixobkf9`)
- Neon experiment branch: `step-05-dev` (`br-royal-king-bi73znj4`)
- CIMD: `https://cdn.jsdelivr.net/gh/Zartaj2024/learn-mcp@main/step-05-relational-databases/inspector-client.json`

Public checks after deployment:

- `GET /health` returned `200`.
- Unauthenticated `POST /mcp` returned `401` with an OAuth protected-resource challenge.
- `/.well-known/oauth-protected-resource/mcp` returned `200`.
- `/api/auth/.well-known/oauth-authorization-server` returned `200`.
- The CIMD URL returned `200`.

To avoid creating new accounts, the Step 4 `user`, `account`, `organization` and `member` rows were copied into the Step 5 D1 database. Neon was seeded for every company in that auth database. The sample data uses 14 orders per company, including `org-demo`.

### Cross-client checks

- **claude.ai — passed.** A custom connector named `Learn MCP Step 05` was added with the deployed `/mcp` URL. OAuth sign-in and consent completed. Claude called `describe_schema`, `answer_business_question` for `monthly_revenue` and `top_products`, and `compare_designs` for `monthly_revenue`. The business tools returned the seeded rows; the comparison returned 12 rows from both the flat sheet and the 3NF tables and reported no differences, while explaining the flat-sheet update, insert and delete anomalies. Screenshot: `screenshots/claude-step05.jpg`.
- **Claude Desktop — passed.** The `Learn MCP Step 05` custom connector from the claude.ai account appeared under **Settings → Plugins → Connectors** in Claude Desktop. After enabling it, Claude called `describe_schema`, `answer_business_question` for `monthly_revenue` and `top_products`, and `compare_designs` for `monthly_revenue`. The results matched claude.ai: the product query totalled 6,634.50 across 8 products, and the comparison returned 12 rows from both designs with no differences plus the flat-sheet update, insert and delete anomalies. Note that on this machine the `mcp-remote` entry in `%LOCALAPPDATA%\Claude-3p\claude_desktop_config.json` was not read by Claude Desktop 1.8555.2; the account connector did the work. Screenshot: `screenshots/claude-desktop-step05.jpg`.
- **ChatGPT developer mode — passed.** The Step 4 custom app was removed and `Learn MCP Step 05` was added with the deployed `/mcp` URL. OAuth sign-in and consent completed. ChatGPT called `describe_schema`, `answer_business_question` for `monthly_revenue` and `top_products`, and read back the seeded rows. Screenshot: `screenshots/chatgpt-step05.jpg`.

MCP Inspector can be used if a client does not show a primitive; the Step 5 server intentionally exposes tools only. Step 5 is complete and verified in claude.ai, Claude Desktop and ChatGPT developer mode.
