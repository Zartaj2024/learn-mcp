/**
 * Step 15: the MCP Tasks face of the step 13 Workflow.
 *
 * A task ID is the Workflow instance ID. The task row in Neon is the durable
 * handle any stateless copy of the Worker can read; the report row and the
 * Workflow instance are the source of truth for progress. Nothing about a task
 * lives in Worker memory between requests.
 *
 * Two faces share the same code:
 *   - the Tasks extension JSON-RPC methods (`tasks/get`, `tasks/update`,
 *     `tasks/cancel`, and a task-returning `tools/call`) for clients that opt in;
 *   - ordinary tools for claude.ai, ChatGPT and other clients that do not
 *     support the extension yet (the step 13 fallback pattern).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { confirmationFields } from "./confirmation";
import { forTenant, type Db, type QueryRow } from "./db";
import {
  loadReport,
  memberRole,
  type ReportParams,
  type SalesReportSummary,
} from "./reports";
import type { TenantContext } from "./types";
import { WIDGET_URIS } from "./widget-uris";

const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // matches the approval timeout
const POLL_INTERVAL_MS = 1000;
const APPROVAL_EVENT = "report-approved";

export type TaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

/** The wire shape of a task. Both current and legacy TTL fields are present. */
export interface TaskView {
  taskId: string;
  status: TaskStatus;
  ttlMs: number | null;
  ttl: number | null;
  pollIntervalMs: number;
  pollInterval: number;
  createdAt: string;
  lastUpdatedAt: string;
  statusMessage?: string;
  inputRequests?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface TaskDependencies {
  workflow?: Workflow<ReportParams>;
  authDb?: D1Database;
}

interface TaskRow extends QueryRow {
  orgId: string;
  taskId: string;
  userId: string;
  year: number;
  status: TaskStatus;
  statusMessage: string | null;
  cancelReason: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

const taskRowSelect = `SELECT org_id AS "orgId", task_id AS "taskId",
  user_id AS "userId", year, status, status_message AS "statusMessage",
  cancel_reason AS "cancelReason", created_at AS "createdAt",
  updated_at AS "updatedAt"
  FROM sales.tasks`;

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function baseView(row: TaskRow): TaskView {
  return {
    taskId: row.taskId,
    status: row.status,
    ttlMs: TASK_TTL_MS,
    ttl: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    pollInterval: POLL_INTERVAL_MS,
    createdAt: iso(row.createdAt),
    lastUpdatedAt: iso(row.updatedAt),
    ...(row.statusMessage ? { statusMessage: row.statusMessage } : {}),
  };
}

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

/** The elicitation presented when `tasks/get` reports `input_required`. */
function confirmationRequest(size: string): Record<string, unknown> {
  return {
    "confirm-report": {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: `This report covers ${size}. Publish it?`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Publish this report?",
              description: "Confirm to publish, or decline to stop the task.",
            },
          },
          required: ["confirm"],
        },
      },
    },
  };
}

/** Read one task inside the caller's tenant transaction. Foreign IDs return null. */
export async function loadTask(
  db: Db,
  orgId: string,
  taskId: string,
): Promise<TaskRow | null> {
  return forTenant(db, orgId, async (tx) => {
    const rows = await tx.query<TaskRow>(
      `${taskRowSelect} WHERE org_id = $1 AND task_id = $2`,
      [orgId, taskId],
    );
    return rows[0] ?? null;
  });
}

/**
 * Map durable state to the task lifecycle. The Workflow's current step is the
 * status message, so progress comes from real work rather than elapsed time.
 */
export async function taskView(db: Db, row: TaskRow): Promise<TaskView> {
  const base = baseView(row);
  if (row.status === "cancelled") {
    return {
      ...base,
      ...(row.cancelReason ? { statusMessage: row.cancelReason } : {}),
    };
  }

  const report = await loadReport(db, row.orgId, row.taskId);
  const view = viewFromReport(base, report, row);
  // An answer or a cancellation happens at the protocol layer before the
  // Workflow's next step is written. The task row owns those transitions.
  if (row.status === "input_required" && view.status === "working") {
    const size = `${row.year}: report ready`;
    return {
      ...view,
      status: "input_required",
      statusMessage: row.statusMessage ?? "Waiting for confirmation to publish",
      inputRequests: view.inputRequests ?? confirmationRequest(size),
    };
  }
  if (
    row.status === "working" &&
    row.statusMessage === "publishing" &&
    view.status === "input_required"
  ) {
    return { ...view, status: "working", statusMessage: "publishing" };
  }
  return view;
}

function viewFromReport(
  base: TaskView,
  report: Awaited<ReturnType<typeof loadReport>>,
  row: TaskRow,
): TaskView {
  if (report === null) {
    return { ...base, statusMessage: row.statusMessage ?? "queued" };
  }

  switch (report.status) {
    case "published":
      return {
        ...base,
        status: "completed",
        statusMessage: "Report published",
        result: {
          taskId: row.taskId,
          runId: report.runId,
          year: report.year,
          summary: report.summary,
        },
      };
    case "refused":
      return {
        ...base,
        status: "failed",
        error: {
          code: -32000,
          message: report.refusalReason || "The report was refused.",
        },
      };
    case "failed":
      return {
        ...base,
        status: "failed",
        error: {
          code: -32000,
          message: report.errorReason || "The report run failed.",
        },
      };
    case "awaiting_approval": {
      const summary = report.summary as SalesReportSummary | null;
      const size = summary
        ? `${report.year}: ${summary.totals.orders} order(s), revenue ${summary.totals.revenue}`
        : `${report.year}: the report is ready`;
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for confirmation to publish",
        inputRequests: confirmationRequest(size),
      };
    }
    case "approved":
      return { ...base, status: "working", statusMessage: "Publishing report" };
    default:
      return {
        ...base,
        status: "working",
        statusMessage: report.currentStep ?? row.statusMessage ?? "queued",
      };
  }
}

/** Start a Workflow run and durably record its task handle in one call. */
export async function createTask(
  db: Db,
  tenant: TenantContext,
  deps: TaskDependencies,
  year: number,
): Promise<TaskView> {
  if (deps.workflow === undefined) {
    throw new Error("Durable reports are not configured.");
  }
  const taskId = `rpt-${crypto.randomUUID()}`;
  const now = new Date();
  const envelope = {
    orgId: tenant.orgId,
    userId: tenant.userId,
    requestId: crypto.randomUUID(),
  };

  // Record before starting, so an immediate task/get finds the handle.
  await forTenant(db, tenant.orgId, (tx) =>
    tx.query(
      `INSERT INTO sales.reports (org_id, run_id, user_id, year, status)
       VALUES ($1, $2, $3, $4, 'queued')`,
      [tenant.orgId, taskId, tenant.userId, year],
    ),
  );
  await forTenant(db, tenant.orgId, (tx) =>
    tx.query(
      `INSERT INTO sales.tasks
         (org_id, task_id, user_id, year, status, status_message, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'working', 'queued', $5, $5)`,
      [tenant.orgId, taskId, tenant.userId, year, now],
    ),
  );

  try {
    await deps.workflow.create({
      id: taskId,
      params: {
        envelope,
        year,
        tier: tenant.tier,
        databaseBinding: tenant.databaseBinding,
      },
    });
  } catch (error) {
    await forTenant(db, tenant.orgId, (tx) =>
      tx.query(
        `UPDATE sales.tasks SET status = 'failed',
           status_message = $3, updated_at = now()
         WHERE org_id = $1 AND task_id = $2`,
        [tenant.orgId, taskId, "The report could not be started."],
      ),
    );
    await writeReportStatus(db, tenant.orgId, taskId, "failed", {
      errorReason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  return { ...baseViewFrom(taskId, tenant.userId, year, now) };
}

function baseViewFrom(
  taskId: string,
  _userId: string,
  _year: number,
  now: Date,
): TaskView {
  const stamp = now.toISOString();
  return {
    taskId,
    status: "working",
    ttlMs: TASK_TTL_MS,
    ttl: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    pollInterval: POLL_INTERVAL_MS,
    createdAt: stamp,
    lastUpdatedAt: stamp,
    statusMessage: "queued",
  };
}

async function writeReportStatus(
  db: Db,
  orgId: string,
  runId: string,
  status: string,
  extra: { refusalReason?: string; errorReason?: string } = {},
): Promise<void> {
  await forTenant(db, orgId, (tx) =>
    tx.query(
      `UPDATE sales.reports SET status = $3,
         refusal_reason = COALESCE($4, refusal_reason),
         error_reason = COALESCE($5, error_reason), updated_at = now()
       WHERE org_id = $1 AND run_id = $2`,
      [
        orgId,
        runId,
        status,
        extra.refusalReason ?? null,
        extra.errorReason ?? null,
      ],
    ),
  );
}

/** Cancel means stop the work, not just hide the result. */
export async function cancelTask(
  db: Db,
  orgId: string,
  taskId: string,
  reason: string,
  deps: TaskDependencies,
): Promise<TaskView | null> {
  const row = await loadTask(db, orgId, taskId);
  if (row === null) return null;

  if (deps.workflow) {
    try {
      const instance = await deps.workflow.get(taskId);
      await instance.terminate();
    } catch {
      // A finished or already-terminated run cannot be terminated again.
    }
  }

  await forTenant(db, orgId, (tx) =>
    tx.query(
      `UPDATE sales.tasks SET status = 'cancelled', cancel_reason = $3,
         updated_at = now() WHERE org_id = $1 AND task_id = $2`,
      [orgId, taskId, reason],
    ),
  );
  await writeReportStatus(db, orgId, taskId, "refused", {
    refusalReason: reason,
  });

  const updated = await loadTask(db, orgId, taskId);
  // Prefer the row we just wrote: a second read can race with a concurrent
  // status write and must never undo a terminal cancellation.
  const cancelled = updated ?? { ...row, status: "cancelled" as const };
  return taskView(db, {
    ...cancelled,
    status: "cancelled",
    cancelReason: reason,
  });
}

/**
 * Answer the elicitation behind an `input_required` task. The answer must come
 * from the same user in the same company, and that user must still be a member
 * when the answer arrives: a removed user cancels the task instead of
 * continuing long-running work on their behalf.
 */
export async function answerTask(
  db: Db,
  tenant: TenantContext,
  deps: TaskDependencies,
  taskId: string,
  responses: Record<string, unknown>,
): Promise<{ ok: boolean; task: TaskView | null; reason?: string }> {
  const row = await loadTask(db, tenant.orgId, taskId);
  // The same "no task" answer covers a foreign ID, a missing ID and a task
  // started by a different user, so no existence is leaked.
  if (row === null || row.userId !== tenant.userId) {
    return { ok: false, task: null, reason: "no task" };
  }

  const role = await memberRole(deps.authDb, tenant.orgId, row.userId);
  if (role === null) {
    const task = await cancelTask(
      db,
      tenant.orgId,
      taskId,
      "The user who started this task is no longer a member of this company.",
      deps,
    );
    return { ok: true, task, reason: "user removed" };
  }

  const raw = Object.values(responses)[0];
  const answer = (raw ?? {}) as Record<string, unknown>;
  const action = typeof answer.action === "string" ? answer.action : "";
  const content = (answer.content ?? {}) as Record<string, unknown>;
  const confirm =
    typeof content.confirm === "boolean" ? content.confirm : action === "accept";

  if (!confirm || action === "cancel" || action === "decline") {
    const task = await cancelTask(
      db,
      tenant.orgId,
      taskId,
      "The user declined to publish this report.",
      deps,
    );
    return { ok: true, task };
  }

  if (deps.workflow === undefined) {
    return { ok: false, task: null, reason: "Durable reports are not configured." };
  }
  const report = await loadReport(db, tenant.orgId, taskId);
  if (report === null) {
    return { ok: false, task: null, reason: "no task" };
  }
  if (report.status !== "awaiting_approval" && report.status !== "approved") {
    return { ok: false, task: null, reason: "not waiting for input" };
  }

  try {
    const instance = await deps.workflow.get(taskId);
    await instance.sendEvent({
      type: APPROVAL_EVENT,
      payload: { userId: tenant.userId, at: new Date().toISOString() },
    });
  } catch {
    return { ok: false, task: null, reason: "The task is no longer waiting." };
  }

  await forTenant(db, tenant.orgId, (tx) =>
    tx.query(
      `UPDATE sales.tasks SET status = 'working', status_message = 'publishing',
         input_responses = $3::jsonb, updated_at = now()
       WHERE org_id = $1 AND task_id = $2`,
      [tenant.orgId, taskId, JSON.stringify(responses)],
    ),
  );
  await writeReportStatus(db, tenant.orgId, taskId, "approved");

  const updated = await loadTask(db, tenant.orgId, taskId);
  const answered = updated ?? row;
  return {
    ok: true,
    task: await taskView(db, {
      ...answered,
      status: "working",
      statusMessage: "publishing",
    }),
  };
}

/* ------------------------------------------------------------------------- *
 * Tasks extension JSON-RPC layer
 * ------------------------------------------------------------------------- */

interface RpcDeps extends TaskDependencies {
  tenant: TenantContext | null;
  db: Db;
}

function rpcResult(id: unknown, result: unknown): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function rpcError(id: unknown, code: number, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function clientSupportsTasks(body: Record<string, unknown>): boolean {
  const params = (body.params ?? {}) as Record<string, unknown>;
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  const caps = (meta["io.modelcontextprotocol/clientCapabilities"] ??
    meta.clientCapabilities ??
    {}) as Record<string, unknown>;
  const extensions = (caps.extensions ?? {}) as Record<string, unknown>;
  return extensions[TASKS_EXTENSION] !== undefined;
}

/**
 * Serve the Tasks extension methods before the ordinary MCP handler sees the
 * request. Returning null means "not a task request; serve it normally".
 */
export async function handleTaskRpc(
  request: Request,
  deps: RpcDeps,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return null;

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.clone().json();
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const method = body.method;
  const id = body.id;
  const params = (body.params ?? {}) as Record<string, unknown>;
  const tenant = deps.tenant;
  if (tenant === null) return null;

  try {
    if (method === "tools/call") {
      // The extension is opt-in per request. Without client support, let the
      // ordinary tool call fall through to the step 13-style fallback tools.
      if (!clientSupportsTasks(body)) return null;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (params.name !== "generate_sales_report") return null;
      const year =
        typeof args.year === "number"
          ? args.year
          : new Date().getUTCFullYear();
      const task = await createTask(deps.db, tenant, deps, year);
      return rpcResult(id, { resultType: "task", task });
    }

    if (method === "tasks/get" || method === "tasks/result") {
      const taskId = typeof params.taskId === "string" ? params.taskId : "";
      const row = await loadTask(deps.db, tenant.orgId, taskId);
      if (row === null) {
        return rpcError(id, -32602, "No task with that ID belongs to your company.");
      }
      return rpcResult(id, await taskView(deps.db, row));
    }

    if (method === "tasks/cancel") {
      const taskId = typeof params.taskId === "string" ? params.taskId : "";
      const reason =
        typeof params.reason === "string" ? params.reason : "Cancelled by the client.";
      const task = await cancelTask(deps.db, tenant.orgId, taskId, reason, deps);
      if (task === null) {
        return rpcError(id, -32602, "No task with that ID belongs to your company.");
      }
      return rpcResult(id, task);
    }

    if (method === "tasks/update") {
      const taskId = typeof params.taskId === "string" ? params.taskId : "";
      const responses = (params.inputResponses ?? {}) as Record<string, unknown>;
      const result = await answerTask(deps.db, tenant, deps, taskId, responses);
      if (!result.ok || result.task === null) {
        return rpcError(id, -32602, "No task with that ID is waiting for your input.");
      }
      return rpcResult(id, result.task);
    }
  } catch (error) {
    return rpcError(
      id,
      -32000,
      error instanceof Error ? error.message : "The task could not be completed.",
    );
  }

  return null;
}

/* ------------------------------------------------------------------------- *
 * Fallback tools for clients without the Tasks extension
 * ------------------------------------------------------------------------- */

export interface TaskStatusPayload {
  taskId: string;
  status: TaskStatus;
  statusMessage: string | null;
  year: number | null;
  summary: SalesReportSummary | null;
  cancelReason: string | null;
  error: string | null;
}

const statusSchema = z.object({
  taskId: z.string(),
  status: z.enum([
    "working",
    "input_required",
    "completed",
    "failed",
    "cancelled",
  ]),
  statusMessage: z.string().nullable(),
  year: z.number().int().nullable(),
  summary: z
    .object({
      year: z.number().int(),
      generatedAt: z.string(),
      totals: z.object({
        revenue: z.string(),
        orders: z.number().int(),
        customers: z.number().int(),
        products: z.number().int(),
      }),
      byMonth: z.array(
        z.object({
          month: z.string(),
          orders: z.number().int(),
          revenue: z.string(),
        }),
      ),
      topProducts: z.array(
        z.object({
          productId: z.string(),
          name: z.string(),
          units: z.number().int(),
          revenue: z.string(),
        }),
      ),
      topCustomers: z.array(
        z.object({
          customerId: z.string(),
          name: z.string(),
          orders: z.number().int(),
          revenue: z.string(),
        }),
      ),
      pagesRead: z.number().int(),
    })
    .nullable(),
  cancelReason: z.string().nullable(),
  error: z.string().nullable(),
});

function payloadFrom(task: TaskView, year: number | null): TaskStatusPayload {
  const result = task.result as { summary?: SalesReportSummary } | undefined;
  return {
    taskId: task.taskId,
    status: task.status,
    statusMessage: task.statusMessage ?? null,
    year,
    summary: result?.summary ?? null,
    cancelReason:
      task.status === "cancelled" ? (task.statusMessage ?? null) : null,
    error: task.error?.message ?? null,
  };
}

const generateSalesReportSchema = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Four-digit year to report on. Defaults to this year."),
});

const getReportTaskSchema = z.object({
  taskId: z.string().min(1).max(200),
});

const answerReportTaskSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    confirm: z.boolean(),
  })
  .extend(confirmationFields);

const cancelReportTaskSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    reason: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Why the task was cancelled."),
  })
  .extend(confirmationFields);

export function registerTaskTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  deps: TaskDependencies,
): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Start a sales report task",
      description:
        "Start a durable year-end sales report and return a task handle immediately. The Cloudflare Workflow builds it in retry-safe steps and then asks for confirmation to publish. Use get_report_task to watch the task and answer_report_task to confirm. Clients that support the MCP Tasks extension receive a task handle for this same call.",
      inputSchema: generateSalesReportSchema,
      outputSchema: statusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    withToolTracing("generate_sales_report", generateSalesReportSchema, async ({ year }) => {
      if (tenant === null) return toolError("Sign in before starting a task.");
      try {
        const reportYear = year ?? new Date().getUTCFullYear();
        const task = await createTask(db, tenant, deps, reportYear);
        return {
          content: [
            {
              type: "text" as const,
              text: `Started sales report task ${task.taskId} for ${reportYear}. Watch it with get_report_task; confirm publication with answer_report_task when it asks.`,
            },
          ],
          structuredContent: payloadFrom(task, reportYear),
        };
      } catch {
        return toolError("Could not start the report task. Nothing was published.");
      }
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "get_report_task",
    {
      title: "Check a sales report task",
      description:
        "Return the state of one sales report task: working, input_required, completed, failed or cancelled, with real progress from the Workflow steps and the finished summary when it exists. Only tasks that belong to the signed-in company are returned.",
      inputSchema: getReportTaskSchema,
      outputSchema: statusSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    withToolTracing("get_report_task", getReportTaskSchema, async ({ taskId }) => {
      if (tenant === null) return toolError("Sign in before checking a task.");
      const row = await loadTask(db, tenant.orgId, taskId);
      if (row === null) {
        return toolError("No task with that ID belongs to your company.");
      }
      const task = await taskView(db, row);
      const lines = [
        `Task ${task.taskId}: ${task.status}${
          task.statusMessage ? ` (${task.statusMessage})` : ""
        }.`,
      ];
      if (task.status === "completed" && task.result !== undefined) {
        const saved = (task.result as { summary?: SalesReportSummary }).summary;
        if (saved) {
          lines.push(
            `Published summary: revenue ${saved.totals.revenue}, ${saved.totals.orders} order(s), top product ${saved.topProducts[0]?.name ?? "n/a"}.`,
          );
        }
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: payloadFrom(task, row.year),
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "answer_report_task",
    {
      title: "Answer a sales report task",
      description:
        "Confirm or decline a report task that is waiting for input. The answer is accepted only from the same user and company that started the task, and only while that user is still a member. Confirm publishes the saved report; decline cancels the task and terminates its Workflow run.",
      inputSchema: answerReportTaskSchema,
      outputSchema: statusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    withToolTracing("answer_report_task", answerReportTaskSchema, async ({ taskId, confirm }) => {
      if (tenant === null) return toolError("Sign in before answering a task.");
      const answers = {
        "confirm-report": {
          action: confirm ? "accept" : "decline",
          content: { confirm },
        },
      };
      const result = await answerTask(db, tenant, deps, taskId, answers);
      if (!result.ok || result.task === null) {
        return toolError("No task with that ID is waiting for your input.");
      }
      const row = await loadTask(db, tenant.orgId, taskId);
      return {
        content: [
          {
            type: "text" as const,
            text: `Task ${taskId}: ${result.task.status}.`,
          },
        ],
        structuredContent: payloadFrom(result.task, row?.year ?? null),
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "cancel_report_task",
    {
      title: "Cancel a sales report task",
      description:
        "Cancel a report task and terminate the Workflow run behind it, so no report is published later. Only tasks that belong to the signed-in company can be cancelled.",
      inputSchema: cancelReportTaskSchema,
      outputSchema: statusSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    withToolTracing("cancel_report_task", cancelReportTaskSchema, async ({ taskId, reason }) => {
      if (tenant === null) return toolError("Sign in before cancelling a task.");
      const task = await cancelTask(
        db,
        tenant.orgId,
        taskId,
        reason ?? "Cancelled by the user.",
        deps,
      );
      if (task === null) {
        return toolError("No task with that ID belongs to your company.");
      }
      const row = await loadTask(db, tenant.orgId, taskId);
      return {
        content: [
          { type: "text" as const, text: `Task ${taskId} cancelled.` },
        ],
        structuredContent: payloadFrom(task, row?.year ?? null),
      };
    }, productionAdapter, () => tenant),
  );
}
