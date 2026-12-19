import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Db, QueryRow } from "../src/db";
import type { ReportParams, SalesReportSummary } from "../src/reports";
import {
  answerTask,
  createTask,
  handleTaskRpc,
  loadTask,
  registerTaskTools,
  taskView,
  type TaskDependencies,
} from "../src/tasks";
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
  config: { inputSchema?: unknown; _meta?: unknown };
  handler: (args: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function captureServer(): { server: McpServer; tools: Map<string, CapturedTool> } {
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
  return {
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
  } as unknown as D1Database;
}

function fakeWorkflow(): {
  deps: TaskDependencies;
  created: Array<{ id?: string; params?: ReportParams }>;
  events: Array<{ runId: string; type: string; payload: unknown }>;
  terminated: string[];
} {
  const created: Array<{ id?: string; params?: ReportParams }> = [];
  const events: Array<{ runId: string; type: string; payload: unknown }> = [];
  const terminated: string[] = [];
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
        async terminate() {
          terminated.push(runId);
        },
      };
    },
  };
  return {
    deps: { workflow: workflow as unknown as Workflow<ReportParams> },
    created,
    events,
    terminated,
  };
}

const summary: SalesReportSummary = {
  year: 2026,
  generatedAt: "2026-12-09T00:00:00.000Z",
  totals: { revenue: "100.00", orders: 2, customers: 1, products: 1 },
  byMonth: [],
  topProducts: [{ productId: "p1", name: "Widget", units: 2, revenue: "100.00" }],
  topCustomers: [],
  pagesRead: 1,
};

function taskRow(overrides: Record<string, unknown> = {}): QueryRow {
  return {
    orgId: admin.orgId,
    taskId: "rpt-known",
    userId: admin.userId,
    year: 2026,
    status: "working",
    statusMessage: "read-monthly-totals",
    cancelReason: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

function reportRow(overrides: Record<string, unknown> = {}): QueryRow {
  return {
    runId: "rpt-known",
    userId: admin.userId,
    year: 2026,
    status: "awaiting_approval",
    currentStep: "wait-for-approval",
    summary,
    refusalReason: null,
    errorReason: null,
    publishedAt: null,
    ...overrides,
  };
}

/** Own rows are visible only when the SQL is scoped to the caller's company. */
function tenantDb(rows: QueryRow[], report: QueryRow = reportRow()): FakeDb {
  return new FakeDb((text, params) => {
    if (text.includes("FROM sales.tasks")) {
      return params[0] === admin.orgId && params[1] === "rpt-known"
        ? rows
        : [];
    }
    if (text.includes("FROM sales.reports")) {
      return params[0] === admin.orgId && params[1] === "rpt-known"
        ? [report]
        : [];
    }
    return [];
  });
}

function rpcRequest(method: string, params: Record<string, unknown>): Request {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("starting a sales report task", () => {
  it("returns a durable handle at once with no org or user input", async () => {
    const db = new FakeDb();
    const { deps, created } = fakeWorkflow();
    const { server, tools } = captureServer();
    registerTaskTools(server, admin, db, deps);

    const tool = tools.get("generate_sales_report");
    expect(tool).toBeDefined();
    const schema = JSON.stringify(tool?.config.inputSchema ?? {});
    expect(schema).toContain("year");
    expect(schema).not.toContain("org_id");
    expect(schema).not.toContain("user_id");
    expect(schema).not.toContain("orgId");
    expect(schema).not.toContain("userId");

    const result = await tool!.handler({ year: 2026 });
    expect(result.isError).not.toBe(true);
    expect(String(result.structuredContent?.taskId)).toMatch(/^rpt-/);
    expect(result.structuredContent?.status).toBe("working");
    expect(result.structuredContent?.statusMessage).toBe("queued");
    expect(db.transactions).toContain(admin.orgId);
    expect(
      db.calls.some((call) => call.text.includes("INSERT INTO sales.tasks")),
    ).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]?.id).toBe(result.structuredContent?.taskId);
    expect(created[0]?.params?.envelope.orgId).toBe(admin.orgId);
    expect(created[0]?.params?.envelope.userId).toBe(admin.userId);
  });

  it("is also created by a task-capable tools/call RPC", async () => {
    const db = new FakeDb();
    const { deps, created } = fakeWorkflow();
    const request = rpcRequest("tools/call", {
      name: "generate_sales_report",
      arguments: { year: 2026 },
      _meta: {
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/tasks": {} },
        },
      },
    });
    const response = await handleTaskRpc(request, { tenant: admin, db, ...deps });
    expect(response).not.toBeNull();
    const body = (await response!.json()) as {
      result: { resultType: string; task: { taskId: string; status: string } };
    };
    expect(body.result.resultType).toBe("task");
    expect(body.result.task.status).toBe("working");
    expect(created).toHaveLength(1);

    // Without client support the ordinary tool path must be used instead.
    const plain = rpcRequest("tools/call", {
      name: "generate_sales_report",
      arguments: {},
    });
    expect(await handleTaskRpc(plain, { tenant: admin, db, ...deps })).toBeNull();
  });
});

describe("task status from durable Workflow state", () => {
  it("maps real progress, input_required and the saved report result", async () => {
    const db = tenantDb(
      [taskRow()],
      reportRow({ status: "running", currentStep: "read-monthly-totals" }),
    );
    const row = await loadTask(db, admin.orgId, "rpt-known");
    expect(row).not.toBeNull();

    const working = await taskView(db, row!);
    expect(working.status).toBe("working");
    expect(working.statusMessage).toBe("read-monthly-totals");

    const waiting = await taskView(db, {
      ...row!,
      status: "input_required",
    });
    expect(waiting.status).toBe("input_required");
    expect(JSON.stringify(waiting.inputRequests)).toContain("Publish it?");

    const done = new FakeDb((text, params) => {
      if (text.includes("FROM sales.tasks")) return [taskRow({ status: "completed" })];
      if (text.includes("FROM sales.reports")) {
        return params[0] === admin.orgId
          ? [reportRow({ status: "published" })]
          : [];
      }
      return [];
    });
    const completed = await taskView(done, taskRow({ status: "completed" }));
    expect(completed.status).toBe("completed");
    expect(
      (completed.result as { summary: SalesReportSummary }).summary.totals.revenue,
    ).toBe("100.00");
  });
});

describe("tenant isolation for task IDs", () => {
  it("refuses another company's ID in get_report_task, cancel and RPC alike", async () => {
    const db = tenantDb([taskRow()]);
    const { deps, terminated } = fakeWorkflow();
    const { server, tools } = captureServer();
    registerTaskTools(server, admin, db, deps);

    const get = await tools.get("get_report_task")!.handler({
      taskId: "rpt-other",
    });
    expect(get.isError).toBe(true);
    expect(get.content[0]?.text).toContain("belongs to your company");

    const cancel = await tools.get("cancel_report_task")!.handler({
      taskId: "rpt-other",
    });
    expect(cancel.isError).toBe(true);
    expect(terminated).toHaveLength(0);

    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
      const response = await handleTaskRpc(
        rpcRequest(method, {
          taskId: "rpt-other",
          inputResponses: { "confirm-report": { action: "accept" } },
        }),
        { tenant: admin, db, ...deps },
      );
      expect(response).not.toBeNull();
      const body = (await response!.json()) as { error: { code: number } };
      expect(body.error.code).toBe(-32602);
    }
    expect(terminated).toHaveLength(0);
  });
});

describe("cancellation and authority at run time", () => {
  it("terminates the Workflow behind a cancelled task", async () => {
    const db = tenantDb([taskRow()]);
    const { deps, terminated } = fakeWorkflow();
    const task = await createTask(new FakeDb(), admin, deps, 2026);

    const cancel = await handleTaskRpc(
      rpcRequest("tasks/cancel", { taskId: "rpt-known", reason: "no longer needed" }),
      { tenant: admin, db, ...deps },
    );
    expect(cancel).not.toBeNull();
    const body = (await cancel!.json()) as {
      result: { status: string; statusMessage?: string };
    };
    expect(body.result.status).toBe("cancelled");
    expect(body.result.statusMessage).toContain("no longer needed");
    expect(terminated).toEqual(["rpt-known"]);
    expect(db.calls.some((c) => c.text.includes("UPDATE sales.tasks"))).toBe(true);
    expect(task.taskId).toMatch(/^rpt-/);
  });

  it("cancels a task waiting in input_required when its user was removed", async () => {
    const db = tenantDb([taskRow({ status: "input_required" })]);
    const { deps, events, terminated } = fakeWorkflow();
    deps.authDb = auth(() => ({})); // starter is no longer a member

    const result = await answerTask(db, admin, deps, "rpt-known", {
      "confirm-report": { action: "accept", content: { confirm: true } },
    });
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("user removed");
    expect(result.task?.status).toBe("cancelled");
    expect(result.task?.statusMessage).toContain("no longer a member");
    expect(events).toHaveLength(0);
    expect(terminated).toEqual(["rpt-known"]);
  });

  it("does not hide a published report behind a stale publishing message", async () => {
    const db = tenantDb(
      [taskRow({ status: "working", statusMessage: "publishing" })],
      reportRow({ status: "published", currentStep: "published" }),
    );
    const row = await loadTask(db, admin.orgId, "rpt-known");
    const view = await taskView(db, row!);
    expect(view.status).toBe("completed");
    expect(
      (view.result as { summary: SalesReportSummary }).summary.totals.orders,
    ).toBe(2);
  });

  it("publishes only when the answer comes from the same, still-present user", async () => {
    const db = tenantDb([taskRow({ status: "input_required" })]);
    const { deps, events, terminated } = fakeWorkflow();
    deps.authDb = auth(() => ({ [`${admin.orgId}:${admin.userId}`]: "admin" }));

    const foreignUser = { ...admin, userId: "user-other" };
    const refused = await answerTask(db, foreignUser, deps, "rpt-known", {
      "confirm-report": { action: "accept", content: { confirm: true } },
    });
    expect(refused.ok).toBe(false);
    expect(events).toHaveLength(0);

    const accepted = await answerTask(db, admin, deps, "rpt-known", {
      "confirm-report": { action: "accept", content: { confirm: true } },
    });
    expect(accepted.ok).toBe(true);
    expect(events).toEqual([
      {
        runId: "rpt-known",
        type: "report-approved",
        payload: expect.objectContaining({ userId: admin.userId }),
      },
    ]);
    expect(terminated).toHaveLength(0);
  });
});
