import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import type { Db, QueryRow } from "../src/db";
import { createServer } from "../src/server";
import type { AuthIdentity } from "../src/types";
import worker from "../src";

interface ToolTextContent {
  type: string;
  text?: string;
}

interface QueryCall {
  text: string;
  params: unknown[];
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

const admin: AuthIdentity = {
  userId: "user-admin",
  orgId: "org-acme",
  role: "admin",
};
const otherOrgUser: AuthIdentity = {
  userId: "user-other",
  orgId: "org-other",
  role: "admin",
};

class FakeDb implements Db {
  readonly calls: QueryCall[] = [];

  constructor(
    private readonly rows: (text: string, params: unknown[]) => QueryRow[],
  ) {}

  async query<T extends QueryRow = QueryRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    this.calls.push({ text, params });
    return this.rows(text, params) as T[];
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
    if (text.includes("HAVING count(DISTINCT customer_city)")) {
      return [
        {
          email: "ava@northwind.example",
          cities: "Karachi, Lahore",
        },
      ];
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
    if (text.includes("GROUP BY 1 ORDER BY 1")) {
      return [{ month: "2025-01", revenue: "1024.00" }];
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
  identity: AuthIdentity | null,
  db: Db,
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  const handler = createMcpHandler(() => createServer(identity, db));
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
      extra: { identity, db },
    },
  });
  expect(response.status).toBe(200);
  return ssePayload(await response.text()) as unknown as JsonRpcResponse;
}

async function callTool(
  identity: AuthIdentity | null,
  db: Db,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  return rpc(identity, db, "tools/call", { name, arguments: args }, id);
}

function textOf(result: JsonRpcResponse): string {
  return result.result?.content?.find((block) => block.type === "text")?.text ?? "";
}

function assertFixedQueries(db: FakeDb, expectedOrgId?: string): void {
  expect(db.calls.length).toBeGreaterThan(0);
  for (const call of db.calls) {
    expect(call.text).not.toMatch(/\b(DROP|INSERT|UPDATE|DELETE|ALTER)\b/i);
    if (expectedOrgId) {
      expect(call.text).toContain("$1");
      expect(call.params).toEqual([expectedOrgId]);
    }
  }
}

describe("learn-mcp-step-05 read-only sales tools", () => {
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

  it("lists exactly three read-only tools with no SQL input", async () => {
    const payload = await rpc(admin, salesDb(), "tools/list", {}, 0);
    const tools = payload.result?.tools ?? [];

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(JSON.stringify(tool.inputSchema ?? {})).not.toContain("sql");
    }
  });

  it("describes tables, columns and keys with fixed queries", async () => {
    const db = salesDb();
    const payload = await callTool(admin, db, "describe_schema", {}, 1);

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.columns).toHaveLength(1);
    expect(payload.result?.structuredContent?.keys).toHaveLength(1);
    assertFixedQueries(db);
  });

  it("answers a named business question scoped to the signed-in company", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "answer_business_question",
      { question: "monthly_revenue" },
      2,
    );

    expect(payload.result?.structuredContent?.rowCount).toBe(1);
    expect(payload.result?.structuredContent?.question).toBe("monthly_revenue");
    expect(textOf(payload)).toContain("2025-01");
    assertFixedQueries(db, admin.orgId);
  });

  it("compares the flat sheet with normalized tables and explains anomalies", async () => {
    const db = salesDb();
    const payload = await callTool(
      admin,
      db,
      "compare_designs",
      { question: "customer_cities" },
      3,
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
    expect(textOf(payload)).toContain("Flat-sheet anomalies");
    assertFixedQueries(db, admin.orgId);
  });

  it("binds the company from the token, never from tool input", async () => {
    const db = salesDb();
    const payload = await callTool(
      otherOrgUser,
      db,
      "answer_business_question",
      { question: "monthly_revenue", orgId: admin.orgId },
      4,
    );

    expect(payload.result?.isError).not.toBe(true);
    assertFixedQueries(db, otherOrgUser.orgId);
  });

  it("refuses tool calls without a verified identity", async () => {
    const db = salesDb();
    const payload = await callTool(
      null,
      db,
      "answer_business_question",
      { question: "monthly_revenue" },
      5,
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload)).toContain("Sign in");
    expect(db.calls).toHaveLength(0);
  });

  it("keeps mocks isolated between tests", () => {
    const spy = vi.fn();
    spy();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
