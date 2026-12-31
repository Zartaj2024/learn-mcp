import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import type { Db, QueryRow } from "../src/db";
import type {
  CompanySummary,
  InvitationResult,
  MembershipDirectory,
} from "../src/directory";
import { deterministicTestEmbedder } from "../src/embeddings";
import { DESTRUCTIVE_TOOLS } from "../src/confirmation";
import { createServer } from "../src/server";
import type { CompanySettings, SettingsCache } from "../src/settings-cache";
import type { TenantContext } from "../src/types";
import worker from "../src";

interface ToolTextContent {
  type: string;
  text?: string;
}

interface QueryCall {
  text: string;
  params: unknown[];
  tenant: string | null;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: number;
  result?: {
    content?: ToolTextContent[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;
  };
  error?: { code: number; message: string };
}

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const admin: TenantContext = {
  userId: "user-admin",
  orgId: "org-acme",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const otherOrgUser: TenantContext = {
  userId: "user-other",
  orgId: "org-other",
  role: "admin",
  tier: "dedicated",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
};

class FakeDirectory implements MembershipDirectory {
  async listForUser(userId: string): Promise<CompanySummary[]> {
    return [
      {
        orgId: userId === admin.userId ? admin.orgId : otherOrgUser.orgId,
        name: "Test company",
        role: "admin",
      },
    ];
  }

  async invite(): Promise<InvitationResult> {
    return {
      id: "invite-1",
      email: "new@example.com",
      role: "member",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
  }

  async remove(): Promise<{ memberId: string; email: string }> {
    return { memberId: "member-1", email: "gone@example.com" };
  }
}

class FakeSettingsCache implements SettingsCache {
  private readonly entries = new Map<string, CompanySettings>();

  async get(orgId: string): Promise<CompanySettings | null> {
    return this.entries.get(`org:${orgId}:settings`) ?? null;
  }

  async put(orgId: string, settings: CompanySettings): Promise<void> {
    this.entries.set(`org:${orgId}:settings`, settings);
  }

  async delete(orgId: string): Promise<void> {
    this.entries.delete(`org:${orgId}:settings`);
  }
}

const companyDependencies = {
  directory: new FakeDirectory(),
  cache: new FakeSettingsCache(),
  embedder: deterministicTestEmbedder(),
};

class FakeDb implements Db {
  readonly calls: QueryCall[] = [];
  readonly transactions: string[] = [];
  queriesOutsideTransaction = 0;
  private tenant: string | null = null;

  constructor(
    private readonly rows: (text: string, params: unknown[]) => QueryRow[],
  ) {}

  async query<T extends QueryRow = QueryRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    if (this.tenant === null) this.queriesOutsideTransaction += 1;
    this.calls.push({ text, params, tenant: this.tenant });
    return this.rows(text, params) as T[];
  }

  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    this.transactions.push(orgId);
    const previous = this.tenant;
    this.tenant = orgId;
    try {
      return await fn(this);
    } finally {
      this.tenant = previous;
    }
  }
}

function salesDb(): FakeDb {
  return new FakeDb((text) => {
    if (text.includes("information_schema.columns")) {
      return [
        {
          schema: "sales",
          table: "orders",
          columnName: "order_id",
          dataType: "text",
        },
      ];
    }
    if (text.includes("information_schema.table_constraints")) {
      return [
        {
          schema: "sales",
          table: "orders",
          constraintName: "orders_pkey",
          constraintType: "PRIMARY KEY",
        },
      ];
    }
    if (text.includes('AS "orderId"')) {
      return [
        {
          orderId: "ORD-2",
          orderDate: "2026-02-02",
          customer: "Customer B",
          lines: 1,
          total: "20.00",
        },
        {
          orderId: "ORD-1",
          orderDate: "2026-02-01",
          customer: "Customer A",
          lines: 1,
          total: "10.00",
        },
      ];
    }
    if (text.includes('AS "bucket"')) {
      return [{ bucket: "2026-02", orders: 2, revenue: "30.00" }];
    }
    if (text.includes("HAVING count(DISTINCT customer_city)")) {
      return [
        {
          email: "ava@northwind.example",
          cities: "Karachi, Lahore",
        },
      ];
    }
    if (text.includes("SELECT customer_id FROM sales.customers")) {
      return [{ customer_id: "C-A" }];
    }
    if (text.includes("SELECT catalog_price FROM sales.products")) {
      return [{ catalog_price: "10.00" }];
    }
    if (text.includes("count(DISTINCT order_id)")) {
      return [{ email: "dev@shop.example", orders: 1 }];
    }
    if (text.includes("FROM staging.flat_sales_exploded")) {
      return [
        { email: "ava@northwind.example", city: "Lahore", order_lines: 2 },
        { email: "ava@northwind.example", city: "Karachi", order_lines: 1 },
        { email: "ben@bright.example", city: "Karachi", order_lines: 2 },
      ];
    }
    if (text.includes("FROM sales.customers")) {
      return [
        { email: "ava@northwind.example", city: "Lahore", customers: 1 },
        { email: "ben@bright.example", city: "Karachi", customers: 1 },
      ];
    }
    if (text.includes("FROM sales.order_items AS i")) {
      return [{ month: "2026-02", revenue: "30.00" }];
    }
    return [];
  });
}

function ssePayload(text: string): Record<string, unknown> {
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length));
  expect(dataLines.length).toBeGreaterThan(0);
  return JSON.parse(dataLines.at(-1) ?? "{}") as Record<string, unknown>;
}

async function rpc(
  tenant: TenantContext | null,
  db: Db,
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  const handler = createMcpHandler(() =>
    createServer(tenant, db, companyDependencies),
  );
  const request = new IncomingRequest("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const response = await handler.fetch(request, {
    authInfo: {
      token: "test-token",
      clientId: "test-client",
      scopes: [],
      extra: { tenant, db },
    },
  });
  expect(response.status).toBe(200);
  return ssePayload(await response.text()) as unknown as JsonRpcResponse;
}

async function callTool(
  tenant: TenantContext | null,
  db: Db,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  return rpc(tenant, db, "tools/call", { name, arguments: args }, id);
}

function textOf(result: JsonRpcResponse): string {
  return result.result?.content?.find((block) => block.type === "text")?.text ?? "";
}

function assertTenantQueries(db: FakeDb, orgId: string): void {
  expect(db.transactions).toContain(orgId);
  expect(db.queriesOutsideTransaction).toBe(0);
  expect(db.calls.length).toBeGreaterThan(0);
}

describe("learn-mcp-step-17 production, company and retrieval tools", () => {
  it("requires an OAuth token on /mcp and advertises resource metadata", async () => {
    const request = new IncomingRequest("http://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "resource_metadata",
    );
  });

  it("lists the read tools and the write tool with correct annotations", async () => {
    const payload = await rpc(admin, salesDb(), "tools/list", {}, 0);
    const tools = payload.result?.tools ?? [];

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "answer_report_task",
      "approve_report",
      "bulk_import_orders",
      "call_skill",
      "cancel_report_task",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_report_task",
      "get_sales_summary",
      "invite_member",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "list_skills",
      "remove_member",
      "search_sales_policy",
      "set_sales_threshold",
      "show_order_form",
      "start_sales_report",
      "submit_draft",
      "update_company_settings",
      "view_draft",
    ]);
    const writeTools = new Set([
      "add_policy_document",
      "add_to_draft",
      "answer_report_task",
      "approve_report",
      "bulk_import_orders",
      "cancel_report_task",
      "clear_draft",
      "create_order",
      "generate_sales_report",
      "invite_member",
      "remove_member",
      "set_sales_threshold",
      "start_sales_report",
      "submit_draft",
      "update_company_settings",
    ]);
    for (const tool of tools) {
      const readOnly = !writeTools.has(tool.name);
      expect(tool.annotations?.readOnlyHint).toBe(readOnly);
      expect(tool.annotations?.destructiveHint).toBe(
        ["answer_report_task", "cancel_report_task", "remove_member", "clear_draft", "submit_draft"].includes(tool.name),
      );
      expect(JSON.stringify(tool.inputSchema ?? {})).not.toContain("sql");
      expect(JSON.stringify(tool.inputSchema ?? {})).not.toContain("org_id");
      expect(JSON.stringify(tool.inputSchema ?? {})).not.toContain("user_id");
    }
  });

  it("publishes the confirmation fields on every destructive tool", async () => {
    const payload = await rpc(admin, salesDb(), "tools/list", {}, 19);
    const tools = payload.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of DESTRUCTIVE_TOOLS) {
      const schema = byName.get(name)?.inputSchema as
        | { properties?: Record<string, unknown> }
        | undefined;
      expect(propertiesOf(schema), name).toEqual(
        expect.arrayContaining(["confirmationToken", "confirmationPhrase"]),
      );
    }
    // A read-only tool must not advertise confirmation fields.
    const read = byName.get("get_report_status")?.inputSchema as
      | { properties?: Record<string, unknown> }
      | undefined;
    expect(Object.keys(read?.properties ?? {})).not.toContain(
      "confirmationToken",
    );
  });

  function propertiesOf(
    schema: { properties?: Record<string, unknown> } | undefined,
  ): string[] {
    return Object.keys(schema?.properties ?? {});
  }

  it("describes tables inside a tenant transaction", async () => {
    const db = salesDb();
    const payload = await callTool(admin, db, "describe_schema", {}, 1);

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.columns).toHaveLength(1);
    expect(payload.result?.structuredContent?.keys).toHaveLength(1);
    assertTenantQueries(db, admin.orgId);
  });

  it("pages orders and returns a cursor", async () => {
    const db = salesDb();
    const payload = await callTool(admin, db, "list_orders", { limit: 1 }, 2);

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.orders).toHaveLength(1);
    expect(payload.result?.structuredContent?.hasMore).toBe(true);
    expect(payload.result?.structuredContent?.nextCursor).toEqual(expect.any(String));
    assertTenantQueries(db, admin.orgId);
  });

  it("rejects an invalid cursor without querying the database", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "list_orders",
      { cursor: "not-a-real-cursor" },
      3,
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload)).toContain("cursor");
    expect(db.transactions).toHaveLength(0);
    expect(db.calls).toHaveLength(0);
  });

  it("round-trips a cursor through a second list_orders page (fake SQL binding)", async () => {
    // IMPORTANT: FakeDb does not parse or execute SQL. The row function below
    // emulates the keyset predicate from the BOUND PARAMETERS, so this test
    // verifies cursor decode, parameter binding ($6/$7/$8), limit+1 assembly
    // and nextCursor chaining in the tool. It is NOT a PostgreSQL execution
    // test: the real (order_date, order_id) row comparison, ORDER BY and
    // index behaviour are only exercised against a live Neon/Postgres branch.
    const dataset = [
      { orderId: "ORD-3", orderDate: "2026-03-03", customer: "C", lines: 1, total: "30.00" },
      { orderId: "ORD-2", orderDate: "2026-02-02", customer: "B", lines: 1, total: "20.00" },
      { orderId: "ORD-1", orderDate: "2026-01-01", customer: "A", lines: 1, total: "10.00" },
    ];

    const db = new FakeDb((text, params) => {
      if (text.includes('AS "orderId"')) {
        // Mirrors listOrdersSql parameter order:
        // $1 org, $2 from, $3 to, $4 customer, $5 product,
        // $6 cursor date, $7 cursor id, $8 limit+1.
        const cursorDate = params[5] as string | null;
        const cursorId = params[6] as string | null;
        const fetchLimit = params[7] as number;

        let rows = dataset;
        if (cursorDate && cursorId) {
          // Emulate: (o.order_date, o.order_id) < ($6::date, $7::text)
          rows = dataset.filter(
            (r) =>
              r.orderDate < cursorDate ||
              (r.orderDate === cursorDate && r.orderId < cursorId),
          );
        }
        // Emulate LIMIT $8 (the service asks for limit + 1).
        return rows.slice(0, fetchLimit);
      }
      return [];
    });

    const page1 = await callTool(admin, db, "list_orders", { limit: 2 }, 10);
    expect(page1.result?.isError).not.toBe(true);
    const sc1 = page1.result?.structuredContent as {
      orders: Array<{ orderId: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };

    expect(sc1.orders.map((o) => o.orderId)).toEqual(["ORD-3", "ORD-2"]);
    expect(sc1.hasMore).toBe(true);
    expect(typeof sc1.nextCursor).toBe("string");

    const firstOrdersQuery = db.calls.find((c) => c.text.includes('AS "orderId"'));
    expect(firstOrdersQuery?.params[5]).toBeNull();
    expect(firstOrdersQuery?.params[6]).toBeNull();
    expect(firstOrdersQuery?.params[7]).toBe(3); // limit(2) + 1

    // Feed the opaque cursor back exactly as a client would.
    const page2 = await callTool(
      admin,
      db,
      "list_orders",
      { limit: 2, cursor: sc1.nextCursor as string },
      11,
    );
    expect(page2.result?.isError).not.toBe(true);
    const sc2 = page2.result?.structuredContent as {
      orders: Array<{ orderId: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };

    expect(sc2.orders.map((o) => o.orderId)).toEqual(["ORD-1"]);
    expect(sc2.hasMore).toBe(false);
    expect(sc2.nextCursor).toBeNull();

    // The cursor decoded to the last row of page 1 and was bound to $6/$7.
    const secondOrdersQuery = db.calls
      .filter((c) => c.text.includes('AS "orderId"'))
      .at(-1);
    expect(secondOrdersQuery?.params[5]).toBe("2026-02-02");
    expect(secondOrdersQuery?.params[6]).toBe("ORD-2");
    expect(secondOrdersQuery?.params[7]).toBe(3);

    // Pages are disjoint and the work stayed in the tenant transaction.
    const allIds = [...sc1.orders, ...sc2.orders].map((o) => o.orderId);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(db.transactions).toContain(admin.orgId);
  });

  it("summarizes sales by month inside a tenant transaction", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "get_sales_summary",
      { by: "month" },
      4,
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.by).toBe("month");
    expect(payload.result?.structuredContent?.rowCount).toBe(1);
    assertTenantQueries(db, admin.orgId);
  });

  it("creates an order and copies the catalog price in one transaction", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "create_order",
      {
        customerId: "C-A",
        orderDate: "2026-02-03",
        items: [{ productId: "P-A", quantity: 2 }],
      },
      5,
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.total).toBe("20.00");
    expect(payload.result?.structuredContent?.lines).toEqual([
      { productId: "P-A", quantity: 2, unitPrice: "10.00" },
    ]);
    assertTenantQueries(db, admin.orgId);
    expect(db.calls.some((call) => call.text.includes("INSERT INTO sales.orders"))).toBe(
      true,
    );
    expect(
      db.calls.some((call) => call.text.includes("INSERT INTO sales.order_items")),
    ).toBe(true);
  });

  it("publishes the widgets as MCP Apps HTML resources", async () => {
    const listed = await rpc(admin, salesDb(), "resources/list", {}, 11);
    const resources =
      (listed.result as
        | { resources?: Array<{ uri: string }> }
        | undefined)?.resources ?? [];
    const uri = resources.find((resource) =>
      resource.uri.endsWith("orders-table.html"),
    )?.uri;

    expect(uri).toBe("ui://stockroom/orders-table.html");

    const read = await rpc(admin, salesDb(), "resources/read", { uri }, 12);
    const contents =
      (read.result as
        | { contents?: Array<{ mimeType?: string; text?: string }> }
        | undefined)?.contents ?? [];

    expect(contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
    expect(contents[0]?.text).toContain("<!doctype html>");
    expect(contents[0]?.text).toContain("Orders");
  });

  it("links each widget tool to its resource", async () => {
    const payload = await rpc(admin, salesDb(), "tools/list", {}, 13);
    const tools = (payload.result?.tools ?? []) as Array<{
      name: string;
      _meta?: { ui?: { resourceUri?: string } };
    }>;
    const expected = new Map([
      ["list_orders", "ui://stockroom/orders-table.html"],
      ["get_sales_summary", "ui://stockroom/sales-chart.html"],
      ["show_order_form", "ui://stockroom/order-form.html"],
      ["list_recent_events", "ui://stockroom/event-feed.html"],
    ]);

    for (const [name, uri] of expected) {
      expect(tools.find((tool) => tool.name === name)?._meta?.ui?.resourceUri).toBe(
        uri,
      );
    }
  });

  it("offers the order form only the signed-in company's choices", async () => {
    const db = new FakeDb((text) => {
      if (text.includes('AS "customerId"')) {
        return [{ customerId: "C-A", name: "Customer A" }];
      }
      if (text.includes('AS "productId"')) {
        return [
          { productId: "P-A", name: "Product A", catalogPrice: "10.00" },
        ];
      }
      return [];
    });

    const payload = await callTool(admin, db, "show_order_form", {}, 14);

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.customers).toEqual([
      { customerId: "C-A", name: "Customer A" },
    ]);
    expect(payload.result?.structuredContent?.products).toEqual([
      { productId: "P-A", name: "Product A", catalogPrice: "10.00" },
    ]);
    expect(payload.result?.structuredContent?.today).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    assertTenantQueries(db, admin.orgId);
  });

  it("returns the same not-found error for another company's customer", async () => {
    const db = new FakeDb((text) => {
      if (text.includes("SELECT customer_id FROM sales.customers")) return [];
      return [];
    });
    const payload = await callTool(
      admin,
      db,
      "create_order",
      {
        customerId: "C-B",
        orderDate: "2026-02-03",
        items: [{ productId: "P-B", quantity: 1 }],
      },
      6,
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload)).toBe("Customer or product not found.");
    expect(db.queriesOutsideTransaction).toBe(0);
  });

  it("answers a named business question scoped to the signed-in company", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "answer_business_question",
      { question: "monthly_revenue" },
      7,
    );

    expect(payload.result?.structuredContent?.rowCount).toBe(1);
    expect(payload.result?.structuredContent?.question).toBe("monthly_revenue");
    assertTenantQueries(db, admin.orgId);
  });

  it("compares the flat sheet with normalized tables and explains anomalies", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "compare_designs",
      { question: "customer_cities" },
      8,
    );

    expect(payload.result?.isError).not.toBe(true);
    const differences = payload.result?.structuredContent?.differences as
      | string[]
      | undefined;
    const anomalies = payload.result?.structuredContent?.anomalies as
      | string[]
      | undefined;
    expect(differences?.join(" ")).toContain("Karachi");
    expect(anomalies?.join(" ")).toContain("Update anomaly");
    expect(anomalies?.join(" ")).toContain("Insert anomaly");
    expect(anomalies?.join(" ")).toContain("Delete anomaly");
    assertTenantQueries(db, admin.orgId);
  });

  it("binds the company from the token, never from tool input", async () => {
    const db = salesDb();
    const payload = await callTool(
      otherOrgUser,
      db,
      "answer_business_question",
      { question: "monthly_revenue", orgId: admin.orgId },
      9,
    );

    expect(payload.result?.isError).not.toBe(true);
    assertTenantQueries(db, otherOrgUser.orgId);
    expect(db.calls.every((call) => call.tenant === otherOrgUser.orgId)).toBe(true);
  });

  it("refuses tool calls without a verified identity", async () => {
    const db = salesDb();
    const payload = await callTool(
      null,
      db,
      "answer_business_question",
      { question: "monthly_revenue" },
      10,
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload)).toContain("Sign in");
    expect(db.calls).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
  });
});

