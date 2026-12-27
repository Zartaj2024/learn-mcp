import { WorkflowEntrypoint } from "cloudflare:workers";
import type {
  WorkflowEvent,
  WorkflowStep,
  WorkflowStepConfig,
} from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { confirmationFields } from "./confirmation";
import { forTenant, type Db, type QueryRow } from "./db";
import type { RouterEnv } from "./router";
import { tenantDb } from "./router";
import type { TenantContext } from "./types";

/**
 * Year-end sales report as a Cloudflare Workflow.
 *
 * A tool starts one run and returns its ID at once; the Workflow then reads the
 * year's orders, saves a report, waits for an admin's approval event and only
 * publishes after re-checking that the approver is still an admin and the
 * starter is still a member. Every write is an upsert keyed by the run ID, so a
 * retried step produces the same row instead of a duplicate.
 */

/** The tenant envelope plus the routing data captured when the run starts. */
export interface ReportParams {
  envelope: { orgId: string; userId: string; requestId: string };
  year: number;
  tier: "shared" | "dedicated";
  databaseBinding: string;
}

/** The Worker bindings the Workflow itself needs while it runs. */
export interface ReportWorkflowEnv extends RouterEnv {
  AUTH_DB: D1Database;
}

export interface SalesReportSummary {
  year: number;
  generatedAt: string;
  totals: {
    revenue: string;
    orders: number;
    customers: number;
    products: number;
  };
  byMonth: Array<{ month: string; orders: number; revenue: string }>;
  topProducts: Array<{
    productId: string;
    name: string;
    units: number;
    revenue: string;
  }>;
  topCustomers: Array<{
    customerId: string;
    name: string;
    orders: number;
    revenue: string;
  }>;
  pagesRead: number;
}

const PAGE_SIZE = 200;
const MAX_PAGES = 1000;
const APPROVAL_TIMEOUT = "7 days" as const;

const stepOptions = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
} as const satisfies WorkflowStepConfig;

export type MonthlyTotal = {
  month: string;
  orders: number;
  revenue: string;
};

export type ProductTotal = {
  productId: string;
  name: string;
  units: number;
  revenue: string;
};

export type CustomerTotal = {
  customerId: string;
  name: string;
  orders: number;
  revenue: string;
};

export interface PageRead {
  pagesRead: number;
  ordersRead: number;
}

function yearRange(year: number): { from: string; to: string } {
  return { from: `${year}-01-01`, to: `${year + 1}-01-01` };
}

/** Read a whole year of orders a page at a time. It only reads, so replay is safe. */
export async function readOrdersInPages(
  db: Db,
  orgId: string,
  year: number,
): Promise<PageRead> {
  const { from, to } = yearRange(year);
  return forTenant(db, orgId, async (tx) => {
    let pagesRead = 0;
    let ordersRead = 0;
    let cursorDate: string | null = null;
    let cursorId: string | null = null;

    while (pagesRead < MAX_PAGES) {
      const rows: Array<{ orderDate: string; orderId: string }> = await tx.query(
        `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS "orderDate",
                o.order_id AS "orderId"
         FROM sales.orders AS o
         WHERE o.org_id = $1
           AND o.order_date >= $2::date AND o.order_date < $3::date
           AND ($4::date IS NULL OR (o.order_date, o.order_id) > ($4::date, $5::text))
         ORDER BY o.order_date, o.order_id
         LIMIT $6`,
        [orgId, from, to, cursorDate, cursorId, PAGE_SIZE],
      );
      if (rows.length === 0) break;

      ordersRead += rows.length;
      pagesRead += 1;
      const last: { orderDate: string; orderId: string } | undefined =
        rows[rows.length - 1];
      if (last === undefined) break;
      cursorDate = String(last.orderDate);
      cursorId = String(last.orderId);
      if (rows.length < PAGE_SIZE) break;
    }

    return { pagesRead, ordersRead };
  });
}

async function readMonthlyTotals(
  db: Db,
  orgId: string,
  year: number,
): Promise<MonthlyTotal[]> {
  const { from, to } = yearRange(year);
  return forTenant(db, orgId, (tx) =>
    tx.query<MonthlyTotal>(
      `SELECT to_char(o.order_date, 'YYYY-MM') AS "month",
              count(DISTINCT o.order_id)::int AS "orders",
              coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "revenue"
       FROM sales.orders AS o
       JOIN sales.order_items AS i
         ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < $3::date
       GROUP BY 1
       ORDER BY 1`,
      [orgId, from, to],
    ),
  );
}

async function readTopProducts(
  db: Db,
  orgId: string,
  year: number,
): Promise<ProductTotal[]> {
  const { from, to } = yearRange(year);
  return forTenant(db, orgId, (tx) =>
    tx.query<ProductTotal>(
      `SELECT p.product_id AS "productId", p.name AS "name",
              sum(i.quantity)::int AS "units",
              coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "revenue"
       FROM sales.order_items AS i
       JOIN sales.orders AS o
         ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN sales.products AS p
         ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < $3::date
       GROUP BY p.product_id, p.name
       ORDER BY "revenue" DESC, p.name
       LIMIT 10`,
      [orgId, from, to],
    ),
  );
}

async function readTopCustomers(
  db: Db,
  orgId: string,
  year: number,
): Promise<CustomerTotal[]> {
  const { from, to } = yearRange(year);
  return forTenant(db, orgId, (tx) =>
    tx.query<CustomerTotal>(
      `SELECT c.customer_id AS "customerId", c.name AS "name",
              count(DISTINCT o.order_id)::int AS "orders",
              coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "revenue"
       FROM sales.orders AS o
       JOIN sales.customers AS c
         ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN sales.order_items AS i
         ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < $3::date
       GROUP BY c.customer_id, c.name
       ORDER BY "revenue" DESC, c.name
       LIMIT 10`,
      [orgId, from, to],
    ),
  );
}

async function readCounts(
  db: Db,
  orgId: string,
  year: number,
): Promise<{ customers: number; products: number }> {
  const { from, to } = yearRange(year);
  return forTenant(db, orgId, async (tx) => {
    const rows = await tx.query<{ customers: number; products: number }>(
      `SELECT count(DISTINCT o.customer_id)::int AS "customers",
              count(DISTINCT i.product_id)::int AS "products"
       FROM sales.orders AS o
       JOIN sales.order_items AS i
         ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < $3::date`,
      [orgId, from, to],
    );
    return {
      customers: Number(rows[0]?.customers ?? 0),
      products: Number(rows[0]?.products ?? 0),
    };
  });
}

function buildSummary(
  year: number,
  monthly: MonthlyTotal[],
  topProducts: ProductTotal[],
  topCustomers: CustomerTotal[],
  counts: { customers: number; products: number },
  pagesRead: number,
): SalesReportSummary {
  const byMonth = Array.from({ length: 12 }, (_, index) => {
    const month = `${year}-${String(index + 1).padStart(2, "0")}`;
    const found = monthly.find((row) => String(row.month) === month);
    return {
      month,
      orders: Number(found?.orders ?? 0),
      revenue: Number(found?.revenue ?? 0).toFixed(2),
    };
  });

  return {
    year,
    generatedAt: new Date().toISOString(),
    totals: {
      revenue: byMonth
        .reduce((sum, row) => sum + Number(row.revenue), 0)
        .toFixed(2),
      orders: byMonth.reduce((sum, row) => sum + row.orders, 0),
      customers: counts.customers,
      products: counts.products,
    },
    byMonth,
    topProducts: topProducts.map((row) => ({
      productId: String(row.productId),
      name: String(row.name),
      units: Number(row.units ?? 0),
      revenue: Number(row.revenue ?? 0).toFixed(2),
    })),
    topCustomers: topCustomers.map((row) => ({
      customerId: String(row.customerId),
      name: String(row.name),
      orders: Number(row.orders ?? 0),
      revenue: Number(row.revenue ?? 0).toFixed(2),
    })),
    pagesRead,
  };
}

interface ReportPatch {
  status: string;
  currentStep?: string | null;
  summary?: SalesReportSummary | null;
  approverId?: string | null;
  decidedAt?: string | null;
  refusalReason?: string | null;
  errorReason?: string | null;
  publishedAt?: string | null;
}

/** One upsert keyed by (org, run). Replaying any step rewrites the same row. */
async function writeReport(
  db: Db,
  orgId: string,
  runId: string,
  userId: string,
  year: number,
  patch: ReportPatch,
): Promise<void> {
  await forTenant(db, orgId, (tx) =>
    tx.query(
      `INSERT INTO sales.reports
         (org_id, run_id, user_id, year, status, current_step, summary, approver_id,
          decided_at, refusal_reason, error_reason, published_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::timestamptz,
               $10, $11, $12::timestamptz, now())
       ON CONFLICT (org_id, run_id) DO UPDATE SET
         status = EXCLUDED.status,
         current_step = EXCLUDED.current_step,
         summary = COALESCE(EXCLUDED.summary, sales.reports.summary),
         approver_id = COALESCE(EXCLUDED.approver_id, sales.reports.approver_id),
         decided_at = COALESCE(EXCLUDED.decided_at, sales.reports.decided_at),
         refusal_reason = EXCLUDED.refusal_reason,
         error_reason = EXCLUDED.error_reason,
         published_at = COALESCE(EXCLUDED.published_at, sales.reports.published_at),
         updated_at = now()`,
      [
        orgId,
        runId,
        userId,
        year,
        patch.status,
        patch.currentStep ?? null,
        patch.summary === undefined || patch.summary === null
          ? null
          : JSON.stringify(patch.summary),
        patch.approverId ?? null,
        patch.decidedAt ?? null,
        patch.refusalReason ?? null,
        patch.errorReason ?? null,
        patch.publishedAt ?? null,
      ],
    ),
  );
}

/** Record the step now being worked on, without resetting a finished run. */
async function markStep(
  db: Db,
  orgId: string,
  runId: string,
  userId: string,
  year: number,
  stepName: string,
): Promise<void> {
  await forTenant(db, orgId, (tx) =>
    tx.query(
      `INSERT INTO sales.reports
         (org_id, run_id, user_id, year, status, current_step)
       VALUES ($1, $2, $3, $4, 'running', $5)
       ON CONFLICT (org_id, run_id) DO UPDATE SET
         current_step = EXCLUDED.current_step,
         status = CASE
           WHEN sales.reports.status IN ('queued', 'running') THEN 'running'
           ELSE sales.reports.status
         END,
         updated_at = now()`,
      [orgId, runId, userId, year, stepName],
    ),
  );
}

/** Mark a fresh run as running without resetting a finished one on replay. */
async function markRunning(
  db: Db,
  orgId: string,
  runId: string,
  userId: string,
  year: number,
): Promise<void> {
  await forTenant(db, orgId, (tx) =>
    tx.query(
      `INSERT INTO sales.reports (org_id, run_id, user_id, year, status, current_step)
       VALUES ($1, $2, $3, $4, 'running', 'mark-running')
       ON CONFLICT (org_id, run_id) DO UPDATE SET
         status = CASE
           WHEN sales.reports.status IN ('published', 'refused', 'failed')
             THEN sales.reports.status
           ELSE 'running'
         END,
         current_step = CASE
           WHEN sales.reports.status IN ('published', 'refused', 'failed')
             THEN sales.reports.current_step
           ELSE 'mark-running'
         END,
         updated_at = now()`,
      [orgId, runId, userId, year],
    ),
  );
}

interface ReportRow extends QueryRow {
  runId: string;
  userId: string;
  year: number;
  status: string;
  currentStep: string | null;
  summary: SalesReportSummary | null;
  approverId: string | null;
  refusalReason: string | null;
  errorReason: string | null;
  publishedAt: string | null;
}

/** Read one report inside the caller's tenant transaction. */
export async function loadReport(
  db: Db,
  orgId: string,
  runId: string,
): Promise<ReportRow | null> {
  return forTenant(db, orgId, async (tx) => {
    const rows = await tx.query<ReportRow>(
      `SELECT run_id AS "runId", user_id AS "userId", year, status,
              current_step AS "currentStep", summary,
              approver_id AS "approverId", refusal_reason AS "refusalReason",
              error_reason AS "errorReason", published_at AS "publishedAt"
       FROM sales.reports
       WHERE org_id = $1 AND run_id = $2`,
      [orgId, runId],
    );
    return rows[0] ?? null;
  });
}

export async function memberRole(
  authDb: D1Database | undefined,
  orgId: string,
  userId: string,
): Promise<string | null> {
  if (!authDb) return null;
  const row = await authDb
    .prepare(
      `SELECT role FROM member
       WHERE organizationId = ? AND userId = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

/**
 * Authority at run time. Called after the approval event and again right before
 * publishing: the approver must still be an admin or owner of the company, and
 * the user who started the run must still be a member. A demotion or removal in
 * between stops the publish and records a clear reason.
 */
export async function checkReportAuthority(
  authDb: D1Database | undefined,
  orgId: string,
  starterUserId: string,
  approverUserId: string,
): Promise<{ allowed: boolean; reason: string }> {
  if (!authDb) {
    return { allowed: false, reason: "Authority could not be verified." };
  }
  if (!approverUserId) {
    return { allowed: false, reason: "The approval did not name an approver." };
  }

  const approverRole = await memberRole(authDb, orgId, approverUserId);
  if (approverRole === null) {
    return {
      allowed: false,
      reason: "The approver is no longer a member of this company.",
    };
  }
  if (approverRole !== "admin" && approverRole !== "owner") {
    return {
      allowed: false,
      reason: "The approver is no longer an admin of this company.",
    };
  }

  const starterRole = await memberRole(authDb, orgId, starterUserId);
  if (starterRole === null) {
    return {
      allowed: false,
      reason: "The user who started the report is no longer a member of this company.",
    };
  }

  return { allowed: true, reason: "" };
}

function isAdminRole(role: string): boolean {
  return role === "admin" || role === "owner";
}

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

function toolError(message: string) {
  return { content: textContent(message), isError: true as const };
}

const summarySchema = z.object({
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
});

/** Bindings the report tools need beyond the tenant database client. */
export interface ReportDependencies {
  workflow?: Workflow<ReportParams>;
  authDb?: D1Database;
}

const startSalesReportSchema = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Four-digit year to report on. Defaults to this year."),
});

const getReportStatusSchema = z.object({
  runId: z.string().min(1).max(200).describe("The run ID returned by start_sales_report."),
});

const approveReportSchema = z
  .object({
    runId: z.string().min(1).max(200).describe("The run ID returned by start_sales_report."),
  })
  .extend(confirmationFields);

export function registerReportTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  deps: ReportDependencies,
): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start a durable year-end sales report for the signed-in company and return a run ID immediately. The report is built in the background in ordered, retry-safe steps and then waits for an admin's approval. Use it, then call get_report_status to check on the run; do not wait for the whole report in one call.",
      inputSchema: startSalesReportSchema,
      outputSchema: z.object({
        runId: z.string(),
        year: z.number().int(),
        status: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("start_sales_report", startSalesReportSchema, async ({ year }) => {
      if (tenant === null) return toolError("Sign in before starting a report.");
      if (deps.workflow === undefined) {
        return toolError(
          "Durable reports are not configured; no report was started.",
        );
      }

      const reportYear = year ?? new Date().getUTCFullYear();
      const runId = `rpt-${crypto.randomUUID()}`;

      // Record the run before starting it, so a status call made immediately
      // after this tool finds it instead of guessing.
      await forTenant(db, tenant.orgId, (tx) =>
        tx.query(
          `INSERT INTO sales.reports (org_id, run_id, user_id, year, status)
           VALUES ($1, $2, $3, $4, 'queued')`,
          [tenant.orgId, runId, tenant.userId, reportYear],
        ),
      );

      try {
        await deps.workflow.create({
          id: runId,
          params: {
            envelope: {
              orgId: tenant.orgId,
              userId: tenant.userId,
              requestId: crypto.randomUUID(),
            },
            year: reportYear,
            tier: tenant.tier,
            databaseBinding: tenant.databaseBinding,
          },
        });
      } catch (error) {
        await writeReport(db, tenant.orgId, runId, tenant.userId, reportYear, {
          status: "failed",
          errorReason: error instanceof Error ? error.message : String(error),
        });
        return toolError(
          "Could not start the report run. Nothing was published; try again.",
        );
      }

      return {
        content: textContent(
          `Started report run ${runId} for ${reportYear}. It builds in the background and then waits for an admin's approval. Check it with get_report_status; an admin can approve it with approve_report.`,
        ),
        structuredContent: { runId, year: reportYear, status: "queued" },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Return the status of one year-end report run: queued, running, awaiting_approval, approved, published, refused or failed, with the finished summary once it exists. Only a run that belongs to the signed-in company is returned. Use it to check on a run started with start_sales_report.",
      inputSchema: getReportStatusSchema,
      outputSchema: z.object({
        runId: z.string(),
        year: z.number().int(),
        status: z.string(),
        currentStep: z.string().nullable(),
        summary: summarySchema.nullable(),
        refusalReason: z.string().nullable(),
        errorReason: z.string().nullable(),
        publishedAt: z.string().nullable(),
        canApprove: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withToolTracing("get_report_status", getReportStatusSchema, async ({ runId }) => {
      if (tenant === null) return toolError("Sign in before checking a report.");

      const report = await loadReport(db, tenant.orgId, runId);
      if (report === null) {
        // The same message covers a missing run and another company's run, so
        // the caller cannot probe which IDs exist.
        return toolError("No report run with that ID belongs to your company.");
      }

      const lines = [`Report run ${report.runId} (${report.year}): ${report.status}.`];
      if (report.currentStep !== null && report.status !== "published") {
        lines.push(`Current step: ${report.currentStep}.`);
      }
      if (report.status === "awaiting_approval") {
        lines.push(
          "It is waiting for an admin to approve it. An admin can call approve_report.",
        );
      }
      if (report.status === "refused" && report.refusalReason) {
        lines.push(`Refused: ${report.refusalReason}`);
      }
      if (report.status === "failed" && report.errorReason) {
        lines.push(
          `Failed: ${report.errorReason}. Start a new run to try again.`,
        );
      }
      if (report.summary !== null && report.status === "published") {
        const summary = report.summary;
        lines.push(
          `Published summary: revenue ${summary.totals.revenue}, ${summary.totals.orders} order(s), top product ${summary.topProducts[0]?.name ?? "n/a"}.`,
        );
      }

      return {
        content: textContent(lines.join("\n")),
        structuredContent: {
          runId: report.runId,
          year: report.year,
          status: report.status,
          currentStep: report.currentStep,
          summary: report.summary,
          refusalReason: report.refusalReason,
          errorReason: report.errorReason,
          publishedAt: report.publishedAt,
          canApprove:
            report.status === "awaiting_approval" && isAdminRole(tenant.role),
        },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a finished year-end report so its Workflow can re-check authority and publish it. Only an admin or owner of the signed-in company may approve, and only a run that belongs to that company. Use when an admin asks to approve a report.",
      inputSchema: approveReportSchema,
      outputSchema: z.object({
        runId: z.string(),
        approved: z.boolean(),
        status: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("approve_report", approveReportSchema, async ({ runId }) => {
      if (tenant === null) return toolError("Sign in before approving a report.");
      if (deps.workflow === undefined) {
        return toolError("Durable reports are not configured.");
      }
      if (!isAdminRole(tenant.role)) {
        return toolError(
          "Only an admin or owner of this company can approve a report.",
        );
      }
      if (deps.authDb !== undefined) {
        const role = await memberRole(deps.authDb, tenant.orgId, tenant.userId);
        if (role !== "admin" && role !== "owner") {
          return toolError(
            "Only an admin or owner of this company can approve a report.",
          );
        }
      }

      const report = await loadReport(db, tenant.orgId, runId);
      if (report === null) {
        return toolError("No report run with that ID belongs to your company.");
      }
      if (report.status === "published") {
        return {
          content: textContent(`Report run ${runId} is already published.`),
          structuredContent: {
            runId,
            approved: true,
            status: "published",
          },
        };
      }
      if (report.status !== "awaiting_approval" && report.status !== "approved") {
        return toolError(
          `Report run ${runId} is ${report.status}, so it is not waiting for approval.`,
        );
      }

      try {
        const instance = await deps.workflow.get(runId);
        await instance.sendEvent({
          type: "report-approved",
          payload: {
            userId: tenant.userId,
            at: new Date().toISOString(),
          },
        });
      } catch {
        return toolError(
          "Could not deliver the approval. The run may have finished or stopped; check get_report_status.",
        );
      }

      await forTenant(db, tenant.orgId, (tx) =>
        tx.query(
          `UPDATE sales.reports
           SET status = 'approved', current_step = 'publish-report',
               approver_id = $3, decided_at = now(), updated_at = now()
           WHERE org_id = $1 AND run_id = $2`,
          [tenant.orgId, runId, tenant.userId],
        ),
      );

      return {
        content: textContent(
          `Approved report run ${runId}. The workflow re-checks authority and publishes it.`,
        ),
        structuredContent: { runId, approved: true, status: "approved" },
      };
    }, productionAdapter, () => tenant),
  );
}

/**
 * The durable job itself. The run resumes from the last finished step after a
 * crash or redeploy, so every step is either a read or an upsert keyed by the
 * run ID.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<
  ReportWorkflowEnv,
  ReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<ReportParams>>,
    step: WorkflowStep,
  ): Promise<unknown> {
    const { envelope, year, tier, databaseBinding } = event.payload;
    const orgId = envelope.orgId;
    const runId = event.instanceId;
    const db = tenantDb(this.env, {
      orgId,
      userId: envelope.userId,
      role: "member",
      tier,
      databaseBinding,
    });

    await step.do("mark-running", stepOptions, async () => {
      await markRunning(db, orgId, runId, envelope.userId, year);
      return { runId };
    });

    try {
      const monthly = await step.do("read-monthly-totals", stepOptions, async () => {
        await markStep(db, orgId, runId, envelope.userId, year, "read-monthly-totals");
        return readMonthlyTotals(db, orgId, year);
      });
      const topProducts = await step.do("read-top-products", stepOptions, async () => {
        await markStep(db, orgId, runId, envelope.userId, year, "read-top-products");
        return readTopProducts(db, orgId, year);
      });
      const topCustomers = await step.do("read-top-customers", stepOptions, async () => {
        await markStep(db, orgId, runId, envelope.userId, year, "read-top-customers");
        return readTopCustomers(db, orgId, year);
      });
      const pages = await step.do("read-orders-in-pages", stepOptions, async () => {
        await markStep(db, orgId, runId, envelope.userId, year, "read-orders-in-pages");
        return readOrdersInPages(db, orgId, year);
      });

      const summary = await step.do("save-report", stepOptions, async () => {
        // The only write before approval. It is an upsert keyed by the run ID,
        // so a retry replaces the same row instead of adding a second report.
        const counts = await readCounts(db, orgId, year);
        const report = buildSummary(
          year,
          monthly,
          topProducts,
          topCustomers,
          counts,
          pages.pagesRead,
        );
        await writeReport(db, orgId, runId, envelope.userId, year, {
          status: "awaiting_approval",
          currentStep: "wait-for-approval",
          summary: report,
        });
        return report;
      });

      let approval: { userId: string; at: string };
      try {
        // The instance hibernates here with no CPU cost until the approval tool
        // sends this event or the timeout ends the wait.
        const got = await step.waitForEvent<{ userId: string; at: string }>(
          "wait-for-approval",
          { type: "report-approved", timeout: APPROVAL_TIMEOUT },
        );
        approval = {
          userId: String(got.payload.userId ?? ""),
          at: String(got.payload.at ?? ""),
        };
      } catch {
        await step.do("mark-approval-timeout", stepOptions, async () => {
          await writeReport(db, orgId, runId, envelope.userId, year, {
            status: "refused",
            currentStep: "approval-timeout",
            refusalReason:
              "No approval was received within 7 days, so the report was not published.",
          });
          return { refused: true };
        });
        return { runId, status: "refused" };
      }

      const gate = await step.do("recheck-authority", stepOptions, () =>
        checkReportAuthority(
          this.env.AUTH_DB,
          orgId,
          envelope.userId,
          approval.userId,
        ),
      );

      if (!gate.allowed) {
        await step.do("refuse-report", stepOptions, async () => {
          await writeReport(db, orgId, runId, envelope.userId, year, {
            status: "refused",
            currentStep: "recheck-authority",
            refusalReason: gate.reason,
            approverId: approval.userId,
          });
          return { refused: true };
        });
        return { runId, status: "refused", reason: gate.reason };
      }

      const outcome = await step.do("publish-report", stepOptions, async () => {
        // Re-check once more immediately before the consequential publish. The
        // approver may have been demoted after approving but before this step.
        const finalGate = await checkReportAuthority(
          this.env.AUTH_DB,
          orgId,
          envelope.userId,
          approval.userId,
        );
        if (!finalGate.allowed) {
          await writeReport(db, orgId, runId, envelope.userId, year, {
            status: "refused",
            currentStep: "publish-report",
            refusalReason: finalGate.reason,
            approverId: approval.userId,
          });
          return { published: false, reason: finalGate.reason };
        }

        const publishedAt = new Date().toISOString();
        await writeReport(db, orgId, runId, envelope.userId, year, {
          status: "published",
          currentStep: "published",
          summary,
          approverId: approval.userId,
          decidedAt: approval.at || publishedAt,
          publishedAt,
        });
        return { published: true, reason: "" };
      });

      return {
        runId,
        status: outcome.published ? "published" : "refused",
        reason: outcome.reason,
      };
    } catch (error) {
      // A step exhausted its retries. Record a plain reason for the status tool
      // (never a stack trace), then let the run end as errored.
      await step
        .do("mark-failed", stepOptions, async () => {
          await writeReport(db, orgId, runId, envelope.userId, year, {
            status: "failed",
            currentStep: "failed",
            errorReason: error instanceof Error ? error.message : String(error),
          });
          return { failed: true };
        })
        .catch(() => undefined);
      throw error;
    }
  }
}
