# Step 10 notes — Skills over MCP

Live server: https://learn-mcp-step-10.zartajalichanna25.workers.dev/mcp

## What changed from Step 9

Step 10 keeps Step 9's generative UI (MCP Apps widgets: orders table, sales chart, order form) and adds **Skills over MCP** — reusable procedures that the model can discover and invoke through `list_skills` and `call_skill`.

- The Worker is renamed `learn-mcp-step-10` and gets its own D1 database, KV namespace, Neon branches and Hyperdrive configs, so earlier steps stay live.
- Two skills are registered:
  - **`calculate_discount`** (shared): calculates a discount amount for an order based on its total and customer tier. Available to every company.
  - **`get_company_settings`** (per-company): returns the calling company's tier, currency and discount limit. Only available to the caller's own company.
- `list_skills` lists the skills available to the signed-in company.
- `call_skill` invokes a skill by name, with the same tenant isolation as every other tool.
- Every skill result includes both text content and structured content, so hosts without MCP Apps support still get the data.

## How skills work

1. The MCP client calls `list_skills` to discover available skills.
2. The server returns shared skills (available to all companies) and per-company skills (available only to the caller's company).
3. The model calls `call_skill` with a skill name and arguments.
4. The skill handler runs inside the caller's tenant transaction, so it only sees that company's data.
5. Results include both text and structured content.

Skill availability:
- Shared skills: available to every company regardless of tier
- Per-company skills: only available to the caller's own company, resolved from the verified OAuth token

## Tenant isolation

Skills show only the signed-in company's data, and every skill re-checks the caller's company:

- `org_id` is resolved once per request from the verified token (step 7 tenant module); it is never a tool input.
- `forTenant` opens one transaction, sets `app.tenant_id` from the verified token, and runs all SQL inside it.
- RLS is enforced on all business tables; the connector role has no `BYPASSRLS`; Hyperdrive query caching is off.
- Skill handlers run inside the tenant transaction and can only access the caller's company data.
- Cross-tenant tests in `tests/tenancy/tools.test.ts` and `npm run test:tenancy:live` prove the boundary directly against shared and enterprise Neon databases.

## Tests and checks

- `npm run typecheck`: passed.
- `npm test`: **52 tests passed** across 6 files.
- `npm run test:tenancy:live`: passed against the shared and enterprise Neon databases.

## Deployment

- Worker: `learn-mcp-step-10`
- URL: https://learn-mcp-step-10.zartajalichanna25.workers.dev/mcp
- `GET /health` returns 200; `POST /mcp` without a token returns 401 with `WWW-Authenticate`; both OAuth metadata endpoints return 200.
- Secrets uploaded: `BETTER_AUTH_SECRET` (DATABASE_URL and ENTERPRISE_DATABASE_URL are provided by Hyperdrive bindings).
- Only `.dev.vars.example` is committed; `.dev.vars` holds real secrets and is git-ignored.

## Clients

**claude.ai:** Verified working. Connected **Learn MCP Step 10** as a custom connector at `https://learn-mcp-step-10.zartajalichanna25.workers.dev/mcp` with OAuth authentication.

Tested prompts:
- "Show my 5 most recent orders in a table." → **OrdersTable widget rendered** with 5 orders (#1014 through #1010), shared-company data.
- "Show total sales by month for 2025 as a chart." → **SalesChart widget rendered** with 12 monthly bars, total 6,634.50 across 12 orders; March strongest at 1,749.00.
- "Open the order form so I can create a new order." → **OrderForm widget rendered** with 9 customers and 8 products.
- "Calculate a 15% discount on a $500 order for a premium customer." → **calculate_discount skill** returned correct result ($75.00 discount, $425.00 final).

**ChatGPT (custom MCP server):** Verified working. Connected **Learn MCP Step 10** as a custom MCP server at `https://learn-mcp-step-10.zartajalichanna25.workers.dev/mcp` with OAuth authentication.

Tested prompts:
- "Show my 5 most recent orders in a table." → **OrdersTable widget rendered** (order ID, date, customer, items/lines, total; shared-company data; 5 orders #1014–#1010; loading more orders supported).
- "What skills are available to me?" → **list_skills** returned `calculate_discount` (Shared) and `get_company_settings` (Company-specific); **call_skill** invocation confirmed.
- "Calculate a 15% discount on a $500 order for a premium customer." → **calculate_discount** skill returned $75.00 discount, $425.00 final ($500 − $75).

Removed Learn MCP Steps 07–10 placeholder connectors to clean up ChatGPT Plugins; re-added Step 10.

## Screenshots

- `claude.png`: the claude.ai conversation with OrdersTable widget rendering 5 orders.
- `claude-chart.png`: the claude.ai conversation with SalesChart widget rendering monthly revenue chart.
- `chatgpt.png`: the ChatGPT conversation with OrdersTable widget rendering 5 orders (existing capture) or verified widget + skill results; `chatgpt-skills.png`/`chatgpt-chart.png` may be added.

## Project defence

<!-- Add the link to the recording here. The defence must cover: it works, one
tool end to end, one tenant-isolation decision, and one change made. -->

## Reflection

- **What I learned:** how Skills over MCP works — skills are reusable procedures discovered through `list_skills` and invoked through `call_skill`, with tenant isolation enforced per skill call just like every other tool. Also learned how MCP Apps widgets (OrdersTable, SalesChart, OrderForm) render inside Claude and ChatGPT chat.
- **What was hard:** setting up new infrastructure (D1, KV, Neon branches, Hyperdrive configs) for step 10 while keeping step 9 live; connecting Step 10 to ChatGPT's custom MCP server — the "Add custom MCP server" option wasn't accessible in ChatGPT's plugins UI.
- **What I will learn next:** how step 11 (Durable Objects) adds per-user state on top of the skills and generative UI foundation.
