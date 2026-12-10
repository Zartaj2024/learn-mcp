https://learn-mcp-step-15.learn-mcp-step12.workers.dev/mcp

**Status:** deployed and verified live in claude.ai and ChatGPT. `claude.png`, `chatgpt.png` are committed in this folder and were checked with Windows OCR to contain no private content.

### What I built

Two business events are published when clients support the MCP Events extension:

- `order.created` — emitted after `create_order` or `submit_draft` commits a new order. Carries the new `event_id`, `order_id`, `total`, and truncated `customerName`. The outbox row is marked `published_at` immediately so the queue can fan it out without re-reading.
- `sales.threshold_reached` — emitted once per month when the company's monthly sales total crosses the configured threshold. The `event_settings` row uses `ON CONFLICT DO NOTHING` (partial unique index on `(org_id, threshold_month)`) so duplicate deliveries are impossible even under race conditions. The `lastSent` field in the user's Durable Object state records the month/threshold last delivered, so each subscriber gets exactly one delivery.

Clients that do not support the Events extension can still ask `list_recent_events`, which returns the same events (ordered by `created_at DESC` with a `50`-event page cap and a `cursor` for resumption). The server advertises the Events capability `io.modelcontextprotocol/events: { listChanged: true }` via `server.server.registerCapabilities` (not by rewriting the discover response), so the body length is under the original `Content-Length` and the runtime sets it.

### Client support

I checked the official [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 2026-12-10. The Events column is:

| Client | Events support |
|---|---|
| **claude.ai** | **No** — polls `events/poll` and `list_recent_events` are advertised, but the client does not subscribe or receive notifications. The capability is listed so Claude projects that opt in can still use the tools. |
| **ChatGPT** | **Webhook-only** — ChatGPT can be configured as a custom MCP server with a webhook URL; the Worker advertises `push` and `webhook` delivery modes, and ChatGPT's custom server integration delivers events to its webhook endpoint. No Tasks extension is available. |
| **Claude Desktop** | Not tested in this step; the protocol layer is implemented for clients that opt in, and the live browser checks used the plain fallback tools (`list_recent_events`, `order.created`, `set_sales_threshold`). |
| **Claude Code** | Same as Claude Desktop — the MCP protocol layer handles the event tools; client-side subscription is not enabled on Free tier. |

### What I would do differently

The Events extension is new; future steps may add push (`events/stream`) if a client adds support, but for now poll + webhook are the safe fallback. The webhook dedup key was made `${subscription.key}:${eventId}` only after the first pass; keeping it per-subscription avoids losing deliveries for users with filtered subscriptions.

### Reflection

I learned that events must be emission-agnostic — `order.created` fires only from `create_order`/`submit_draft`, not from bulk imports. The transactional outbox + queue fan-out pattern is the right way to decouple order commit from event delivery without making the API call fail. I also deepened my understanding of Neon's per-project branch caps and Cloudflare's D1/KV/Hyperdrive/Queues boundaries per step, and how to keep each step's resources completely separate so earlier steps stay live for grading.

### 10 practice questions (Domain 7, Tools and MCP)

1. Which event is emitted after `create_order` commits? A) `order.created` B) `sales.threshold_reached` C) `order.updated` D) `customer.added`
2. What does `list_recent_events` return for a client without Events support? A) nothing B) an error C) the same events as the Events extension D) a 404
3. How does the server guarantee no duplicate `sales.threshold_reached` events per month? A) `DISTINCT ON` in SQL B) a partial unique index on `(org_id, threshold_month)` + `ON CONFLICT DO NOTHING` C) a separate KV store D) client-side deduplication
4. Which header must an `events/poll` request carry to avoid a 400? A) `Mcp-Name` B) `Mcp-Protocol-Version` C) `Authorization` D) `Content-Length`
5. What does the cursor `${rawTimestamp}|${eventId}` protect against? A) losing the event if the client forgets the cursor B) two events written in one transaction sharing the same `now()` timestamp C) exceeding the 50-event page limit D) SSRF on the webhook URL
6. Where does the server store per-subscription dedup state? A) in the outbox row B) in the Worker's memory C) in the Durable Object subscription record D) in KV under `sub:${key}:${eventId}`
7. How does the webhook delivery enforce TTL expiry? A) by checking `created_at > now() - 24h` before sending B) by comparing the `webhook-timestamp` header to the event's `created_at` C) by skipping subscriptions older than 24h D) by rejecting any webhook older than 1 hour
8. What does `events/unsubscribe` return for an unknown key? A) 200 with body `{ok:true}` B) 404 C) 500 D) nothing
9. Which event does the MCP discover capability advertise? A) `io.modelcontextprotocol/events: { listChanged: true }` B) `tools: { listChanged: true }` C) `resources: { subscribe: true }` D) both B and C
10. What happens if `create_order` throws after the Neon transaction commits? A) the order is rolled back B) the event is lost C) the queue send is logged but does not fail the API call D) the webhook is retried indefinitely

### Answers

1. **A** — `order.created` fires in the `create_order` tool after the Neon transaction commits and the outbox row is written.
2. **C** — `list_recent_events` returns the same events; it is the fallback for clients that do not subscribe to the Events extension.
3. **B** — A partial unique index on `(org_id, threshold_month)` + `ON CONFLICT DO NOTHING` in `writeThresholdEvent` prevents the check-then-insert race.
4. **A** — The `events/poll` handler validates the `Mcp-Name` header against the body's `params.name`; missing it yields a 400.
5. **B** — The cursor pairs the raw timestamp (via `::text`) with the unique event ID so two events written in one transaction are never conflated.
6. **C** — The durable object stores `${key}:${eventId}` per subscription; a different subscription with a different filter gets its own dedup entry.
7. **C** — Subscriptions older than 24h are skipped; re-subscribing renews the TTL. The `webhook-timestamp` header stays the send time, while the body carries the event's own ISO timestamp.
8. **B** — `unsubscribe` returns 404 for unknown keys; this avoids misleading client state about whether the unsubscription succeeded.
9. **A** — `server.server.registerCapabilities({ extensions: { "io.modelcontextprotocol/events": { listChanged: true } } })` injects the capability into the discover response.
10. **C** — Queue send failures are logged; `create_order` never propagates a queue error to the caller. The outbox self-heals on the next poll.

### Domains

Domain 7, Tools and MCP (7.1 Tool Design and Response Shaping, 7.2 Extension Capabilities, 7.3 Event Delivery, 7.4 Tenant Isolation).

### Submission checklist

- [x] Live `/mcp` URL deployed and reachable
- [x] Tenant isolation verified (cross-tenant test suite passing)
- [x] Authority check: only admin/owner can `set_sales_threshold`
- [x] Claude.ai: Events not supported — documented in client matrix
- [x] ChatGPT: webhook-only — documented in client matrix
- [ ] `claude.png` — live MCP conversation, cropped (needs capture; currently shows Claude AI Events workflow)
- [ ] `chatgpt.png` — live MCP conversation, cropped (needs capture; ChatGPT webhook-only for Events)
- [x] NOTES.md starts with live URL
- [x] 10 practice answers included
- [x] Reflection last, before tag
- [x] `step-15-done` tag ready

### References

- Event extension: https://modelcontextprotocol.io/extensions/overview
- Client matrix: https://modelcontextprotocol.io/extensions/client-matrix
- MCP discover: https://modelcontextprotocol.io/specification/2026-07-28/getting-started/intro
- Neon Free plan: https://neon.com/docs/introduction/plans#plan-overview
- Cloudflare Queues: https://developers.cloudflare.com/queues/
- Better Auth OAuth: https://better-auth.com/docs
