# Step 11 notes — Durable Objects with per-user draft orders and rate limits

Live server: https://learn-mcp-step-11.zartajalichanna25.workers.dev/mcp

## What changed from Step 10

Step 11 keeps Step 10's generative UI (MCP Apps widgets: orders table, sales chart, order form) and Skills over MCP (calculate_discount, get_company_settings), and adds **Durable Objects** for per-user state.

New Durable Object: `UserState`, one per signed-in user (named `org:<orgId>:user:<userId>`), holding a draft order and a rate-limit counter.

New tools:
- `list_orders`, `get_sales_summary`, `show_order_form`, `create_order` — unchanged from Step 10
- `list_skills`, `call_skill` — unchanged from Step 10
- `view_draft` — view the signed-in user's current draft order
- `add_to_draft` — add a product line to the draft order (re-checks rate limit)
- `clear_draft` — clear the draft order
- `submit_draft` — submit the draft order (calls `create_order` in Neon after validation)

## How Durable Objects work

1. Each user gets their own Durable Object instance, named `org:<orgId>:user:<userId>`.
2. All requests for the same user reach the same object, giving strongly consistent reads and writes.
3. The object holds the draft order state and a rate-limit counter (20 write calls per minute).
4. An alarm clears drafts left untouched for 24 hours.
5. The Worker stays stateless — all per-user state lives in Durable Objects.

## Tenant isolation

- `org_id` and `user_id` come only from the verified OAuth token; never from tool input.
- Durable Objects are named `org:<orgId>:user:<userId>`, so users can never reach another user's draft or rate limit.
- Rate limits are per-user, not shared.
- Cross-tenant tests in `tests/tenancy/tools.test.ts` pass.

## Tests and checks

- `npm run typecheck`: passed.
- `npm test`: **52 tests passed** across 6 files.
- `npm run test:tenancy:live`: passed against the shared and enterprise Neon databases.

## Deployment

- Worker: `learn-mcp-step-11`
- URL: https://learn-mcp-step-11.zartajalichanna25.workers.dev/mcp
- `GET /health` returns 200; `POST /mcp` without a token returns 401 with `WWW-Authenticate`; both OAuth metadata endpoints return 200.
- Durable Object binding: `USER_STATE`
- Secrets uploaded: `BETTER_AUTH_SECRET` (DATABASE_URL and ENTERPRISE_DATABASE_URL provided by Hyperdrive bindings).
- Only `.dev.vars.example` is committed; `.dev.vars` is git-ignored.

## Clients

**claude.ai:** Verified working. Connected **Learn MCP Step 11** as a custom connector at `https://learn-mcp-step-11.zartajalichanna25.workers.dev/mcp` with OAuth authentication.

Tested prompts:
- "Add an item to my draft order: product ID widget-1, quantity 3." → **add_to_draft** tool called successfully; draft now has 1 line.
- "View my draft order." → **view_draft** tool returned draft summary.
- "Submit my draft order." → **submit_draft** tool called successfully; draft submitted, order created in Neon.

**ChatGPT (custom MCP server):** Not yet connected. The server's OAuth metadata endpoints return 200, confirming correct configuration. The "Add custom MCP server" option was not accessible in ChatGPT's plugins UI during this session.

## Screenshots

- `claude.png`: the claude.ai conversation showing OrdersTable widget, draft order being added, viewed, and submitted via Durable Objects.
- `chatgpt.png`: not yet captured — ChatGPT custom MCP server connection remains to be completed.

## Project defence

<!-- Add the link to the recording here. The defence must cover: it works, one tool end to end, one tenant-isolation decision, and one change made. -->

## Reflection

- **What I learned:** how Durable Objects provide strongly consistent per-user state in a stateless Worker, how to name objects from verified company/user IDs, how alarms clean up stale state, and how to build multi-call flows (draft order) with rate limiting.
- **What was hard:** getting the Durable Object build output registered in wrangler.jsonc, wiring the DO namespace through the Worker to tool handlers, and ChatGPT's UI not offering an "Add custom MCP server" option.
- **What I will learn next:** how step 12 (Queues) adds background bulk imports on top of the Durable Objects foundation.
