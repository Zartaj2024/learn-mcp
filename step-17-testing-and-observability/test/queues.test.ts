import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Db, QueryRow } from "../src/db";
import {
  BATCH_SIZE,
  MAX_CSV_BYTES,
  parseCsv,
  processDlqMessage,
  processImportMessage,
  registerImportTools,
  type ImportMessage,
} from "../src/imports";
import type { TenantContext } from "../src/types";

interface QueryCall { text: string; params: unknown[]; orgId: string }

class FakeDb implements Db {
  readonly calls: QueryCall[] = [];
  readonly transactions: string[] = [];
  private currentOrg = "";

  constructor(private readonly responder: (text: string, params: unknown[]) => QueryRow[] = () => []) {}

  async query<T extends QueryRow = QueryRow>(text: string, params: unknown[] = []): Promise<T[]> {
    this.calls.push({ text, params, orgId: this.currentOrg });
    return this.responder(text, params) as T[];
  }

  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    const previous = this.currentOrg;
    this.currentOrg = orgId;
    this.transactions.push(orgId);
    try { return await fn(this); } finally { this.currentOrg = previous; }
  }
}

function fakeD1(isMember: () => boolean): { db: D1Database; checks: unknown[][] } {
  const checks: unknown[][] = [];
  const db = {
    prepare(_sql: string) {
      return {
        bind(...params: unknown[]) {
          checks.push(params);
          return { async first() { return isMember() ? { id: "member-1" } : null; } };
        },
      };
    },
  };
  return { db: db as unknown as D1Database, checks };
}

interface CapturedTool {
  config: { inputSchema?: unknown };
  handler: (args: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function captureServer(): { server: McpServer; tools: Map<string, CapturedTool> } {
  const tools = new Map<string, CapturedTool>();
  const server = {
    registerTool(name: string, config: CapturedTool["config"], handler: CapturedTool["handler"]) {
      tools.set(name, { config, handler });
    },
  };
  return { server: server as unknown as McpServer, tools };
}

const tenant: TenantContext = {
  orgId: "org-acme",
  userId: "user-admin",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

const validRaw = {
  customer_id: "C-1",
  order_date: "2026-01-01",
  product_id: "P-1",
  quantity: "1",
};

function message(rowNumber = 1, orgId = "org-1", raw: Record<string, string> = validRaw): ImportMessage {
  return {
    envelope: { orgId, userId: "user-1", requestId: "request-1" },
    import_id: "IMP-1",
    rows: [{ row_number: rowNumber, raw }],
  };
}

function consumerDb(options: { customer?: boolean; product?: boolean; inserted?: boolean; userId?: string; status?: string } = {}): FakeDb {
  return new FakeDb((text, params) => {
    if (text.includes("SELECT user_id, status FROM sales.imports")) {
      return [{ user_id: options.userId ?? "user-1", status: options.status ?? "processing" }];
    }
    if (text.includes("SELECT user_id FROM sales.imports")) return [{ user_id: options.userId ?? "user-1" }];
    if (text.includes("SELECT status FROM sales.import_rows")) return [{ status: "pending" }];
    if (text.includes("SELECT customer_id FROM sales.customers")) {
      return options.customer === false || params[0] !== "org-1" || params[1] !== "C-1" ? [] : [{ customer_id: params[1] }];
    }
    if (text.includes("SELECT catalog_price FROM sales.products")) {
      return options.product === false || params[0] !== "org-1" || params[1] !== "P-1" ? [] : [{ catalog_price: "10.00" }];
    }
    if (text.includes("INSERT INTO sales.orders")) {
      return options.inserted === false ? [] : [{ order_id: params[1] }];
    }
    return [];
  });
}

describe("CSV validation and bulk_import_orders producer", () => {
  it("parses quoted CSV fields and required columns", () => {
    const parsed = parseCsv('customer_id,order_date,product_id,quantity\nC-1,2026-01-01,P-1,"1"\nC-2,2026-01-02,P-2,"2"');
    expect(parsed.header).toEqual(["customer_id", "order_date", "product_id", "quantity"]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0][3]).toBe("1");
  });

  it("checks header, size, batch size, tenant envelope, idempotency keys, annotations, and forbidden inputs", async () => {
    const db = new FakeDb();
    const sent: ImportMessage[] = [];
    const orderImports = {
      async sendBatch(messages: Iterable<{ body: ImportMessage }>) {
        for (const item of messages) sent.push(item.body);
      },
    } as unknown as Queue;
    const auth = fakeD1(() => true);
    const { server, tools } = captureServer();
    registerImportTools(server, tenant, db, { orderImports, authDb: auth.db });
    const bulk = tools.get("bulk_import_orders");
    expect(bulk).toBeDefined();
    const schema = JSON.stringify(bulk?.config.inputSchema ?? {});
    expect(schema).toContain("csv");
    expect(schema).not.toContain("org_id");
    expect(schema).not.toContain("user_id");

    const header = "customer_id,order_date,product_id,quantity,org_id,user_id,extra";
    const rows = Array.from({ length: BATCH_SIZE * 2 + 25 }, (_, i) =>
      `C-${i + 1},2026-01-01,P-${i + 1},1,org-evil,user-evil,x`,
    ).join("\n");
    const result = await bulk!.handler({ csv: `${header}\n${rows}` });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      total_rows: BATCH_SIZE * 2 + 25,
      batches_sent: 3,
      import_id: expect.any(String),
    });

    expect(sent).toHaveLength(3);
    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 25]);
    expect(sent[0].rows[0].row_number).toBe(1);
    expect(sent[0].rows.at(-1)?.row_number).toBe(50);
    expect(sent[1].rows[0].row_number).toBe(51);
    expect(sent[2].rows.at(-1)?.row_number).toBe(125);
    for (const item of sent) {
      expect(item.envelope.orgId).toBe(tenant.orgId);
      expect(item.envelope.userId).toBe(tenant.userId);
      expect(item.envelope.requestId).toEqual(expect.any(String));
      expect(item.rows.every((row) => row.row_number >= 1)).toBe(true);
      expect(item.rows[0].raw.org_id).toBeUndefined();
      expect(item.rows[0].raw.user_id).toBeUndefined();
      expect(item.rows[0].raw.extra).toBeUndefined();
    }
    const insert = db.calls.find((c) => c.text.includes("INSERT INTO sales.imports"));
    expect(insert?.orgId).toBe(tenant.orgId);
    expect(insert?.params.slice(0, 3)).toEqual([tenant.orgId, result.structuredContent?.import_id, tenant.userId]);
    expect(auth.checks[0].slice(0, 2)).toEqual([tenant.orgId, tenant.userId]);
  });

  it("rejects missing required headers without queueing or database writes", async () => {
    const db = new FakeDb();
    let sends = 0;
    const orderImports = { async sendBatch() { sends++; } } as unknown as Queue;
    const auth = fakeD1(() => true);
    const { server, tools } = captureServer();
    registerImportTools(server, tenant, db, { orderImports, authDb: auth.db });
    const result = await tools.get("bulk_import_orders")!.handler({ csv: "customer_id,order_date,product_id\nC-1,2026-01-01,P-1" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("quantity");
    expect(sends).toBe(0);
    expect(db.calls.filter((c) => c.text.includes("INSERT INTO sales.imports"))).toHaveLength(0);
  });

  it("rejects oversized CSV, empty data, and header-only files", async () => {
    const db = new FakeDb();
    const orderImports = { async sendBatch() {} } as unknown as Queue;
    const auth = fakeD1(() => true);
    const { server, tools } = captureServer();
    registerImportTools(server, tenant, db, { orderImports, authDb: auth.db });
    const handler = tools.get("bulk_import_orders")!.handler;

    const oversized = await handler({ csv: `customer_id,order_date,product_id,quantity\n${"x".repeat(MAX_CSV_BYTES)}` });
    expect(oversized.isError).toBe(true);
    expect(oversized.content[0].text).toMatch(/too large/i);

    const empty = await handler({ csv: "customer_id,order_date,product_id,quantity\n" });
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toMatch(/no data rows/i);
  });
});

describe("queue consumer", () => {
  it("records per-row failures without retrying bad rows and creates valid order inside tenant transaction", async () => {
    const db = consumerDb();
    // Use separate calls for clarity; FakeDb records all.
    const { db: authDb } = fakeD1(() => true);
    const rows = [
      { row_number: 1, raw: validRaw },
      { row_number: 2, raw: { ...validRaw, order_date: "2026-02-30" } },
      { row_number: 3, raw: { ...validRaw, quantity: "1.5" } },
      { row_number: 4, raw: { ...validRaw, quantity: "0" } },
      { row_number: 5, raw: { ...validRaw, customer_id: "" } },
      { row_number: 6, raw: { ...validRaw, product_id: "" } },
      { row_number: 7, raw: { ...validRaw, product_id: "P-missing" } },
      { row_number: 8, raw: { ...validRaw, customer_id: "C-missing" } },
      { row_number: 9, raw: { ...validRaw, order_date: "" } },
      { row_number: 10, raw: { ...validRaw, order_date: "not-a-date" } },
      { row_number: 11, raw: { ...validRaw, quantity: "not-a-number" } },
      { row_number: 12, raw: { ...validRaw, org_id: "org-evil", user_id: "user-evil" } },
    ];
    await processImportMessage({ envelope: { orgId: "org-1", userId: "user-1", requestId: "req" }, import_id: "IMP-1", rows }, { tenant, db, authDb });

    const failed = db.calls.filter((c) => c.text.includes("INSERT INTO sales.import_rows") && c.params[3] !== undefined).map((c) => ({ n: c.params[2], reason: String(c.params[3]) }));
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.some((f) => f.n === 2 && /order_date/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 3 && /quantity/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 4 && /quantity/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 5 && /customer_id/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 6 && /product_id/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 7 && /product not found/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 8 && /customer not found/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 9 && /order_date/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 10 && /order_date/.test(f.reason))).toBe(true);
    expect(failed.some((f) => f.n === 11 && /quantity/.test(f.reason))).toBe(true);

    const inserts = db.calls.filter((c) => c.text.includes("INSERT INTO sales.orders"));
    expect(inserts.length).toBe(2); // valid + extra CSV columns cannot redirect tenant
    for (const insert of inserts) expect(insert.params[0]).toBe("org-1");
    expect(inserts[0].params[1]).toMatch(/^ORD-imp-IMP-1-/);
    expect(inserts[0].params[0]).toBe("org-1");
    expect(inserts[0].params[2]).toBe("C-1");
    expect(inserts[0].params[3]).toBe("2026-01-01");
    expect(inserts[0].orgId).toBe("org-1");
  });

  it("uses ON CONFLICT DO NOTHING and marks done instead of inserting duplicates on retry or concurrent delivery", async () => {
    const db = consumerDb({ inserted: false });
    const { db: authDb } = fakeD1(() => true);
    await processImportMessage(message(), { tenant, db, authDb });
    const insert = db.calls.find((c) => c.text.includes("INSERT INTO sales.orders"));
    expect(insert?.text).toContain("ON CONFLICT (org_id, order_id) DO NOTHING");
    expect(insert?.text).toContain("RETURNING order_id");
    expect(db.calls.some((c) => c.text.includes("INSERT INTO sales.order_items"))).toBe(false);
    expect(db.calls.some((c) => c.text.includes("UPDATE sales.import_rows SET status='done'"))).toBe(true);
  });

  it("skips a retried row already marked done", async () => {
    // consumerDb always returns pending for a fresh test; emulate a retried
    // completed row with a purpose-built FakeDb.
    const db = new FakeDb((text) => {
      if (text.includes("SELECT user_id, status FROM sales.imports")) return [{ user_id: "user-1", status: "processing" }];
      if (text.includes("SELECT status FROM sales.import_rows")) return [{ status: "done" }];
      return [];
    });
    const { db: authDb } = fakeD1(() => true);
    await processImportMessage(message(), { tenant, db, authDb });
    expect(db.calls.some((c) => c.text.includes("INSERT INTO sales.orders"))).toBe(false);
  });

  it("blocks cross-company imports and cross-company customer/product references", async () => {
    // No import in org-2 can match org-1's import id.
    const db = new FakeDb((text, params) => {
      if (text.includes("SELECT user_id, status FROM sales.imports")) {
        return params[0] === "org-1" ? [{ user_id: "user-1", status: "processing" }] : [];
      }
      return [];
    });
    const { db: authDb } = fakeD1(() => true);
    await processImportMessage(message(1, "org-2", { ...validRaw, org_id: "org-1" }), { tenant, db, authDb });
    expect(db.calls.some((c) => c.text.includes("INSERT INTO sales.orders"))).toBe(false);
    expect(db.calls.every((c) => c.orgId === "org-2")).toBe(true);

    // Even if an import row exists in org-2, customer/product lookups are
    // scoped to org-2 and cannot read org-1 rows.
    const scopedOrg2 = new FakeDb((text, params) => {
      if (text.includes("SELECT user_id, status FROM sales.imports")) return [{ user_id: "user-1", status: "processing" }];
      if (text.includes("SELECT status FROM sales.import_rows")) return [{ status: "pending" }];
      if (text.includes("SELECT customer_id FROM sales.customers")) return params[0] === "org-1" ? [{ customer_id: params[1] }] : [];
      if (text.includes("SELECT catalog_price FROM sales.products")) return params[0] === "org-1" ? [{ catalog_price: "1.00" }] : [];
      return [];
    });
    await processImportMessage(message(1, "org-2"), { tenant, db: scopedOrg2, authDb });
    expect(scopedOrg2.calls.some((c) => c.text.includes("INSERT INTO sales.orders"))).toBe(false);
    const customerQuery = scopedOrg2.calls.find((c) => c.text.includes("SELECT customer_id FROM sales.customers"));
    expect(customerQuery?.params[0]).toBe("org-2");
  });

  it("re-checks current membership and allowed role; removal or demotion refuses remaining batches", async () => {
    const db = consumerDb();
    let permitted = true;
    const { db: authDb } = fakeD1(() => permitted);
    const ctx = { tenant, db, authDb };

    await processImportMessage(message(1), ctx);
    const insertsAfterFirst = db.calls.filter((c) => c.text.includes("INSERT INTO sales.orders")).length;
    expect(insertsAfterFirst).toBe(1);

    permitted = false; // removed OR demoted after earlier batches
    await processImportMessage(message(2), ctx);
    const insertsAfterRevocation = db.calls.filter((c) => c.text.includes("INSERT INTO sales.orders")).length;
    expect(insertsAfterRevocation).toBe(insertsAfterFirst);
    expect(db.calls.some((c) => c.text.includes("status='refused'") && String(c.params[2] ?? "").includes("not permitted"))).toBe(true);
    expect(db.calls.some((c) => c.text.includes("UPDATE sales.import_rows SET status='failed'"))).toBe(true);
    expect(db.calls.some((c) => c.text.includes("UPDATE sales.import_rows SET status='failed'") && String(c.params[2] ?? "").includes("not permitted"))).toBe(true);
  });

  it("fails closed when runtime permission verification is unavailable", async () => {
    const db = consumerDb();
    await processImportMessage(message(), { tenant, db });
    expect(db.calls.some((c) => c.text.includes("INSERT INTO sales.orders"))).toBe(false);
    expect(db.calls.some((c) => c.text.includes("status='refused'"))).toBe(true);
  });

  it("rejects an envelope user who did not start the import", async () => {
    const db = consumerDb({ userId: "user-owner" });
    const { db: authDb } = fakeD1(() => true);
    await processImportMessage(message(), { tenant, db, authDb });
    expect(db.calls.some((c) => c.text.includes("INSERT INTO sales.orders"))).toBe(false);
    expect(db.calls.some((c) => c.text.includes("status='refused'") && c.params[2] === "user mismatch")).toBe(true);
    expect(db.calls.some((c) => c.text.includes("UPDATE sales.import_rows SET status='failed'"))).toBe(true);
  });
});

describe("dead-letter queue", () => {
  it("marks only pending rows failed, recomputes status, and scopes by company/user/import", async () => {
    const db = consumerDb();
    await processDlqMessage({
      envelope: { orgId: "org-1", userId: "user-1", requestId: "req" },
      import_id: "IMP-1",
      rows: [{ row_number: 1, raw: validRaw }, { row_number: 2, raw: validRaw }],
    }, { tenant, db });
    const updates = db.calls.filter((c) => c.text.includes("UPDATE sales.import_rows") && c.text.includes("retries exhausted"));
    expect(updates).toHaveLength(2);
    expect(updates.every((c) => c.params[0] === "org-1" && c.params[1] === "IMP-1")).toBe(true);
    expect(updates.every((c) => c.text.includes("status='pending'"))).toBe(true);
    expect(db.calls.some((c) => c.text.includes("recompute") || c.text.includes("UPDATE sales.imports AS i SET"))).toBe(true);
  });

  it("does not let a wrong company or user mutate a dead letter", async () => {
    const db = consumerDb(); // reports import user as user-1
    const wrongUser = message(1, "org-1");
    wrongUser.envelope.userId = "user-2";
    await processDlqMessage(wrongUser, { tenant, db });
    expect(db.calls.some((c) => c.text.includes("UPDATE sales.import_rows"))).toBe(false);
  });
});

describe("get_import_status", () => {
  it("filters by verified org and user, optionally by import id, caps failed rows, and returns counts", async () => {
    const db = new FakeDb((text) => {
      if (text.includes("FROM sales.imports i")) {
        return [{ import_id: "IMP-1", status: "finished", total_rows: 60, rows_done: 1, rows_failed: 59 }];
      }
      if (text.includes("FROM sales.import_rows") && text.includes("status = 'failed'")) {
        return Array.from({ length: 50 }, (_, i) => ({ row_number: i + 1, reason: `bad ${i + 1}` }));
      }
      if (text.includes("status='pending'")) return [{ n: 0 }];
      return [];
    });
    const { server, tools } = captureServer();
    registerImportTools(server, tenant, db, { orderImports: {} as Queue, authDb: {} as D1Database });
    const result = await tools.get("get_import_status")!.handler({ import_id: "IMP-1" });
    const query = db.calls.find((c) => c.text.includes("FROM sales.imports i"));
    expect(query?.params).toEqual([tenant.orgId, tenant.userId, "IMP-1"]);
    expect(query?.text).toContain("i.org_id = $1");
    expect(query?.text).toContain("i.user_id = $2");
    const imports = result.structuredContent?.imports as Array<{ rows_done: number; rows_failed: number; rows_pending: number; failed_rows: unknown[]; failed_rows_omitted: number }>;
    expect(imports[0].rows_done).toBe(1);
    expect(imports[0].rows_failed).toBe(59);
    expect(imports[0].rows_pending).toBe(0);
    expect(imports[0].failed_rows).toHaveLength(50); // server caps failure detail
    expect(imports[0].failed_rows_omitted).toBe(9);
  });
});
