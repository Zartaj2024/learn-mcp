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
- `submit_draft` — submit the draft order: takes the customer ID and an optional order date, creates the order in Neon with the existing `create_order` logic, and clears the draft only after the order is saved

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

The live client test found two bugs, now fixed:

- `view_draft` returned `draft: undefined` for an empty draft, which clients reject as invalid structured output. It now always returns `{ lines: [], updatedAt: null }`.
- `submit_draft` cleared the draft and returned "Draft order submitted" without ever creating the order. It now takes `customerId` and an optional `orderDate` (defaults to today), calls `create_order`, and clears the draft only after Neon commits the order. A failed submit leaves the draft intact for a retry.

## Deployment

- Worker: `learn-mcp-step-11`
- URL: https://learn-mcp-step-11.zartajalichanna25.workers.dev/mcp
- `GET /health` returns 200; `POST /mcp` without a token returns 401 with `WWW-Authenticate`; the protected-resource metadata endpoint returns 200.
- Durable Object binding: `USER_STATE`
- Secrets uploaded: `BETTER_AUTH_SECRET` (DATABASE_URL and ENTERPRISE_DATABASE_URL provided by Hyperdrive bindings).
- Only `.dev.vars.example` is committed; `.dev.vars` is git-ignored.

## Clients

**claude.ai:** Connected **Learn MCP Step 11** as a custom connector at `https://learn-mcp-step-11.zartajalichanna25.workers.dev/mcp` with OAuth authentication. The first run called **add_to_draft**, **view_draft** and **submit_draft**, and it exposed the submit bug: the tool reported success but returned no order ID, customer, date or total, and nothing was written to Neon (recorded in `claude.png`). The code was fixed and re-verified end to end in ChatGPT below; a fresh Claude run is pending the free-plan message reset.

**ChatGPT (custom MCP server):** Connected in **Plugins → Add → Add custom MCP server** with OAuth, beside the existing Step 10 and Step 12 connectors. Verified with the real tool output:

- `add_to_draft` with `P-LAPTOP` and quantity 3 → draft has one line.
- `view_draft` → `P-LAPTOP`, quantity 3, with `updatedAt`.
- `submit_draft` with customer `C-dc4444a0606e8e285bca76922f7db7c1` and order date `2026-12-07` → order `ORD-8b9caccc-725a-4e1e-a374-f80a15d86cde`, unit price `999.00`, total `2997.00`.
- `view_draft` after submit → `{ "lines": [], "updatedAt": null }`.
- `list_orders` for `2026-12-07` returned that order plus an earlier retry order, both for Ava Patel, with totals `2997.00` and `1998.00`.
- 21 rapid `add_to_draft` calls hit the per-user rate limit: calls 2–12 returned the recoverable rate-limit error, then calls 13–21 succeeded after the one-minute window reset.

## Screenshots

- `claude.png`: the claude.ai conversation that called the draft tools and surfaced the missing order creation before the fix.
- `chatgpt.png`: the ChatGPT conversation showing the final submitted status and a `list_orders` call returning both real orders from Neon.

## Project defence

<!-- Add the link to the recording here. The defence must cover: it works, one tool end to end, one tenant-isolation decision, and one change made. -->

## Reflection

- **What I learned:** how Durable Objects provide strongly consistent per-user state in a stateless Worker, how to name objects from verified company/user IDs, how alarms clean up stale state, and how to build multi-call flows (draft order) with rate limiting.
- **What was hard:** getting the Durable Object build output registered in wrangler.jsonc, wiring the DO namespace through the Worker to tool handlers, and spotting that `submit_draft` only looked like it worked: it cleared the draft and returned a success message without calling `create_order`. Fixing it meant changing the tool input to take a customer ID, passing the database into the draft tools, and re-checking the client-visible output.
- **What I will learn next:** how step 12 (Queues) adds background bulk imports on top of the Durable Objects foundation.
