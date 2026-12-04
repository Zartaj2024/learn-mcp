# Step 06 notes — production data tools on Neon

## What changed from Step 5

Step 6 keeps Step 5's Better Auth (D1) and Neon schema, and makes the data access production-ready:

- The Worker is renamed `learn-mcp-step-06` and deploys beside the earlier steps.
- Postgres connections go through Cloudflare Hyperdrive in front of the production Neon branch.
- Each environment has its own Neon branch (`step-06` for production, `step-06-dev` for local work).
- Two roles: the owner role runs migrations and seeds; `app_connector` is the only role the Worker uses. It can read and write business rows but cannot change the schema and has no `BYPASSRLS`.
- Row-level security is enabled and **forced** on all eight business tables, with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`.
- Every business query, including `describe_schema`, runs through one `forTenant(ctx, fn)` helper that opens a transaction and calls `set_config('app.tenant_id', $1, true)` with the company from the verified token.
- Three tools are added: `list_orders` (filters and cursor pagination), `get_sales_summary` (by month, product or customer) and `create_order` (validated, transactional).
- A data matrix proves tenant isolation, and three planted bugs were used to prove the matrix catches them.

The server still exposes tools only. No tool accepts SQL, a company ID or a user ID from the model.

## Hyperdrive and pooled connections

Hyperdrive config `d5a8de07a647483b8e7e377ff906fb41` sits in front of the production branch and is bound in `wrangler.jsonc` as `HYPERDRIVE`:

- Origin connection limit: 20; Hyperdrive pool max size: 4.
- Query caching is **off** (`caching: "disabled"` on the Hyperdrive resource). A cache keyed only by SQL text does not know which company the transaction is acting for, so a cached result could hand one company another company's rows. Caching stays off for this database.
- The binding config deliberately does not set `caching`; that setting lives on the Hyperdrive resource.

`src/db.ts` prefers `HYPERDRIVE.connectionString` when the binding exists, so deployed requests are pooled. `DATABASE_URL` remains the fallback for local `wrangler dev`, which connects directly to the `step-06-dev` branch.

What pooling changes: a Worker request is short-lived, but Postgres connections are not free. Hyperdrive keeps a small warm pool near the database, so many concurrent tool calls reuse a few connections instead of opening one each.

## Branches, roles and grants

The Step 6 branches live in the Step 5 Neon project so earlier steps keep their own data:

- Neon project: `learn-mcp-step-05` (`proud-firefly-45174528`, `aws-ap-southeast-1`)
- Production branch: `step-06` (`br-mute-violet-bi3psy1i`), created from `step-05`
- Development branch: `step-06-dev` (`br-ancient-math-big8lcsl`), created from `step-06`
- Owner role: `neondb_owner`, used only by `db:migrate`, `db:seed` and the data matrix's setup
- Connector role: `app_connector` — `LOGIN`, `NOBYPASSRLS`, no `SUPERUSER`, no `CREATE` on `sales` or `staging`

`db/migrations/0006_row_level_security.sql` sets the grants the connector needs:

- `SELECT` on `staging.flat_sales`, `staging.flat_sales_1nf` and `sales.order_lines_2nf`
- `SELECT, INSERT, UPDATE, DELETE` on `sales.customers`, `categories`, `products`, `orders` and `order_items`
- `REVOKE CREATE` on `sales`, `staging` and `public`, and no access to `public.step05_migrations`

`npm run db:role` creates or updates the connector role (run it once per branch). The role's password is only in `.dev.vars` and the Worker secret, never in git.

## Row-level security

`0006_row_level_security.sql` applies the same policy to all business tables:

```sql
ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

The eight protected tables are `sales.customers`, `sales.categories`, `sales.products`, `sales.orders`, `sales.order_items`, `sales.order_lines_2nf`, `staging.flat_sales` and `staging.flat_sales_1nf`. The comparison view `staging.flat_sales_exploded` is set to `security_invoker = true` so it respects the caller's policies instead of the view owner's.

`FORCE` matters because the policies then apply even to `neondb_owner`; the connector cannot skip them either. `current_setting('app.tenant_id', true)` returns null when nothing is set, and `org_id = null` matches nothing, so an unscoped query fails closed.

The tenant is set only inside `forTenant`:

```ts
await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
```

The `true` makes it transaction-local, so a pooled connection cannot carry one company's setting into the next request. `orgId` comes from the verified access token, never from tool input.

Gaps closed outside RLS (book lesson 19.10):

- Every "not found" is the same error, whether the row is missing or belongs to another company.
- No `SECURITY DEFINER` functions are reachable by `app_connector`.
- Hyperdrive query caching is off.
- Tool errors and logs carry no rows.
- Every key and foreign key starts with `org_id`.

## The three new tools

### `list_orders` (read-only)

- Filters: `from`, `to` (ISO dates), `customerId`, `productId`.
- `limit`: 1–50, default 20. `cursor`: the previous page's `nextCursor`.
- Returns a page of orders (`orderId`, `orderDate`, `customer`, `lines`, `total`), `nextCursor` and `hasMore`.
- The cursor is base64url of `order_date|order_id`, so pages stay stable when new orders arrive. An invalid cursor returns a clear, recoverable message.

### `get_sales_summary` (read-only)

- `by`: `month`, `product` or `customer`; optional `from`/`to`; `limit` 1–25, default 10.
- Returns ranked rows plus totals (`revenue`, `orders`) and a row count, so the answer fits the model's context.

### `create_order` (write)

- Input: `customerId`, `orderDate`, 1–50 items of `{ productId, quantity }`.
- Validates the customer and every product first, then inserts the order and its items in one transaction.
- Copies `products.catalog_price` into `order_items.unit_price`, so historical prices do not drift.
- Any failing line rolls the whole order back; validation and not-found errors are recoverable.
- Annotations mark it as a write tool; clients that ask for approval will prompt before it runs.

Both `list_orders` and `create_order` repeat the rows or priced lines in the text content as well as `structuredContent`, because Claude shows text content even when it does not pass structured fields to the model.

## Data matrix and planted bugs

`npm run test:matrix` (`scripts/data-matrix.ts`) runs as `org-matrix-a` against data from `org-matrix-b`:

- Every protected table and the comparison view is read and written with a foreign `org_id`; each attempt must return zero rows or be refused.
- Every tool is called with the other company's customer and product IDs; each must return the same not-found error as a missing row.
- A static pass reads the tool SQL and the policy file, because RLS fixes a missing `WHERE` at runtime but the source should still be correct.

Three bugs were planted one at a time and the matrix caught each:

1. A tool query with no `org_id` filter → RLS returned no rows, and the static check flagged the missing `WHERE`.
2. A policy with `USING` but no `WITH CHECK` → a cross-company insert succeeded, and the matrix failed.
3. A query run outside `forTenant` → the matrix refused to run it and failed.

All three were then removed. The matrix passes against the production branch: 8 tables and 1 view checked for `org-matrix-a` against `org-matrix-b`, plus every tool.

## Verification

### Local checks

- `npm run typecheck` passes.
- `npm test` passes 12 tests. The tests use a fake database client; they prove tools take the company from the token, never accept SQL or a company ID, validate writes, and report errors safely.

### Deployed server

- Worker: `learn-mcp-step-06`
- MCP endpoint: `https://learn-mcp-step-06.zartajalichanna25.workers.dev/mcp`
- Deployment version: `c1b2056a-a4fe-4e07-960a-85695de5f5cd`
- Auth D1 database: `learn-mcp-step-06-auth` (`a25c9493-2315-4179-bbbc-6918252403d5`)
- Hyperdrive config: `d5a8de07a647483b8e7e377ff906fb41`
- CIMD: `https://cdn.jsdelivr.net/gh/Zartaj2024/learn-mcp@main/step-06-neon-production/inspector-client.json`
- `DATABASE_URL` and `BETTER_AUTH_SECRET` are the only Worker secrets.

Public checks after deployment:

- `GET /health` returned `200`.
- `/.well-known/oauth-protected-resource/mcp` returned `200`.
- `/api/auth/.well-known/oauth-authorization-server` returned `200`.
- Unauthenticated `POST /mcp` returned `401` with a `resource_metadata` challenge.

Step 5's auth rows were copied into the Step 6 D1 database so existing accounts keep working. One gotcha: the copied `jwks` row was encrypted with Step 5's `BETTER_AUTH_SECRET`, so it was deleted and Better Auth regenerated a Step 6 key with the new secret before ChatGPT's OAuth succeeded.

### Hyperdrive traffic

Cloudflare's Hyperdrive metrics for 2026-12-02 to 2026-12-04 showed 53 completed queries, all with status `complete`:

- 31 `transaction` queries
- 14 `uncacheable`
- 8 `disabled` (query caching is off)

Pool sizes stayed at the configured max of 4, with **0** waiting clients across shards.

### Cross-client checks

- **ChatGPT developer mode — passed.** “Learn MCP Step 06” was added as a developer-mode plugin with the deployed `/mcp` URL and OAuth completed. ChatGPT called `list_orders` page 1 (`1014`, `1013`, `nextCursor` `MjAyNS0xMS0xN3wxMDEz`) and page 2 (`1012`, `1011`, `nextCursor` `MjAyNS0wOS0yNXwxMDEx`), `get_sales_summary` by product, and `create_order`. The test orders were deleted afterwards. Screenshots: `chatgpt-step06-pagination.jpg`, `chatgpt-step06-summary.jpg`, `chatgpt-step06-create-order.jpg`.
- **claude.ai — passed.** The Step 5 connector was replaced with “Learn MCP Step 06”, added through CIMD, and consent was completed. Claude read page 1 (`1014` Ava Patel, `1013` Omar Farooq, cursor `MjAyNS0xMS0xN3wxMDEz`), page 2 (`1012` Cara Singh, `1011` Hina Iqbal, cursor `MjAyNS0wOS0yNXwxMDEx`), summarized sales by product (`Laptop` 3946.00, `Monitor` 756.00, `Desk` 670.00, total 5372.00) and created an order (`P-DESK` × 2 @ 230.00 = 460.00). The test orders were deleted. Screenshots: `claude-step06-pagination.jpg`, `claude-step06-summary.jpg`, `claude-step06-create-order.jpg`.
- **Claude Desktop — passed.** The account-synced connector appears under **Plugins → Connectors** as “Learn MCP step 06” with the `learn-mcp-step-06…workers.dev/mcp` URL and shows the six tools. One quirk: a new chat first said it could not reach the connector. Opening the composer's **+ → Plugins → Connectors** picker and selecting the connector attached it to the chat; after that, `list_orders` with limit 2 returned `1014` (Ava Patel) and `1013`, plus `nextCursor` `MjAyNS0xMS0xN3wxMDEz`, and `wrangler tail` showed two `POST /mcp` responses with status `Ok`. Screenshots: `claude-desktop-step06-connector.png`, `claude-desktop-step06-pagination.png`.

## Screenshots

- `chatgpt-step06.jpg`, `chatgpt-step06-pagination.jpg`, `chatgpt-step06-summary.jpg`, `chatgpt-step06-create-order.jpg`
- `claude-step06-pagination.jpg`, `claude-step06-summary.jpg`, `claude-step06-create-order.jpg`
- `claude-desktop-step06-connector.png`, `claude-desktop-step06-pagination.png`

## Known limitations and notes

- Claude Desktop needs the connector attached in a chat through the composer's Plugins picker; until it is attached, Claude reports that no tools are available even though the connector is connected at the account level.
- On this machine, Claude Desktop 1.8555.2 reads account-synced plugins, not the `mcpServers` block in `claude_desktop_config.json`. Adding the account connector was the working path.
- The CIMD URL points at this fork's `main` branch. It resolves once the Step 6 folder is pushed; after this step's push it returned `200` with the expected JSON, like the earlier steps' CIMD files.
- `compatibility_date` is `2026-11-30` because the local workerd binary rejects `2026-12-03`.
- The Step 6 `README.md` is the bootcamp's file and was not edited; these notes are the learner write-up.
