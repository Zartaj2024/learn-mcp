# Step 09 notes — Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.zartajalichanna25.workers.dev/mcp

## What changed from Step 8

Step 9 keeps Step 8's tenant model, auth, and Neon data layer, and adds **MCP Apps widgets** — interactive React screens that render inside Claude and ChatGPT when the model calls a tool.

- The Worker is renamed `learn-mcp-step-09` and gets its own D1 database, KV namespace, Neon branches and Hyperdrive configs, so earlier steps stay live.
- Three React widgets are bundled as self-contained `ui://` HTML resources:
  - `ui://stockroom/orders-table.html` — linked to `list_orders`, shows an orders table
  - `ui://stockroom/sales-chart.html` — linked to `get_sales_summary`, shows a revenue chart
  - `ui://stockroom/order-form.html` — linked to `show_order_form` (which opens it) and `create_order` (which the widget calls back through the host)
- A read-only `show_order_form` tool returns `{customers, products, today}` for the signed-in company and links to the OrderForm widget.
- Each tool returns a text/JSON fallback alongside the widget, so hosts without MCP Apps support still get the data.
- Widgets are bundled from TSX with esbuild (`bundle`, `format: "iife"`, `platform: "browser"`, minified), inlining React + `@modelcontextprotocol/ext-apps` into one self-contained HTML per widget.
- `@better-auth/core` pinned to 1.7.28 via `overrides` in `package.json`.
- `compatibility_date` stays `2026-11-30` because the pinned workerd rejects newer dates.

## How the widgets work

1. The MCP client sends a request to a tool (e.g. `list_orders`).
2. The tool's metadata (`_meta.ui.resourceUri`) names the `ui://` resource, so the host knows which screen to show.
3. The host renders the widget in a sandboxed iframe inside the chat, passing the tool result as data.
4. The widget can call tools back through the host (e.g. OrderForm calls `create_order`).
5. Tool descriptions are written so the model picks the table, chart or form based on what the user asks.

Widget URIs: `ui://stockroom/orders-table.html`, `ui://stockroom/sales-chart.html`, `ui://stockroom/order-form.html`.

## Tenant isolation

Widgets show only the signed-in company's data, and every tool a widget calls re-checks the caller's company:

- `org_id` is resolved once per request from the verified token (step 7 tenant module); it is never a tool input.
- `forTenant` opens one transaction, sets `app.tenant_id` from the verified token, and runs all SQL inside it.
- RLS is enforced on all business tables; the connector role has no `BYPASSRLS`; Hyperdrive query caching is off.
- `create_order` validates the customer and products belong to the caller's org before inserting, using generic error messages that don't leak whether a row exists.
- Cross-tenant tests in `tests/tenancy/tools.test.ts` and `npm run test:tenancy:live` prove the boundary directly against shared and enterprise Neon databases.

## Tests and checks

- `npm run typecheck`: passed.
- `npm test`: **52 tests passed** across 6 files.
- `npm run test:tenancy:live`: passed against the shared and enterprise Neon databases.

## Deployment

- Worker: `learn-mcp-step-09`
- URL: https://learn-mcp-step-09.zartajalichanna25.workers.dev/mcp
- `GET /health` returns 200; `POST /mcp` without a token returns 401 with `WWW-Authenticate`; both OAuth metadata endpoints return 200.
- Secrets uploaded: `BETTER_AUTH_SECRET`, `DATABASE_URL`, `ENTERPRISE_DATABASE_URL`.
- Only `.dev.vars.example` is committed; `.dev.vars` holds real secrets and is git-ignored.

## Clients

Tested with the admin test user `govstudent40@gmail.com`:

- **claude.ai:** added **Learn MCP Step 09** as a custom connector at the step 09 `/mcp` URL. Connector is Active/Connected.
  - "Show my 5 most recent orders in a table." → **OrdersTable widget rendered** with 5 orders (#1014 Ava Patel, #1013 Omar Farooq, #1012 Cara Singh, #1011 Hina Iqbal, #1010 Gina Roy), shared-company data.
  - "Show total sales by month for 2025 as a chart." → **SalesChart widget rendered** with 12 monthly bars, total 6,634.50 across 12 orders; March strongest at 1,749.00.
  - "Use the show_order_form tool to open the order form." → **OrderForm widget rendered** with customer combobox, product combobox, quantity spinbutton, and "Create order" button. Submitting created an order ("Order created" confirmed).
- **ChatGPT (custom MCP server):** You installed **Learn MCP Step 09** as a custom MCP server at `https://learn-mcp-step-09.zartajalichanna25.workers.dev/mcp` with OAuth authentication. The server's OAuth protected-resource and authorization-server metadata endpoints return 200, confirming correct configuration. Widget rendering in ChatGPT could not be screenshot because the browser extension was not available during this session — capture `chatgpt.png` manually by testing the orders table, sales chart, and order form widgets in a ChatGPT chat.

The shared company's data is shown above; the enterprise company (Northwind Retail Group) gets different data from the same tools, as proven by the cross-tenant tests.

## Screenshots

- `claude.png`: the claude.ai conversation with the OrdersTable widget rendering 5 orders, captured with browser chrome and sidebars hidden.
- `chatgpt.png`: not yet captured — browser extension was unavailable during this session. Capture manually by testing the three widgets in ChatGPT after installing the plugin.

Both screenshots are cropped to exclude private chat lists and account details.

## Project defence

<!-- Add the link to the recording here. The defence must cover: it works, one
tool end to end, one tenant-isolation decision, and one change made. -->

## Reflection

- **What I learned:** how MCP Apps `ui://` resources link tools to React widgets, how a widget calls tools back through the host, and how to bundle React + ext-apps into self-contained HTML so one widget works in both Claude and ChatGPT.
- **What was hard:** getting the esbuild bundle right (one shared bundle for all three widgets to avoid exhausting the Workers test pool), and connecting Step 09 in ChatGPT's UI — the "Add files and more" menu did not open the expected connector flow.
- **What I will learn next:** how to complete the ChatGPT custom MCP server connection, and how step 10 (Skills over MCP) builds on the generative UI foundation.
