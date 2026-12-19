import { describe, expect, it } from "vitest";
import type { Db, QueryRow } from "../src/db";
import {
  handleEventRpc,
  listRecentEvents,
  processEventMessage,
  signWebhook,
  validateWebhookUrl,
  writeEvent,
  writeThresholdEvent,
  type EventEnvelope,
} from "../src/events";
import type { TenantContext } from "../src/types";

interface QueryCall {
  text: string;
  params: unknown[];
  orgId: string;
}

class FakeDb implements Db {
  readonly calls: QueryCall[] = [];
  private currentOrg = "";
  constructor(
    private readonly rows: QueryRow[] = [],
    private readonly responder: (text: string) => QueryRow[] = () => [],
  ) {}
  async query<T extends QueryRow = QueryRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    this.calls.push({ text, params, orgId: this.currentOrg });
    const rows = this.responder(text);
    return (rows.length > 0 ? rows : this.rows) as T[];
  }
  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    const previous = this.currentOrg;
    this.currentOrg = orgId;
    try {
      return await fn(this);
    } finally {
      this.currentOrg = previous;
    }
  }
}

const orgA = "org-acme";
const orgB = "org-other";
const envelope: EventEnvelope = {
  orgId: orgA,
  userId: "user-admin",
  requestId: "req-1",
};
const tenant: TenantContext = {
  orgId: orgA,
  userId: "user-admin",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

function eventRow(overrides: Record<string, unknown> = {}): QueryRow {
  return {
    eventId: "evt-1",
    orgId: orgA,
    name: "order.created",
    payload: { orderId: "ORD-1", total: "100.00", customerName: "Ada" },
    timestamp: "2026-12-10T00:00:00.000Z",
    envelope,
    ...overrides,
  };
}

function rpcRequest(method: string, params: Record<string, unknown>): Request {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("transactional outbox", () => {
  it("writes a small event with the tenant envelope", async () => {
    const db = new FakeDb();
    const id = await writeEvent(
      db,
      orgA,
      "order.created",
      { orderId: "ORD-1", total: "100.00", customerName: "Ada" },
      envelope,
    );
    expect(id).toMatch(/^evt-/);
    const call = db.calls.find((c) => c.text.includes("INSERT INTO sales.event_outbox"));
    expect(call).toBeDefined();
    expect(call?.params[1]).toBe(orgA);
    expect(String(call?.params[3])).toContain("Ada");
    expect(String(call?.params[4])).toContain(orgA);
    expect(String(call?.params[4])).not.toContain("password");
  });

  it("emits a threshold event once per company and month", async () => {
    const db = new FakeDb([], (text) => {
      if (text.includes("FROM sales.event_settings")) return [{ threshold: "100.00" }];
      if (text.includes("coalesce(sum")) return [{ total: "250.00" }];
      if (text.includes("SELECT 1 FROM sales.event_outbox")) return [];
      return [];
    });
    await writeThresholdEvent(db, orgA, "2026-12-15", envelope);
    expect(
      db.calls.some((call) => call.text.includes("name = 'sales.threshold_reached'")),
    ).toBe(true);
    expect(db.calls.some((call) => call.text.includes("INSERT INTO sales.event_outbox"))).toBe(true);
  });

  it("does not emit a second threshold event for the same month", async () => {
    const db = new FakeDb([], (text) => {
      if (text.includes("FROM sales.event_settings")) return [{ threshold: "100.00" }];
      if (text.includes("coalesce(sum")) return [{ total: "250.00" }];
      if (text.includes("SELECT 1 FROM sales.event_outbox")) return [{ "?column?": 1 }];
      return [];
    });
    await writeThresholdEvent(db, orgA, "2026-12-16", envelope);
    expect(db.calls.some((call) => call.text.includes("INSERT INTO sales.event_outbox"))).toBe(false);
  });

  it("skips when the total is below the threshold", async () => {
    const db = new FakeDb([], (text) => {
      if (text.includes("FROM sales.event_settings")) return [{ threshold: "1000.00" }];
      if (text.includes("coalesce(sum")) return [{ total: "250.00" }];
      return [];
    });
    await writeThresholdEvent(db, orgA, "2026-12-15", envelope);
    expect(db.calls.some((call) => call.text.includes("INSERT INTO sales.event_outbox"))).toBe(false);
  });
});

describe("events/list and events/poll tenant isolation", () => {
  it("lists both event types with delivery modes", async () => {
    const response = await handleEventRpc(rpcRequest("events/list", {}), {
      tenant,
      db: new FakeDb(),
    });
    expect(response).not.toBeNull();
    const body = (await response!.json()) as {
      result: { events: Array<{ name: string; delivery: string[] }> };
    };
    expect(body.result.events.map((event) => event.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    expect(body.result.events[0]?.delivery).toContain("poll");
    expect(body.result.events[0]?.delivery).toContain("webhook");
  });

  it("never returns another company's events", async () => {
    const db = new FakeDb([]);
    // The SQL always binds the caller's org first; a foreign org's rows can
    // never be selected by a request scoped to this tenant.
    const response = await handleEventRpc(
      rpcRequest("events/poll", {
        name: "order.created",
        arguments: {},
        cursor: null,
      }),
      { tenant, db },
    );
    const body = (await response!.json()) as { result: { events: unknown[] } };
    expect(body.result.events).toEqual([]);
    expect(db.calls[0]?.params[0]).toBe(orgA);
    expect(db.calls[0]?.orgId).toBe(orgA);

    const foreign = await handleEventRpc(
      rpcRequest("events/poll", { name: "order.created", arguments: {} }),
      { tenant: { ...tenant, orgId: orgB }, db },
    );
    const foreignBody = (await foreign!.json()) as { result: { events: unknown[] } };
    expect(foreignBody.result.events).toEqual([]);
  });

  it("list_recent_events data source is company scoped", async () => {
    const db = new FakeDb([eventRow()]);
    const events = await listRecentEvents(db, orgA, 20);
    expect(events).toHaveLength(1);
    expect(db.calls[0]?.params[0]).toBe(orgA);
    expect(db.calls[0]?.orgId).toBe(orgA);
  });
});

describe("webhook hardening and signing", () => {
  it("rejects non-https, private and credential URLs", () => {
    expect(() => validateWebhookUrl("http://example.com/hook")).toThrow();
    expect(() => validateWebhookUrl("https://user:pass@example.com/hook")).toThrow();
    expect(() => validateWebhookUrl("https://localhost/hook")).toThrow();
    expect(() => validateWebhookUrl("https://192.168.1.5/hook")).toThrow();
    expect(() => validateWebhookUrl("https://10.0.0.5/hook")).toThrow();
    expect(validateWebhookUrl("https://example.com/hook").protocol).toBe("https:");
  });

  it("signs the id, timestamp and body with HMAC", async () => {
    const a = await signWebhook("a-long-shared-secret", "evt-1", 1000, "{}");
    const b = await signWebhook("a-long-shared-secret", "evt-1", 1000, "{}");
    const different = await signWebhook("a-long-shared-secret", "evt-2", 1000, "{}");
    expect(a).toBe(b);
    expect(a).not.toBe(different);
  });
});

describe("queue fan-out deduplication", () => {
  it("delivers once and marks the outbox published", async () => {
    const outbox = eventRow();
    const db = new FakeDb([], (text) => {
      if (text.includes("FROM sales.event_outbox")) return [outbox];
      return [];
    });
    const delivered = new Set<string>();
    let posts = 0;
    const userState = {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(url: string | Request, options?: RequestInit) {
          const path = new URL(typeof url === "string" ? url : url.url).pathname;
          if (path === "/events/subscriptions") {
            return Response.json({
              subscriptions: [
                {
                  key: "order.created:{}",
                  name: "order.created",
                  arguments: {},
                  mode: "webhook",
                  url: "https://example.com/hook",
                  secret: "a-long-shared-secret",
                  createdAt: Date.now(),
                },
              ],
            });
          }
          if (path === "/events/delivered") {
            const { eventId, key, mark } = JSON.parse(String(options?.body ?? "{}")) as {
              eventId: string;
              key?: string;
              mark?: boolean;
            };
            const seenKey = `${key ?? "event"}:${eventId}`;
            if (delivered.has(seenKey)) return Response.json({ duplicate: true });
            if (mark) delivered.add(seenKey);
            return Response.json({ duplicate: false });
          }
          return new Response("not found", { status: 404 });
        },
      }),
    } as unknown as DurableObjectNamespace;
    const authDb = {
      prepare: () => ({
        bind: () => ({
          async all() {
            return { results: [{ userId: "user-admin" }] };
          },
        }),
      }),
    } as unknown as D1Database;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      posts += 1;
      expect(String(input)).toBe("https://example.com/hook");
      return new Response("ok");
    }) as typeof fetch;
    try {
      await processEventMessage(orgA, db, { userState, authDb });
      await processEventMessage(orgA, db, { userState, authDb });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(posts).toBe(1);
    expect(
      db.calls.some((call) => call.text.includes("UPDATE sales.event_outbox")),
    ).toBe(true);
  });

  it("normalises a Postgres Date timestamp to an ISO cursor", async () => {
    const db = new FakeDb([
      eventRow({ timestamp: new Date("2026-12-10T00:00:00.000Z") }),
    ]);
    const events = await listRecentEvents(db, orgA, 20);
    expect(events[0]?.timestamp).toBe("2026-12-10T00:00:00.000Z");
    expect(events[0]?.cursor).toBe("2026-12-10T00:00:00.000Z|evt-1");
  });

  it("leaves the event unpublished when a webhook fails with 500", async () => {
    const outbox = eventRow();
    const db = new FakeDb([], (text) => {
      if (text.includes("FROM sales.event_outbox")) return [outbox];
      return [];
    });
    const delivered = new Set<string>();
    const userState = {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(url: string | Request, options?: RequestInit) {
          const path = new URL(typeof url === "string" ? url : url.url).pathname;
          if (path === "/events/subscriptions") {
            return Response.json({
              subscriptions: [
                {
                  key: "order.created:{}",
                  name: "order.created",
                  arguments: {},
                  mode: "webhook",
                  url: "https://example.com/hook",
                  secret: "a-long-shared-secret",
                  createdAt: Date.now(),
                },
              ],
            });
          }
          if (path === "/events/delivered") {
            const { eventId, key, mark } = JSON.parse(String(options?.body ?? "{}")) as {
              eventId: string;
              key?: string;
              mark?: boolean;
            };
            const seenKey = `${key ?? "event"}:${eventId}`;
            if (delivered.has(seenKey)) return Response.json({ duplicate: true });
            if (mark) delivered.add(seenKey);
            return Response.json({ duplicate: false });
          }
          return new Response("not found", { status: 404 });
        },
      }),
    } as unknown as DurableObjectNamespace;
    const authDb = {
      prepare: () => ({
        bind: () => ({
          async all() {
            return { results: [{ userId: "user-admin" }] };
          },
        }),
      }),
    } as unknown as D1Database;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    try {
      await expect(
        processEventMessage(orgA, db, { userState, authDb }),
      ).rejects.toThrow(/HTTP 500/);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(delivered.size).toBe(0);
    expect(
      db.calls.some((call) => call.text.includes("UPDATE sales.event_outbox")),
    ).toBe(false);
  });
});

describe("webhook URL hardening extras", () => {
  it("rejects link-local, CGNAT, IPv6 loopback and numeric forms", () => {
    expect(() => validateWebhookUrl("https://169.254.169.254/latest")).toThrow();
    expect(() => validateWebhookUrl("https://100.64.0.1/hook")).toThrow();
    expect(() => validateWebhookUrl("https://0.0.0.0/hook")).toThrow();
    expect(() => validateWebhookUrl("https://[::1]/hook")).toThrow();
    expect(() => validateWebhookUrl("https://[fd00::1]/hook")).toThrow();
    expect(() => validateWebhookUrl("https://2130706433/hook")).toThrow();
    expect(validateWebhookUrl("https://example.com/hook").hostname).toBe("example.com");
  });
});
