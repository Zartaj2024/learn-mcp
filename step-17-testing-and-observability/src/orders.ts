import {
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { withToolTracing, productionAdapter } from "./tracing";
import { z } from "zod";
import { forTenant, type Db, type QueryRow } from "./db";
import type { TenantContext } from "./types";
import { WIDGET_URIS } from "./widget-uris";
import {
  enqueueEvents,
  orderCreatedData,
  writeEvent,
  writeThresholdEvent,
  type EventEnvelope,
} from "./events";
import {
  confirmationFields,
  confirmationPrompt,
  confirmationRefusal,
  mintConfirmation,
  verifyConfirmation,
} from "./confirmation";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date in YYYY-MM-DD form.");

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

const orderItemSchema = z.object({
  productId: z.string().min(1).max(100),
  quantity: z.number().int().min(1).max(1000),
});

const listOrdersSchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  customerId: z.string().min(1).max(100).optional(),
  productId: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(500).optional(),
});

const summarySchema = z.object({
  by: z.enum(["month", "product", "customer"]),
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.number().int().min(1).max(25).optional(),
});

const createOrderSchema = z
  .object({
    customerId: z.string().min(1).max(100),
    orderDate: isoDate,
    items: z.array(orderItemSchema).min(1).max(50),
  })
  .strict()
  .extend(confirmationFields);

const showOrderFormSchema = z.object({});

export class NotFoundError extends Error {}
export class ValidationError extends Error {}

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

function toolError(message: string) {
  return { content: textContent(message), isError: true as const };
}

function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(`${orderDate}|${orderId}`)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeCursor(cursor: string): { date: string; id: string } | null {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const [date, id] = atob(padded).split("|");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || !id) return null;
    return { date, id };
  } catch {
    return null;
  }
}

const listOrdersSql = `
  SELECT o.order_id AS "orderId",
         to_char(o.order_date, 'YYYY-MM-DD') AS "orderDate",
         c.name AS "customer",
         count(i.line_no)::int AS "lines",
         coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "total"
  FROM sales.orders AS o
  JOIN sales.customers AS c
    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  LEFT JOIN sales.order_items AS i
    ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR o.customer_id = $4)
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1 FROM sales.order_items AS f
      WHERE f.org_id = o.org_id AND f.order_id = o.order_id
        AND f.product_id = $5
    ))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
  GROUP BY o.order_id, o.order_date, c.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8
`;

const summarySqlBy = {
  month: `
    SELECT to_char(o.order_date, 'YYYY-MM') AS "bucket",
           count(DISTINCT o.order_id)::int AS "orders",
           coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "revenue"
    FROM sales.orders AS o
    JOIN sales.order_items AS i
      ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY 1
    ORDER BY 1
  `,
  product: `
    SELECT p.name AS "bucket",
           sum(i.quantity)::int AS "units",
           coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "revenue"
    FROM sales.order_items AS i
    JOIN sales.orders AS o
      ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN sales.products AS p
      ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY p.name
    ORDER BY revenue DESC, "bucket"
    LIMIT $4
  `,
  customer: `
    SELECT c.name AS "bucket",
           count(DISTINCT o.order_id)::int AS "orders",
           coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12, 2) AS "revenue"
    FROM sales.orders AS o
    JOIN sales.customers AS c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN sales.order_items AS i
      ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY c.name
    ORDER BY revenue DESC, "bucket"
    LIMIT $4
  `,
} as const;

type SummaryBy = keyof typeof summarySqlBy;

export interface ListOrdersInput {
  from?: string;
  to?: string;
  customerId?: string;
  productId?: string;
  limit?: number;
  cursor?: string;
}

export async function listOrders(
  db: Db,
  orgId: string,
  input: ListOrdersInput,
): Promise<{
  orders: QueryRow[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const limit = input.limit ?? 20;
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  if (input.cursor && cursor === null) {
    throw new ValidationError(
      "That cursor is not valid. Omit it to start from the newest order.",
    );
  }

  return forTenant(db, orgId, async (tx) => {
    const rows = await tx.query(listOrdersSql, [
      orgId,
      input.from ?? null,
      input.to ?? null,
      input.customerId ?? null,
      input.productId ?? null,
      cursor?.date ?? null,
      cursor?.id ?? null,
      limit + 1,
    ]);

    const hasMore = rows.length > limit;
    const orders = rows.slice(0, limit);
    const last = orders.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeCursor(String(last.orderDate), String(last.orderId))
        : null;

    return { orders, nextCursor, hasMore };
  });
}

export async function getSalesSummary(
  db: Db,
  orgId: string,
  input: { by: SummaryBy; from?: string; to?: string; limit?: number },
): Promise<{
  by: SummaryBy;
  rows: QueryRow[];
  rowCount: number;
  totals: { revenue: string; orders: number };
}> {
  const limit = input.limit ?? 10;

  return forTenant(db, orgId, async (tx) => {
    const params =
      input.by === "month"
        ? [orgId, input.from ?? null, input.to ?? null]
        : [orgId, input.from ?? null, input.to ?? null, limit];
    const rows = await tx.query(summarySqlBy[input.by], params);

    const revenue = rows.reduce(
      (total, row) => total + Number(row.revenue ?? 0),
      0,
    );
    const orders = rows.reduce(
      (total, row) => total + Number(row.orders ?? 0),
      0,
    );

    return {
      by: input.by,
      rows,
      rowCount: rows.length,
      totals: { revenue: revenue.toFixed(2), orders },
    };
  });
}

export interface OrderFormOptions {
  customers: Array<{ customerId: string; name: string }>;
  products: Array<{ productId: string; name: string; catalogPrice: string }>;
  /** YYYY-MM-DD, so the form opens on a sensible day. */
  today: string;
}

/**
 * The form's choices, read inside the caller's tenant transaction. Only the
 * signed-in company's customers and products come back, and the form's submit
 * still goes through `create_order`, which re-checks everything.
 */
export async function orderFormOptions(
  db: Db,
  orgId: string,
): Promise<OrderFormOptions> {
  return forTenant(db, orgId, async (tx) => {
    const customers = await tx.query<{
      customerId: string;
      name: string;
    }>(
      `SELECT customer_id AS "customerId", name
       FROM sales.customers
       WHERE org_id = $1
       ORDER BY name
       LIMIT 200`,
      [orgId],
    );
    const products = await tx.query<{
      productId: string;
      name: string;
      catalogPrice: string;
    }>(
      `SELECT product_id AS "productId", name,
              catalog_price::numeric(12, 2) AS "catalogPrice"
       FROM sales.products
       WHERE org_id = $1
       ORDER BY name
       LIMIT 200`,
      [orgId],
    );

    return {
      customers: customers.map((row) => ({
        customerId: String(row.customerId),
        name: String(row.name),
      })),
      products: products.map((row) => ({
        productId: String(row.productId),
        name: String(row.name),
        catalogPrice: String(row.catalogPrice),
      })),
      today: new Date().toISOString().slice(0, 10),
    };
  });
}

export async function createOrder(
  db: Db,
  orgId: string,
  input: {
    customerId: string;
    orderDate: string;
    items: Array<{ productId: string; quantity: number }>;
  },
  envelope?: EventEnvelope,
): Promise<{
  orderId: string;
  orderDate: string;
  customerId: string;
  lines: Array<{ productId: string; quantity: number; unitPrice: string }>;
  total: string;
}> {
  const productIds = input.items.map((item) => item.productId);
  if (new Set(productIds).size !== productIds.length) {
    throw new ValidationError("Each product can appear only once in an order.");
  }

  return forTenant(db, orgId, async (tx) => {
    const customer = await tx.query(
      `SELECT customer_id, name FROM sales.customers
       WHERE org_id = $1 AND customer_id = $2`,
      [orgId, input.customerId],
    );
    if (customer.length === 0) {
      // The same message is used for a missing customer and a missing product,
      // so the caller cannot probe another company's data.
      throw new NotFoundError("Customer or product not found.");
    }

    const lines: Array<{
      productId: string;
      quantity: number;
      unitPrice: string;
    }> = [];

    for (const item of input.items) {
      const product = await tx.query(
        `SELECT catalog_price FROM sales.products
         WHERE org_id = $1 AND product_id = $2
         FOR SHARE`,
        [orgId, item.productId],
      );
      if (product.length === 0) {
        throw new NotFoundError("Customer or product not found.");
      }
      lines.push({
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: String(product[0].catalog_price),
      });
    }

    const orderId = `ORD-${crypto.randomUUID()}`;
    await tx.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, $4)`,
      [orgId, orderId, input.customerId, input.orderDate],
    );

    for (const [index, line] of lines.entries()) {
      await tx.query(
        `INSERT INTO sales.order_items
           (org_id, order_id, line_no, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          orgId,
          orderId,
          index + 1,
          line.productId,
          line.quantity,
          line.unitPrice,
        ],
      );
    }

    const total = lines.reduce(
      (sum, line) => sum + Number(line.unitPrice) * line.quantity,
      0,
    );
    const totalText = total.toFixed(2);

    // Outbox writes share this transaction. A rollback removes both the order
    // and its events; a committed order always leaves durable event rows.
    const actor: EventEnvelope = envelope ?? {
      orgId,
      userId: "system",
      requestId: "order-write",
    };
    await writeEvent(
      tx,
      orgId,
      "order.created",
      orderCreatedData(orderId, totalText, String(customer[0]?.name ?? "Customer")),
      actor,
    );
    await writeThresholdEvent(tx, orgId, input.orderDate, actor);

    return {
      orderId,
      orderDate: input.orderDate,
      customerId: input.customerId,
      lines,
      total: totalText,
    };
  });
}

/** Register list, summary and write tools next to the step 5 read tools. */
export function registerProductionTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  events?: Queue,
  requestStateSecret?: string,
): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show the signed-in company's orders in an interactive table, newest first, with a Load more button. Use when the user asks to see, browse or list orders, or asks what a customer or product ordered. Filter by date range, customer or product. Returns a small page with totals and also repeats the rows as text, so hosts without MCP Apps still get the data.",
      inputSchema: listOrdersSchema,
      outputSchema: z.object({
        orders: rowsSchema,
        nextCursor: z.string().nullable(),
        hasMore: z.boolean(),
      }),
      annotations: readOnlyAnnotations,
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    withToolTracing("list_orders", listOrdersSchema, async (input) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      try {
        const result = await listOrders(db, tenant.orgId, input);
        const first = result.orders[0];
        const last = result.orders.at(-1);
        // Every client receives the text content, but not every client passes
        // structuredContent to the model. Put the rows and the cursor in both.
        const lines = result.orders.map((order) =>
          [
            String(order.orderId),
            String(order.orderDate),
            String(order.customer),
            `${String(order.lines)} line(s)`,
            String(order.total),
          ].join(" | "),
        );
        return {
          content: textContent(
            result.orders.length === 0
              ? "No orders matched those filters."
              : [
                  `${result.orders.length} order(s)${
                    first && last
                      ? ` from ${String(first.orderDate)} back to ${String(last.orderDate)}`
                      : ""
                  }.`,
                  ...lines,
                  result.hasMore
                    ? `More pages are available. Pass nextCursor: ${result.nextCursor}`
                    : "No more pages.",
                ].join("\n"),
          ),
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof ValidationError) return toolError(error.message);
        return toolError("Could not read orders. Sign in and try again.");
      }
    }, productionAdapter, () => tenant),
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Show the signed-in company's sales as an interactive revenue chart, grouped by month, product or customer, with optional date filters. Use when the user asks about revenue, sales trends, top products, best customers or how sales compare. Returns the same summary as text for hosts without MCP Apps.",
      inputSchema: summarySchema,
      outputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
        rows: rowsSchema,
        rowCount: z.number().int().nonnegative(),
        totals: z.object({
          revenue: z.string(),
          orders: z.number().int().nonnegative(),
        }),
      }),
      annotations: readOnlyAnnotations,
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    withToolTracing("get_sales_summary", summarySchema, async (input) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      try {
        const result = await getSalesSummary(db, tenant.orgId, input);
        return {
          content: textContent(
            `Sales by ${input.by}: ${result.rowCount} row(s), total revenue ${result.totals.revenue}.\n${result.rows
              .map((row) =>
                Object.entries(row)
                  .map(([key, value]) => `${key}=${String(value)}`)
                  .join(", "),
              )
              .join("\n")}`,
          ),
          structuredContent: result,
        };
      } catch {
        return toolError("Could not summarize sales. Sign in and try again.");
      }
    }, productionAdapter, () => tenant),
  );

  registerAppTool(
    server,
    "show_order_form",
    {
      title: "Open the order form",
      description:
        "Open an interactive order-entry form for the signed-in company. Use only when the user wants to create, enter or record a new order. The form lists that company's customers and products; the user picks a customer, a date and products, and submitting calls the same create_order tool. Returns the choices as text and structured data too, so a host without MCP Apps can still fill an order.",
      inputSchema: showOrderFormSchema,
      outputSchema: z.object({
        customers: z.array(
          z.object({ customerId: z.string(), name: z.string() }),
        ),
        products: z.array(
          z.object({
            productId: z.string(),
            name: z.string(),
            catalogPrice: z.string(),
          }),
        ),
        today: z.string(),
      }),
      annotations: readOnlyAnnotations,
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    withToolTracing("show_order_form", showOrderFormSchema, async () => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      try {
        const options = await orderFormOptions(db, tenant.orgId);
        const empty =
          options.customers.length === 0 || options.products.length === 0;
        return {
          content: textContent(
            empty
              ? "This company has no customers or products yet, so an order form cannot be filled."
              : `Opened the order form with ${options.customers.length} customer(s) and ${options.products.length} product(s). Choose a customer, a date and products; submitting calls create_order.`,
          ),
          structuredContent: options,
        };
      } catch {
        return toolError("Could not open the order form. Sign in and try again.");
      }
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create an order for the signed-in company in one transaction. Validates the customer and products, copies each product's current catalog price into the order line, and rolls the whole order back if any line fails. Use only when the user asks to record an order.",
      inputSchema: createOrderSchema,
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        customerId: z.string(),
        lines: z.array(
          z.object({
            productId: z.string(),
            quantity: z.number().int().positive(),
            unitPrice: z.string(),
          }),
        ),
        total: z.string(),
      }),
      annotations: writeAnnotations,
    },
    withToolTracing("create_order", createOrderSchema, async (input) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      try {
        const actor: EventEnvelope = {
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId: crypto.randomUUID(),
        };
        const result = await createOrder(db, tenant.orgId, input, actor);
        // Delivery happens after the commit, through a queue, so a slow
        // subscriber can never make this tool call wait. A Queue outage is
        // logged rather than reported as an order failure.
        await enqueueEvents(events, actor);
        // Some clients show only the text content, so repeat the priced lines
        // here instead of relying on structuredContent alone.
        const lines = result.lines.map(
          (line) =>
            `${line.productId} x${line.quantity} @ ${line.unitPrice} = ${(
              Number(line.unitPrice) * line.quantity
            ).toFixed(2)}`,
        );
        return {
          content: textContent(
            [
              `Created order ${result.orderId} for ${result.customerId} on ${result.orderDate}.`,
              ...lines,
              `Total: ${result.total}.`,
            ].join("\n"),
          ),
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return toolError(error.message);
        }
        return toolError(
          "Could not create the order. Nothing was saved; check the input and try again.",
        );
      }
    }, productionAdapter, () => tenant),
  );
}
