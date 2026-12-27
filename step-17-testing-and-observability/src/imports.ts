import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { withToolTracing, productionAdapter } from "./tracing";
import { confirmationFields } from "./confirmation";
import { forTenant, type Db } from "./db";
import type { TenantContext } from "./types";

/** Bulk order import over Cloudflare Queues. */

export const BATCH_SIZE = 50;
export const MAX_ROWS = 5000;
export const MAX_CSV_BYTES = 512 * 1024; // 512 KB keeps tool calls small
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-17-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-17-order-imports-dlq";

export const REQUIRED_COLUMNS = [
  "customer_id",
  "order_date",
  "product_id",
  "quantity",
] as const;

/** One tenant envelope carried on every queue message. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface ImportMessage {
  envelope: TenantEnvelope;
  import_id: string;
  /** CSV data rows (header removed); each row maps column -> raw string. */
  rows: Array<{ row_number: number; raw: Record<string, string> }>;
}

/** Minimal CSV reader with quoted field support. */
export function parseCsv(text: string): { header: string[]; rows: string[][] } {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  let i = 0;

  while (i < lines.length) {
    const ch = lines[i];
    if (inQuotes) {
      if (ch === '"') {
        if (lines[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"') { inQuotes = true; i += 1; continue; }
    if (ch === ",") { row.push(field); field = ""; i += 1; continue; }
    if (ch === "\n") { row.push(field); field = ""; rows.push(row); row = []; i += 1; continue; }
    field += ch; i += 1;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }

  // Drop trailing empty line
  while (rows.length > 0 && rows.at(-1)?.every((c) => c.trim() === "")) rows.pop();

  if (rows.length === 0) return { header: [], rows: [] };
  const header = rows[0].map((h) => h.trim());
  return { header, rows: rows.slice(1) };
}

export interface ProducerResult {
  import_id: string;
  total_rows: number;
  batches_sent: number;
}

const isoDate = /^\d{4}-\d{2}-\d{2}$/;

function validDate(s: string): boolean {
  if (!isoDate.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function validateCsv(csvText: string): { header: string[]; dataRows: Array<Record<string, string>> } {
  if (typeof csvText !== "string" || csvText.trim() === "") {
    throw new Error("CSV is empty.");
  }
  const byteLength = new TextEncoder().encode(csvText).length;
  if (byteLength > MAX_CSV_BYTES) {
    throw new Error(`CSV is too large (${byteLength} bytes; limit ${MAX_CSV_BYTES}).`);
  }
  const { header, rows } = parseCsv(csvText);
  const headerLower = header.map((h) => h.toLowerCase().trim());
  for (const col of REQUIRED_COLUMNS) {
    if (!headerLower.includes(col)) {
      throw new Error(`CSV header must include "${col}". Required columns: ${REQUIRED_COLUMNS.join(", ")}. Found: ${header.join(", ") || "(none)"}.`);
    }
  }
  if (rows.length === 0) throw new Error("CSV has a header but no data rows.");
  if (rows.length > MAX_ROWS) throw new Error(`Too many rows (${rows.length}; limit ${MAX_ROWS}).`);

  const dataRows = rows.map((cells) => {
    const rec: Record<string, string> = {};
    header.forEach((h, idx) => { rec[h] = cells[idx] ?? ""; });
    // Keep only required columns, matching header names case-insensitively.
    const valueFor = (name: string): string => {
      const key = Object.keys(rec).find((k) => k.toLowerCase().trim() === name);
      return key === undefined ? "" : rec[key];
    };
    return {
      customer_id: valueFor("customer_id"),
      order_date: valueFor("order_date"),
      product_id: valueFor("product_id"),
      quantity: valueFor("quantity"),
    };
  });
  return { header, dataRows };
}

async function checkImportPermission(authDb: D1Database | undefined, orgId: string, userId: string): Promise<boolean> {
  if (!authDb) return false; // fail closed: runtime authority must be verified
  const row = await authDb
    .prepare(`SELECT id FROM member WHERE organizationId = ? AND userId = ? AND role IN ('admin','member','owner') LIMIT 1`)
    .bind(orgId, userId)
    .first();
  return row !== null;
}

export interface RegisterImportDeps {
  /** ORDER_IMPORTS queue producer binding. */
  orderImports?: Queue;
  /** D1 auth DB for permission re-checks (optional in tests). */
  authDb?: D1Database;
}

export function registerImportTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  deps: RegisterImportDeps,
): void {
  const bulkImportOrdersSchema = z
    .object({
      csv: z.string().min(1).max(MAX_CSV_BYTES).describe("CSV text including header row."),
    })
    .extend(confirmationFields);

  const getImportStatusSchema = z.object({
    import_id: z.string().min(1).max(200).optional().describe("Omit to list your recent imports."),
  });

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders",
      description:
        "Import many orders from CSV in the background. CSV header must include customer_id,order_date,product_id,quantity. Checks header + size, records a new import for the signed-in company, splits rows into batches of 50, and returns an import ID immediately. Use for large imports; chat keeps answering.",
      inputSchema: bulkImportOrdersSchema,
      outputSchema: z.object({
        import_id: z.string(),
        total_rows: z.number().int().nonnegative(),
        batches_sent: z.number().int().nonnegative(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("bulk_import_orders", bulkImportOrdersSchema, async ({ csv }) => {
      if (tenant === null) {
        return { content: [{ type: "text", text: "Sign in before importing." }], isError: true };
      }
      if (deps.orderImports === undefined) {
        return { content: [{ type: "text", text: "Background imports are not configured; no import was started." }], isError: true };
      }

      // Permission re-check at consequential time
      const permitted = await checkImportPermission(deps.authDb, tenant.orgId, tenant.userId);
      if (!permitted) {
        return { content: [{ type: "text", text: "You are no longer a member allowed to import orders." }], isError: true };
      }

      let parsed;
      try { parsed = validateCsv(csv); } catch (e) {
        return { content: [{ type: "text", text: e instanceof Error ? e.message : "Invalid CSV." }], isError: true };
      }

      const importId = `IMP-${crypto.randomUUID()}`;
      const totalRows = parsed.dataRows.length;

      await forTenant(db, tenant.orgId, async (tx) => {
        await tx.query(
          `INSERT INTO sales.imports (org_id, import_id, user_id, status, total_rows)
           VALUES ($1, $2, $3, 'processing', $4)`,
          [tenant.orgId, importId, tenant.userId, totalRows],
        );
        for (let i = 0; i < totalRows; i++) {
          await tx.query(
            `INSERT INTO sales.import_rows (org_id, import_id, row_number, status)
             VALUES ($1, $2, $3, 'pending')`,
            [tenant.orgId, importId, i + 1],
          );
        }
      });

      // Split rows into batches of 50
      const envelope: TenantEnvelope = {
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: crypto.randomUUID(),
      };
      const batches: ImportMessage[] = [];
      for (let i = 0; i < totalRows; i += BATCH_SIZE) {
        const slice = parsed.dataRows.slice(i, i + BATCH_SIZE);
        batches.push({
          envelope,
          import_id: importId,
          rows: slice.map((raw, j) => ({ row_number: i + j + 1, raw })),
        });
      }

      await sendBatchChunks(deps.orderImports, batches.map((msg) => ({ body: msg })));

      return {
        content: [{ type: "text", text: `Started import ${importId}: ${totalRows} row(s) in ${batches.length} batch(es). Check status with get_import_status.` }],
        structuredContent: { import_id: importId, total_rows: totalRows, batches_sent: batches.length },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Return rows done, rows failed with reasons, and whether an import is finished. Only the caller's own imports. Summarize failures if there are many.",
      inputSchema: getImportStatusSchema,
      outputSchema: z.object({
        imports: z.array(z.object({
          import_id: z.string(),
          status: z.string(),
          total_rows: z.number(),
          rows_done: z.number(),
          rows_failed: z.number(),
          rows_pending: z.number(),
          finished: z.boolean(),
          failed_rows: z.array(z.object({ row_number: z.number(), reason: z.string() })),
          failed_rows_omitted: z.number(),
        })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolTracing("get_import_status", getImportStatusSchema, async ({ import_id }) => {
      if (tenant === null) {
        return { content: [{ type: "text", text: "Sign in before checking imports." }], isError: true };
      }
      const result = await forTenant(db, tenant.orgId, async (tx) => {
        const conds = ["i.org_id = $1", "i.user_id = $2"];
        const params: unknown[] = [tenant.orgId, tenant.userId];
        if (import_id) { conds.push("i.import_id = $3"); params.push(import_id); }
        const imports = await tx.query<{ import_id: string; status: string; total_rows: number; rows_done: number; rows_failed: number }>(
          `SELECT import_id, status, total_rows, rows_done, rows_failed FROM sales.imports i WHERE ${conds.join(" AND ")} ORDER BY i.created_at DESC LIMIT 20`,
          params,
        );

        const out = [];
        for (const imp of imports) {
          const failed = await tx.query<{ row_number: number; reason: string }>(
            `SELECT row_number, coalesce(reason,'') AS reason FROM sales.import_rows
             WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_number LIMIT 50`,
            [tenant.orgId, imp.import_id],
          );
          const pendingRows = await tx.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM sales.import_rows WHERE org_id=$1 AND import_id=$2 AND status='pending'`,
            [tenant.orgId, imp.import_id],
          );
          const rowsPending = pendingRows[0]?.n ?? 0;
          const rowsFailed = Number(imp.rows_failed);
          out.push({
            import_id: String(imp.import_id),
            status: String(imp.status),
            total_rows: Number(imp.total_rows),
            rows_done: Number(imp.rows_done),
            rows_failed: rowsFailed,
            rows_pending: rowsPending,
            finished: String(imp.status) === "finished" || (rowsPending === 0 && String(imp.status) !== "processing"),
            failed_rows: failed.slice(0, 50).map((f) => ({ row_number: Number(f.row_number), reason: String(f.reason ?? "") })),
            failed_rows_omitted: Math.max(0, rowsFailed - failed.length),
          });
        }
        return out;
      });

      const lines = result.flatMap((i) => [
        `${i.import_id}: ${i.rows_done} done, ${i.rows_failed} failed, ${i.rows_pending} pending${i.finished ? " (finished)" : ""}`,
        ...i.failed_rows.map((f) => `  row ${f.row_number}: ${f.reason}`),
        ...(i.failed_rows_omitted > 0 ? [`  ...${i.failed_rows_omitted} more failed row(s); see failed_rows_omitted / query a narrower import.`] : []),
      ]);
      return { content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No imports." }], structuredContent: { imports: result } };
    }, productionAdapter, () => tenant),
  );
}

/** Recompute per-import counters and finished status. */
async function recomputeImportStatus(tx: Db, orgId: string, importId: string): Promise<void> {
  await tx.query(
    `UPDATE sales.imports AS i SET
       rows_done = (SELECT count(*)::int FROM sales.import_rows r WHERE r.org_id=i.org_id AND r.import_id=i.import_id AND r.status='done'),
       rows_failed = (SELECT count(*)::int FROM sales.import_rows r WHERE r.org_id=i.org_id AND r.import_id=i.import_id AND r.status='failed'),
       status = CASE
         WHEN i.status = 'refused' THEN 'refused'
         WHEN (SELECT count(*) FROM sales.import_rows r WHERE r.org_id=i.org_id AND r.import_id=i.import_id AND r.status='pending') = 0 THEN 'finished'
         ELSE 'processing'
       END,
       updated_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [orgId, importId],
  );
}

async function markRowFailed(tx: Db, orgId: string, importId: string, rowNumber: number, reason: string): Promise<void> {
  await tx.query(
    `INSERT INTO sales.import_rows (org_id, import_id, row_number, status, reason, updated_at)
     VALUES ($1,$2,$3,'failed',$4,now())
     ON CONFLICT (org_id, import_id, row_number)
     DO UPDATE SET status='failed', reason=$4, updated_at=now()
     WHERE sales.import_rows.status = 'pending'`,
    [orgId, importId, rowNumber, reason.slice(0, 500)],
  );
}

async function markRowDone(tx: Db, orgId: string, importId: string, rowNumber: number, orderId: string): Promise<void> {
  await tx.query(
    `UPDATE sales.import_rows SET status='done', order_id=$4, updated_at=now()
     WHERE org_id=$1 AND import_id=$2 AND row_number=$3 AND status='pending'`,
    [orgId, importId, rowNumber, orderId],
  );
}

interface ImportContext {
  tenant: TenantContext;
  db: Db;
  authDb?: D1Database;
}

class RowRejected extends Error {}

function orderIdFor(importId: string, rowNumber: number): string {
  return `ORD-imp-${importId}-${rowNumber}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 200);
}

const QUEUE_MESSAGE_SAFE_BYTES = 120 * 1024;
const SEND_BATCH_SAFE_BYTES = 240 * 1024;

async function sendBatchChunks(orderImports: Queue, messages: Array<{ body: ImportMessage }>): Promise<void> {
  const encoder = new TextEncoder();
  let chunk: Array<{ body: ImportMessage }> = [];
  let chunkBytes = 0;

  for (const message of messages) {
    const messageBytes = encoder.encode(JSON.stringify(message)).length;
    if (messageBytes > QUEUE_MESSAGE_SAFE_BYTES) {
      throw new Error(`A 50-row batch exceeds the safe queue message size (${messageBytes} bytes; limit ${QUEUE_MESSAGE_SAFE_BYTES}).`);
    }
    if (chunk.length > 0 && (chunk.length >= 100 || chunkBytes + messageBytes > SEND_BATCH_SAFE_BYTES)) {
      await orderImports.sendBatch(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push(message);
    chunkBytes += messageBytes;
  }
  if (chunk.length > 0) await orderImports.sendBatch(chunk);
}

/** Process one queued batch. Validates rows; idempotent on (import_id,row_number). */
export async function processImportMessage(msg: ImportMessage, ctx: ImportContext): Promise<void> {
  const { orgId, userId } = msg.envelope;
  const importId = msg.import_id;
  if (!orgId || !userId || !importId) return; // invalid envelope; don't retry poison

  // Check import belongs to this company and user.
  const imp = await forTenant(ctx.db, orgId, async (tx) =>
    tx.query<{ user_id: string; status: string }>(
      `SELECT user_id, status FROM sales.imports WHERE org_id=$1 AND import_id=$2`,
      [orgId, importId],
    ),
  );
  const record = imp[0];
  if (!record) return; // can't progress; don't loop retry
  if (record.status === "refused" || record.status === "finished") return;

  async function refuse(reason: string): Promise<void> {
    const refusedReason = reason.slice(0, 500);
    await forTenant(ctx.db, orgId, async (tx) => {
      await tx.query(`UPDATE sales.imports SET status='refused', refused_reason=$3, updated_at=now() WHERE org_id=$1 AND import_id=$2`, [orgId, importId, refusedReason]);
      await tx.query(`UPDATE sales.import_rows SET status='failed', reason=$3, updated_at=now() WHERE org_id=$1 AND import_id=$2 AND status='pending'`, [orgId, importId, `import refused: ${refusedReason}`.slice(0, 500)]);
      await recomputeImportStatus(tx, orgId, importId);
    });
  }

  // import belongs to org because query filtered org_id; check user matches
  if (String(record.user_id) !== userId) { await refuse("user mismatch"); return; }

  // Re-check permission right before consequential work
  if (!(await checkImportPermission(ctx.authDb, orgId, userId))) { await refuse("user not permitted to import orders"); return; }

  for (const row of msg.rows) {
    const n = row.row_number;
    if (!Number.isInteger(n) || n < 1) continue; // invalid poison cannot name a pending row
    // skip if not pending (idempotent retry)
    const current = await forTenant(ctx.db, orgId, async (tx) =>
      tx.query<{ status: string }>(`SELECT status FROM sales.import_rows WHERE org_id=$1 AND import_id=$2 AND row_number=$3`, [orgId, importId, n]),
    );
    if (current[0]?.status !== "pending") continue;

    const raw = (row.raw ?? {}) as Record<string, string>;
    const customerId = String(raw.customer_id ?? "").trim();
    const orderDate = String(raw.order_date ?? "").trim();
    const productId = String(raw.product_id ?? "").trim();
    const quantityRaw = String(raw.quantity ?? "").trim();
    const quantity = Number(quantityRaw);

    let validationError: string | null = null;
    if (!customerId) validationError = "customer_id is required.";
    else if (!productId) validationError = "product_id is required.";
    else if (!orderDate || !validDate(orderDate)) validationError = "order_date must be a real date in YYYY-MM-DD form.";
    else if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) validationError = "quantity must be an integer between 1 and 1000.";

    if (validationError) {
      await forTenant(ctx.db, orgId, async (tx) => { await markRowFailed(tx, orgId, importId, n, validationError!); });
      await forTenant(ctx.db, orgId, async (tx) => { await recomputeImportStatus(tx, orgId, importId); });
      continue; // no retry: bad row
    }

    // Check authority again immediately before this consequential insertion.
    if (!(await checkImportPermission(ctx.authDb, orgId, userId))) { await refuse("user not permitted to import orders"); return; }

    const orderId = orderIdFor(importId, n);
    // Attempt insert inside tenant transaction. RLS applies.
    try {
      await forTenant(ctx.db, orgId, async (tx) => {
        // Customer check
        const customer = await tx.query(`SELECT customer_id FROM sales.customers WHERE org_id=$1 AND customer_id=$2`, [orgId, customerId]);
        if (customer.length === 0) throw new RowRejected("customer not found.");

        const product = await tx.query<{ catalog_price: string }>(`SELECT catalog_price FROM sales.products WHERE org_id=$1 AND product_id=$2 FOR SHARE`, [orgId, productId]);
        if (product.length === 0) throw new RowRejected("product not found.");

        // Idempotency: don't create duplicate order. Concurrent retries wait,
        // then find the committed row instead of inserting it twice.
        const inserted = await tx.query(
          `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (org_id, order_id) DO NOTHING
           RETURNING order_id`,
          [orgId, orderId, customerId, orderDate],
        );
        if (inserted.length > 0) {
          await tx.query(
            `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1,$2,1,$3,$4,$5)`,
            [orgId, orderId, productId, quantity, product[0].catalog_price],
          );
        }
        await markRowDone(tx, orgId, importId, n, orderId);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Row-level validation errors (not found, etc.) -> mark failed, no retry.
      if (error instanceof RowRejected || /not found|required|invalid|check constraint|foreign key|duplicate|already exists/i.test(message)) {
        await forTenant(ctx.db, orgId, async (tx) => { await markRowFailed(tx, orgId, importId, n, message); });
      } else {
        // Transient error: rethrow to retry message. Leave row pending.
        throw error;
      }
    }

    await forTenant(ctx.db, orgId, async (tx) => { await recomputeImportStatus(tx, orgId, importId); });
  }

  // A concurrent message may have failed to find a pending row because this
  // message completed it; recompute once at the end for a consistent status.
  await forTenant(ctx.db, orgId, async (tx) => { await recomputeImportStatus(tx, orgId, importId); });
}

/** Dead-letter consumer: mark rows failed; finish import instead of hanging. */
export async function processDlqMessage(msg: ImportMessage, ctx: ImportContext): Promise<void> {
  const { orgId, userId } = msg.envelope;
  const importId = msg.import_id;
  if (!orgId || !userId || !importId) return;

  await forTenant(ctx.db, orgId, async (tx) => {
    // Scope by company and verify this dead letter cannot touch another
    // company's import or another user's import.
    const imports = await tx.query<{ user_id: string }>(
      `SELECT user_id FROM sales.imports WHERE org_id=$1 AND import_id=$2`,
      [orgId, importId],
    );
    if (imports.length === 0 || String(imports[0].user_id) !== userId) return;

    for (const row of msg.rows) {
      if (!Number.isInteger(row.row_number) || row.row_number < 1) continue;
      await tx.query(
        `UPDATE sales.import_rows SET status='failed', reason='retries exhausted; message sent to dead-letter queue', updated_at=now()
         WHERE org_id=$1 AND import_id=$2 AND row_number=$3 AND status='pending'`,
        [orgId, importId, row.row_number],
      );
    }
    await recomputeImportStatus(tx, orgId, importId);
  });
}
