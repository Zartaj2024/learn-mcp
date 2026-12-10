import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Db, QueryRow } from "../src/db";
import {
  checkReportAuthority,
  readOrdersInPages,
  registerReportTools,
  type ReportParams,
} from "../src/reports";
import type { TenantContext } from "../src/types";

interface QueryCall {
  text: string;
  params: unknown[];
  orgId: string;
}

class FakeDb implements Db {
  readonly calls: QueryCall[] = [];
  readonly transactions: string[] = [];
  private currentOrg = "";

  constructor(
    private readonly responder: (
      text: string,
      params: unknown[],
    ) => QueryRow[] = () => [],
  ) {}

  async query<T extends QueryRow = QueryRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    this.calls.push({ text, params, orgId: this.currentOrg });
    return this.responder(text, params) as T[];
  }

  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    const previous = this.currentOrg;
    this.currentOrg = orgId;
    this.transactions.push(orgId);
    try {
      return await fn(this);
    } finally {
      this.currentOrg = previous;
    }
  }
}

interface CapturedTool {
  config: { inputSchema?: unknown };
  handler: (args: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function captureServer(): {
  server: McpServer;
  tools: Map<string, CapturedTool>;
} {
  const tools = new Map<string, CapturedTool>();
  const server = {
    registerTool(
      name: string,
      config: CapturedTool["config"],
      handler: CapturedTool["handler"],
    ) {
      tools.set(name, { config, handler });
    },
  };
  return { server: server as unknown as McpServer, tools };
}

const admin: TenantContext = {
  orgId: "org-acme",
  userId: "user-admin",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

function auth(roles: () => Record<string, string | null>): D1Database {
  const db = {
    prepare(_sql: string) {
      return {
        bind(...params: unknown[]) {
          const [orgId, userId] = params as [string, string];
          return {
            async first() {
              const role = roles()[`${orgId}:${userId}`];
              return role === undefined || role === null ? null : { role };
            },
          };
        },
      };
    },
  };
  return db as unknown as D1Database;
}

function fakeWorkflow(): {
  workflow: Workflow<ReportParams>;
  created: Array<{ id?: string; params?: ReportParams }>;
  events: Array<{ runId: string; type: string; payload: unknown }>;
} {
  const created: Array<{ id?: string; params?: ReportParams }> = [];
  const events: Array<{ runId: string; type: string; payload: unknown }> = [];
  const workflow = {
    async create(options: { id?: string; params?: ReportParams }) {
      created.push(options);
      return { id: options.id };
    },
    async get(runId: string) {
      return {
        async sendEvent(event: { type: string; payload: unknown }) {
          events.push({ runId, type: event.type, payload: event.payload });
        },
      };
    },
  };
  return {
    workflow: workflow as unknown as Workflow<ReportParams>,
    created,
    events,
  };
}

function reportRow(overrides: Record<string, unknown> = {}): QueryRow {
  return {
    runId: "rpt-known",
    userId: admin.userId,
    year: 2026,
    status: "awaiting_approval",
    summary: null,
    approverId: null,
    refusalReason: null,
    errorReason: null,
    publishedAt: null,
    ...overrides,
  };
}

describe("start_sales_report and the Workflow run", () => {
  it("records a run, starts the Workflow with the tenant envelope, and takes no org or user input", async () => {
    const db = new FakeDb();
    const { workflow, created } = fakeWorkflow();
    const { server, tools } = captureServer();
    registerReportTools(server, admin, db, { workflow });

    const tool = tools.get("start_sales_report");
    expect(tool).toBeDefined();
    const schema = JSON.stringify(tool?.config.inputSchema ?? {});
    expect(schema).toContain("year");
    expect(schema).not.toContain("org_id");
    expect(schema).not.toContain("user_id");
    expect(schema).not.toContain("orgId");
    expect(schema).not.toContain("userId");

    const result = await tool!.handler({ year: 2026 });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.year).toBe(2026);
    expect(String(result.structuredContent?.runId)).toMatch(/^rpt-/);
    expect(db.transactions).toEqual([admin.orgId]);
    expect(
      db.calls.some((call) => call.text.includes("INSERT INTO sales.reports")),
    ).toBe(true);

    expect(created).toHaveLength(1);
    expect(created[0]?.params?.envelope.orgId).toBe(admin.orgId);
    expect(created[0]?.params?.envelope.userId).toBe(admin.userId);
    expect(created[0]?.params?.year).toBe(2026);
    expect(created[0]?.id).toBe(result.structuredContent?.runId);
  });

  it("fails closed when the Workflow binding is missing", async () => {
    const db = new FakeDb();
    const { server, tools } = captureServer();
    registerReportTools(server, admin, db, {});

    const result = await tools.get("start_sales_report")!.handler({});
    expect(result.isError).toBe(true);
    expect(db.calls).toHaveLength(0);
  });
});

describe("get_report_status tenant isolation", () => {
  it("returns only a run that belongs to the caller's company", async () => {
    const db = new FakeDb((text, params) => {
      if (text.includes("SELECT run_id AS")) {
        return params[0] === admin.orgId && params[1] === "rpt-known"
          ? [reportRow()]
          : [];
      }
      return [];
    });
    const { server, tools } = captureServer();
    registerReportTools(server, admin, db, {});

    const own = await tools.get("get_report_status")!.handler({
      runId: "rpt-known",
    });
    expect(own.isError).not.toBe(true);
    expect(own.structuredContent?.status).toBe("awaiting_approval");
    expect(own.structuredContent?.canApprove).toBe(true);
    expect(db.transactions).toContain(admin.orgId);

    const other = await tools.get("get_report_status")!.handler({
      runId: "rpt-other",
    });
    expect(other.isError).toBe(true);
    expect(other.content[0]?.text).toContain("belongs to your company");
  });
});

describe("approve_report authority", () => {
  it("refuses a member who is not an admin", async () => {
    const member: TenantContext = { ...admin, role: "member" };
    const db = new FakeDb((text) => {
      if (text.includes("SELECT run_id AS")) return [reportRow()];
      return [];
    });
    const { workflow, events } = fakeWorkflow();
    const { server, tools } = captureServer();
    registerReportTools(server, member, db, {
      workflow,
      authDb: auth(() => ({ [`${admin.orgId}:${admin.userId}`]: "member" })),
    });

    const result = await tools.get("approve_report")!.handler({
      runId: "rpt-known",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("admin or owner");
    expect(events).toHaveLength(0);
  });

  it("sends the approval event for the caller's own company", async () => {
    const db = new FakeDb((text, params) => {
      if (text.includes("SELECT run_id AS")) {
        return params[0] === admin.orgId ? [reportRow()] : [];
      }
      return [];
    });
    const { workflow, events } = fakeWorkflow();
    const { server, tools } = captureServer();
    registerReportTools(server, admin, db, {
      workflow,
      authDb: auth(() => ({ [`${admin.orgId}:${admin.userId}`]: "admin" })),
    });

    const result = await tools.get("approve_report")!.handler({
      runId: "rpt-known",
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.approved).toBe(true);
    expect(events).toEqual([
      {
        runId: "rpt-known",
        type: "report-approved",
        payload: expect.objectContaining({ userId: admin.userId }),
      },
    ]);
    expect(
      db.calls.some((call) => call.text.includes("UPDATE sales.reports")),
    ).toBe(true);
  });

  it("does not approve another company's run", async () => {
    const db = new FakeDb(() => []);
    const { workflow, events } = fakeWorkflow();
    const { server, tools } = captureServer();
    registerReportTools(server, admin, db, { workflow });

    const result = await tools.get("approve_report")!.handler({
      runId: "rpt-other",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("belongs to your company");
    expect(events).toHaveLength(0);
  });
});

describe("authority at run time", () => {
  it("refuses when the approver is demoted between approval and publish", async () => {
    let roles: Record<string, string | null> = {
      [`${admin.orgId}:${admin.userId}`]: "admin",
      [`${admin.orgId}:user-starter`]: "member",
    };
    const authDb = auth(() => roles);

    const before = await checkReportAuthority(
      authDb,
      admin.orgId,
      "user-starter",
      admin.userId,
    );
    expect(before.allowed).toBe(true);

    // Simulate the demotion that happens after the approval event.
    roles = {
      [`${admin.orgId}:${admin.userId}`]: "member",
      [`${admin.orgId}:user-starter`]: "member",
    };
    const after = await checkReportAuthority(
      authDb,
      admin.orgId,
      "user-starter",
      admin.userId,
    );
    expect(after.allowed).toBe(false);
    expect(after.reason).toContain("no longer an admin");
  });

  it("refuses when the starter is removed from the company", async () => {
    const authDb = auth(() => ({
      [`${admin.orgId}:${admin.userId}`]: "admin",
    }));

    const result = await checkReportAuthority(
      authDb,
      admin.orgId,
      "user-removed",
      admin.userId,
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("no longer a member");
  });

  it("fails closed when authority cannot be checked", async () => {
    const result = await checkReportAuthority(
      undefined,
      admin.orgId,
      "user-starter",
      admin.userId,
    );
    expect(result.allowed).toBe(false);
  });
});

describe("readOrdersInPages", () => {
  it("reads a year of orders page by page inside the tenant transaction", async () => {
    const firstPage = Array.from({ length: 200 }, (_, index) => ({
      orderDate: "2026-01-01",
      orderId: `ORD-${String(index).padStart(3, "0")}`,
    }));
    const db = new FakeDb((text, params) => {
      if (text.includes('AS "orderDate"')) {
        // First call has no cursor; the next one returns the last order.
        return params[3] === null
          ? firstPage
          : [{ orderDate: "2026-01-02", orderId: "ORD-200" }];
      }
      return [];
    });

    const result = await readOrdersInPages(db, admin.orgId, 2026);

    expect(result.pagesRead).toBe(2);
    expect(result.ordersRead).toBe(201);
    expect(db.transactions).toEqual([admin.orgId]);
    expect(
      db.calls.every((call) => call.params[0] === admin.orgId),
    ).toBe(true);
  });
});
