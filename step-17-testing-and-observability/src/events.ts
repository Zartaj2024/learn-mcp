/**
 * Step 15: MCP Events (`io.modelcontextprotocol/events`) on Stockroom.
 *
 * Two event types: `order.created` and `sales.threshold_reached`. Their rows
 * are written to the transactional outbox in the same Neon transaction as the
 * order that caused them, then a Queue publishes them after the tool returns.
 * A slow webhook therefore never blocks `create_order`, and a rolled-back
 * order never emits an event.
 *
 * Subscriptions, delivery dedup and the last threshold sent live in each
 * user's UserState Durable Object (step 11). Company-wide threshold events
 * fan out to every subscribed member of the company.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { confirmationFields } from "./confirmation";
import { forTenant, type Db, type QueryRow } from "./db";
import {
  getUserState,
  type EventSubscription,
} from "./durable-objects";
import { WIDGET_URIS } from "./widget-uris";
import type { TenantContext } from "./types";

const DEFAULT_THRESHOLD = "1000.00";
const POLL_INTERVAL_MS = 1000;
const WEBHOOK_TTL_MS = 24 * 60 * 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 10_000;

export type EventName = "order.created" | "sales.threshold_reached";
export type DeliveryMode = "poll" | "webhook";

export interface EventEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface EventOccurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}

const eventTypes = [
  {
    name: "order.created" as const,
    description: "A new order was saved for the company.",
    inputSchema: z.object({}).strict(),
    payloadSchema: z.object({
      orderId: z.string(),
      total: z.string(),
      customerName: z.string(),
    }),
    delivery: ["poll", "webhook"] as DeliveryMode[],
  },
  {
    name: "sales.threshold_reached" as const,
    description: "Monthly sales crossed the company's configured threshold.",
    inputSchema: z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    }),
    payloadSchema: z.object({
      month: z.string(),
      total: z.string(),
      threshold: z.string(),
    }),
    delivery: ["poll", "webhook"] as DeliveryMode[],
  },
];

/** Write one event row inside the caller's existing tenant transaction. */
export async function writeEvent(
  tx: Db,
  orgId: string,
  name: EventName,
  data: Record<string, unknown>,
  envelope: EventEnvelope,
): Promise<string> {
  const eventId = `evt-${crypto.randomUUID()}`;
  await tx.query(
    `INSERT INTO sales.event_outbox
       (event_id, org_id, name, payload, envelope)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
     ON CONFLICT DO NOTHING`,
    [eventId, orgId, name, JSON.stringify(data), JSON.stringify(envelope)],
  );
  return eventId;
}

/** `order.created` carries IDs and a name, never the full customer record. */
export function orderCreatedData(
  orderId: string,
  total: string,
  customerName: string,
): Record<string, unknown> {
  return { orderId, total, customerName: customerName.slice(0, 100) };
}

/**
 * Emit `sales.threshold_reached` once per company and month. The settings row
 * is read in the same transaction; a missing row uses the default threshold.
 */
export async function writeThresholdEvent(
  tx: Db,
  orgId: string,
  orderDate: string,
  envelope: EventEnvelope,
): Promise<void> {
  const month = orderDate.slice(0, 7);
  const settings = await tx.query<{ threshold: string }>(
    `SELECT threshold::text AS threshold FROM sales.event_settings WHERE org_id = $1`,
    [orgId],
  );
  const threshold = settings[0]?.threshold ?? DEFAULT_THRESHOLD;

  const totals = await tx.query<{ total: string }>(
    `SELECT coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12,2)::text AS total
     FROM sales.orders AS o
     JOIN sales.order_items AS i
       ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month],
  );
  const total = totals[0]?.total ?? "0.00";
  if (Number(total) < Number(threshold)) return;

  // A single outbox row per company/month prevents a flood of identical alerts
  // on every later order (the bootcamp's threshold-repeat bug).
  const existing = await tx.query(
    `SELECT 1 FROM sales.event_outbox
     WHERE org_id = $1 AND name = 'sales.threshold_reached'
       AND payload->>'month' = $2`,
    [orgId, month],
  );
  if (existing.length > 0) return;

  await writeEvent(
    tx,
    orgId,
    "sales.threshold_reached",
    { month, total, threshold },
    envelope,
  );
}

function normaliseTimestamp(value: unknown): string {
  const raw = value instanceof Date ? value.toISOString() : String(value);
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? raw : new Date(parsed).toISOString();
}

function rowToOccurrence(row: QueryRow): EventOccurrence {
  // Postgres returns timestamptz as a Date through node-postgres, and the SQL
  // `::text` cast keeps microseconds for a precise cursor. Normalise the
  // human-facing timestamp to ISO 8601 so widgets and clients can parse it.
  const rawTimestamp =
    row.timestamp instanceof Date
      ? row.timestamp.toISOString()
      : String(row.timestamp);
  return {
    eventId: String(row.eventId),
    name: String(row.name) as EventName,
    timestamp: normaliseTimestamp(row.timestamp),
    data: (row.payload ?? {}) as Record<string, unknown>,
    // The cursor pairs the raw timestamp with the unique ID: two events written
    // in one transaction share `now()`, and a timestamp alone would skip the
    // second one on resume.
    cursor: `${rawTimestamp}|${String(row.eventId)}`,
  };
}

/** Recent events for the caller's company — the fallback tool's data source. */
export async function listRecentEvents(
  db: Db,
  orgId: string,
  limit = 20,
): Promise<EventOccurrence[]> {
  return forTenant(db, orgId, (tx) =>
    tx.query(
      `SELECT event_id AS "eventId", name, payload, created_at::text AS "timestamp"
       FROM sales.event_outbox
       WHERE org_id = $1
       ORDER BY created_at DESC, event_id DESC
       LIMIT $2`,
      [orgId, Math.min(Math.max(limit, 1), 50)],
    ),
  ).then((rows) => rows.map(rowToOccurrence));
}

async function pollEvents(
  db: Db,
  orgId: string,
  name: EventName,
  cursor: string | null,
  args: Record<string, unknown>,
): Promise<{ events: EventOccurrence[]; cursor: string | null; nextPollMs: number; truncated: boolean }> {
  const month = typeof args.month === "string" ? args.month : null;
  const rows = await forTenant(db, orgId, (tx) =>
    tx.query(
      `SELECT event_id AS "eventId", name, payload, created_at::text AS "timestamp"
       FROM sales.event_outbox
       WHERE org_id = $1 AND name = $2
         AND ($3::text IS NULL OR (created_at, event_id) >
              (split_part($3, '|', 1)::timestamptz, split_part($3, '|', 2)))
         AND ($4::text IS NULL OR payload->>'month' = $4)
       ORDER BY created_at ASC, event_id ASC
       LIMIT 50`,
      [orgId, name, cursor, month],
    ),
  );
  const events = rows.map(rowToOccurrence);
  return {
    events,
    cursor: events.at(-1)?.cursor ?? cursor,
    nextPollMs: POLL_INTERVAL_MS,
    // At the page limit we may have skipped events; say so, as the extension
    // requires, rather than silently presenting a partial page as complete.
    truncated: events.length >= 50,
  };
}

/**
 * Webhook hardening: https only, no userinfo, no private/local host, and we
 * never follow redirects when delivering. The IP check happens again at
 * delivery time in `deliverWebhook`.
 */
export function validateWebhookUrl(urlString: string): URL {
  const url = new URL(urlString);
  if (url.protocol !== "https:") throw new Error("Webhook URL must use https.");
  if (url.username || url.password) throw new Error("Webhook URL must not contain credentials.");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.endsWith(".internal")
  ) {
    throw new Error("Webhook URL must not point at a private or local host.");
  }
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10) addresses.
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
    throw new Error("Webhook URL must not point at a private IP address.");
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const octets = host.split(".").map(Number);
    if (
      octets[0] === 0 ||
      octets[0] === 10 ||
      octets[0] === 127 ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    ) {
      throw new Error("Webhook URL must not point at a private IP address.");
    }
  }
  // A bare number such as 2130706433 is another spelling of 127.0.0.1.
  if (/^\d+$/.test(host)) {
    throw new Error("Webhook URL must not point at a private IP address.");
  }
  return url;
}

/** Standard Webhooks HMAC signature. */
export async function signWebhook(
  secret: string,
  eventId: string,
  timestamp: number,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = `${eventId}.${timestamp}.${body}`;
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const bytes = new Uint8Array(signature);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface EventDeps {
  userState?: DurableObjectNamespace;
  authDb?: D1Database;
}

interface RpcDeps extends EventDeps {
  tenant: TenantContext | null;
  db: Db;
}

function rpcResult(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function rpcError(id: unknown, code: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

/** Serve the Events JSON-RPC methods before the ordinary MCP handler. */
export async function handleEventRpc(
  request: Request,
  deps: RpcDeps,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return null;
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.clone().json();
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    body = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const method = body.method;
  if (typeof method !== "string" || !method.startsWith("events/")) return null;
  const id = body.id;
  const params = (body.params ?? {}) as Record<string, unknown>;
  const tenant = deps.tenant;
  if (tenant === null) return null;

  try {
    if (method === "events/list") {
      return rpcResult(id, {
        events: eventTypes.map(({ name, description, inputSchema, delivery }) => ({
          name,
          description,
          inputSchema: z.toJSONSchema(inputSchema),
          payloadSchema: z.toJSONSchema(
            eventTypes.find((type) => type.name === name)!.payloadSchema,
          ),
          delivery,
        })),
      });
    }

    if (method === "events/poll") {
      const name = String(params.name ?? "") as EventName;
      if (!eventTypes.some((type) => type.name === name)) {
        return rpcError(id, -32602, "Unknown event type.");
      }
      const cursor =
        typeof params.cursor === "string" && params.cursor.length > 0
          ? params.cursor
          : null;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      return rpcResult(id, await pollEvents(deps.db, tenant.orgId, name, cursor, args));
    }

    if (method === "events/subscribe") {
      if (!deps.userState) return rpcError(id, -32000, "Subscriptions are not configured.");
      const name = String(params.name ?? "") as EventName;
      if (!eventTypes.some((type) => type.name === name)) {
        return rpcError(id, -32602, "Unknown event type.");
      }
      const mode = params.mode === "webhook" ? "webhook" : "poll";
      let url: string | undefined;
      if (params.url !== undefined) {
        try {
          url = validateWebhookUrl(String(params.url)).toString();
        } catch (error) {
          return rpcError(id, -32602, error instanceof Error ? error.message : "Invalid webhook URL.");
        }
      }
      const secret = mode === "webhook"
        ? `${crypto.randomUUID()}${crypto.randomUUID().replaceAll("-", "")}`
        : undefined;
      const key = `${name}:${JSON.stringify(params.arguments ?? {})}`;
      const response = await getUserState(
        deps.userState,
        tenant.orgId,
        tenant.userId,
      ).fetch("https://durable-object/events/subscribe", {
        method: "POST",
        body: JSON.stringify({
          name,
          arguments: params.arguments ?? {},
          mode,
          ...(url ? { url } : {}),
          ...(secret ? { secret } : {}),
        }),
      });
      if (!response.ok) return rpcError(id, -32000, "Could not store the subscription.");
      return rpcResult(id, {
        key,
        ...(mode === "webhook" && secret ? { ttlMs: WEBHOOK_TTL_MS, secret } : {}),
      });
    }

    if (method === "events/unsubscribe") {
      if (!deps.userState) return rpcError(id, -32000, "Subscriptions are not configured.");
      const key = String(params.key ?? "");
      const response = await getUserState(
        deps.userState,
        tenant.orgId,
        tenant.userId,
      ).fetch("https://durable-object/events/unsubscribe", {
        method: "POST",
        body: JSON.stringify({ key }),
      });
      if (!response.ok) return rpcError(id, -32602, "No such subscription.");
      return rpcResult(id, { removed: true });
    }
  } catch (error) {
    return rpcError(id, -32000, error instanceof Error ? error.message : "Event request failed.");
  }

  return null;
}

/**
 * Queue consumer: fan one company's committed events out to its subscribers.
 * The tenant envelope is carried on the message and re-checked against every
 * subscription before delivery, so an event never crosses companies.
 */
export async function processEventMessage(
  orgId: string,
  db: Db,
  deps: EventDeps,
): Promise<void> {
  // The queue carries the tenant envelope; every read/write stays inside the
  // caller's tenant transaction so RLS is actually applied.
  const rows = await forTenant(db, orgId, (tx) =>
    tx.query(
      `SELECT event_id AS "eventId", org_id AS "orgId", name, payload, envelope,
              created_at::text AS "timestamp"
       FROM sales.event_outbox
       WHERE org_id = $1 AND published_at IS NULL
       ORDER BY created_at ASC
       LIMIT 50`,
      [orgId],
    ),
  );
  const members = deps.authDb
    ? await deps.authDb
        .prepare("SELECT userId FROM member WHERE organizationId = ?")
        .bind(orgId)
        .all<{ userId: string }>()
    : { results: [] as Array<{ userId: string }> };
  const userIds = (members.results ?? []).map((member) => member.userId);

  for (const row of rows) {
    const eventId = String(row.eventId);
    const name = String(row.name) as EventName;
    const envelope = (row.envelope ?? {}) as EventEnvelope;
    if (envelope.orgId !== orgId) {
      // The row was selected by org_id, so it belongs to this company. A
      // mismatched envelope means the writer was wrong, not that the reader may
      // deliver across tenants: log it, deliver nothing, and mark it done so a
      // poison message cannot loop forever.
      console.error(
        JSON.stringify({ event: "events.envelope.mismatch", orgId, eventId }),
      );
    } else if (deps.userState) {
      for (const userId of userIds) {
        const stub = getUserState(deps.userState, orgId, userId);
        const subsResponse = await stub.fetch("https://durable-object/events/subscriptions");
        const { subscriptions } = (await subsResponse.json()) as {
          subscriptions: EventSubscription[];
        };
        for (const subscription of subscriptions) {
          if (!matchesSubscription(subscription, name, row.payload)) continue;
          if (subscription.mode !== "webhook" || !subscription.url || !subscription.secret) {
            continue; // poll subscribers read the outbox directly
          }
          // The advertised TTL is real: re-subscribing with the same key
          // renews it, and an abandoned callback stops receiving events.
          if (Date.now() - subscription.createdAt > WEBHOOK_TTL_MS) continue;

          const month = String((row.payload as Record<string, unknown> | null)?.month ?? "");
          if (name === "sales.threshold_reached" && month) {
            const lastResponse = await stub.fetch("https://durable-object/events/threshold");
            const { lastSent } = (await lastResponse.json()) as {
              lastSent?: { month?: string } | null;
            };
            if (lastSent?.month === month) continue; // already alerted this user
          }

          const check = await stub.fetch("https://durable-object/events/delivered", {
            method: "POST",
            body: JSON.stringify({ eventId, key: subscription.key, mark: false }),
          });
          const { duplicate } = (await check.json()) as { duplicate: boolean };
          if (duplicate) continue;

          const timestamp = Math.floor(Date.now() / 1000);
          const rawTimestamp =
            row.timestamp instanceof Date
              ? row.timestamp.toISOString()
              : String(row.timestamp);
          const body = JSON.stringify({
            eventId,
            name,
            // The event's own time, not the delivery time, so subscribers can
            // order events. Standard Webhooks' header keeps the send time.
            timestamp: normaliseTimestamp(row.timestamp),
            data: row.payload,
            cursor: `${rawTimestamp}|${eventId}`,
          });
          const signature = await signWebhook(subscription.secret, eventId, timestamp, body);
          const url = validateWebhookUrl(subscription.url);
          // redirect: 'manual' prevents a callback from redirecting to an
          // internal address after we validated the original URL, and the
          // timeout stops one slow subscriber from holding the batch open.
          const response = await fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "webhook-id": eventId,
              "webhook-timestamp": String(timestamp),
              "webhook-signature": `v1,${signature}`,
            },
            body,
            redirect: "manual",
            signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
          });
          // 5xx, 408 and 429 are worth retrying. Any other non-2xx is a
          // permanent client answer (for example 410 Gone), so record it and
          // stop retrying that dead endpoint.
          if (!response.ok && (response.status >= 500 || response.status === 408 || response.status === 429)) {
            throw new Error(`Webhook delivery failed with HTTP ${response.status}.`);
          }
          // Only record success: a failed POST stays retryable, and a repeated
          // delivery is ignored by the same event and subscription IDs.
          await stub.fetch("https://durable-object/events/delivered", {
            method: "POST",
            body: JSON.stringify({ eventId, key: subscription.key, mark: true }),
          });
          if (name === "sales.threshold_reached" && month) {
            await stub.fetch("https://durable-object/events/threshold", {
              method: "POST",
              body: JSON.stringify({ month }),
            });
          }
        }
      }
    }

    await forTenant(db, orgId, (tx) =>
      tx.query(
        `UPDATE sales.event_outbox SET published_at = now()
         WHERE org_id = $1 AND event_id = $2`,
        [orgId, eventId],
      ),
    );
  }
}

/**
 * Enqueue a company's pending outbox rows. The order is already committed, so
 * a Queue outage must not turn a successful tool call into an error; the next
 * order for the company enqueues the unpublished rows too.
 */
export async function enqueueEvents(
  queue: Queue | undefined,
  envelope: EventEnvelope,
): Promise<void> {
  try {
    await queue?.send({ ...envelope });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "events.enqueue.error",
        orgId: envelope.orgId,
        error: String(error),
      }),
    );
  }
}

function matchesSubscription(
  subscription: EventSubscription,
  name: EventName,
  payload: unknown,
): boolean {
  if (subscription.name !== name) return false;
  const month = (subscription.arguments ?? {}).month;
  if (typeof month === "string") {
    const data = (payload ?? {}) as Record<string, unknown>;
    return data.month === month;
  }
  return true;
}

const listRecentEventsSchema = z.object({
  limit: z.number().int().min(1).max(50).optional(),
});

const setSalesThresholdSchema = z
  .object({
    // numeric(12,2): up to 10 digits before the decimal point.
    threshold: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/),
  })
  .extend(confirmationFields);

const recentEventsSchema = z.object({
  events: z.array(
    z.object({
      eventId: z.string(),
      name: z.string(),
      timestamp: z.string(),
      data: z.record(z.string(), z.unknown()),
      cursor: z.string(),
    }),
  ),
});

/** Register the fallback tool and the threshold setting tool. */
export function registerEventTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  _deps: EventDeps,
): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List recent business events",
      description:
        "Return the most recent order.created and sales.threshold_reached events for the signed-in company. Use this when the client does not support the MCP Events extension and the user asks what happened recently.",
      inputSchema: listRecentEventsSchema,
      outputSchema: recentEventsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET_URIS.eventFeed } },
    },
    withToolTracing("list_recent_events", listRecentEventsSchema, async ({ limit }) => {
      if (tenant === null) return toolError("Sign in before listing events.");
      const events = await listRecentEvents(db, tenant.orgId, limit ?? 20);
      return {
        content: [
          {
            type: "text" as const,
            text:
              events.length === 0
                ? "No business events have happened yet."
                : events
                    .map(
                      (event) =>
                        `${event.name} (${event.eventId}): ${JSON.stringify(event.data)}`,
                    )
                    .join("\n"),
          },
        ],
        structuredContent: { events },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "set_sales_threshold",
    {
      title: "Set the monthly sales threshold",
      description:
        "Set the monthly revenue threshold that triggers a sales.threshold_reached event for the signed-in company. Only an admin or owner may change it.",
      inputSchema: setSalesThresholdSchema,
      outputSchema: z.object({ threshold: z.string() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withToolTracing("set_sales_threshold", setSalesThresholdSchema, async ({ threshold }) => {
      if (tenant === null) return toolError("Sign in before changing the threshold.");
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return toolError("Only an admin or owner can change the sales threshold.");
      }
      await forTenant(db, tenant.orgId, (tx) =>
        tx.query(
          `INSERT INTO sales.event_settings (org_id, threshold, updated_at)
           VALUES ($1, $2::numeric, now())
           ON CONFLICT (org_id) DO UPDATE SET threshold = EXCLUDED.threshold,
             updated_at = now()`,
          [tenant.orgId, threshold],
        ),
      );
      return {
        content: [{ type: "text" as const, text: `Monthly threshold set to ${threshold}.` }],
        structuredContent: { threshold },
      };
    }, productionAdapter, () => tenant),
  );
}
