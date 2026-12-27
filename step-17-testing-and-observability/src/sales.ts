import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { forTenant, type Db, type QueryRow } from "./db";
import type { TenantContext } from "./types";

const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "orders_by_month",
  "average_order_value",
  "products_by_category",
  "customer_cities",
  "recent_orders",
  "catalog_vs_sale_price",
  "unit_price_drift",
] as const;

const COMPARE_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "customer_cities",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];
type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

const questionSchema = z.enum(BUSINESS_QUESTIONS);
const compareQuestionSchema = z.enum(COMPARE_QUESTIONS);
const rowsSchema = z.array(z.record(z.string(), z.unknown()));

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

function toolError(message: string) {
  return { content: textContent(message), isError: true as const };
}

function summary(rows: QueryRow[]): string {
  if (rows.length === 0) return "No rows matched this question.";
  return rows
    .slice(0, 8)
    .map((row) =>
      Object.entries(row)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(", "),
    )
    .join("\n");
}

const describeColumnsSql = `
  SELECT table_schema AS "schema", table_name AS "table",
         ordinal_position AS "position", column_name AS "columnName",
         data_type AS "dataType", is_nullable AS "nullable"
  FROM information_schema.columns
  WHERE table_schema IN ('sales', 'staging')
    AND table_name IN ('customers', 'categories', 'products', 'orders',
                       'order_items', 'flat_sales')
  ORDER BY table_schema, table_name, ordinal_position
`;

const describeKeysSql = `
  SELECT tc.table_schema AS "schema", tc.table_name AS "table",
         tc.constraint_name AS "constraintName", tc.constraint_type AS "constraintType",
         kcu.column_name AS "columnName",
         ccu.table_schema AS "foreignSchema", ccu.table_name AS "foreignTable",
         ccu.column_name AS "foreignColumn"
  FROM information_schema.table_constraints AS tc
  JOIN information_schema.key_column_usage AS kcu
    ON kcu.constraint_catalog = tc.constraint_catalog
   AND kcu.constraint_schema = tc.constraint_schema
   AND kcu.constraint_name = tc.constraint_name
  LEFT JOIN information_schema.constraint_column_usage AS ccu
    ON ccu.constraint_catalog = tc.constraint_catalog
   AND ccu.constraint_schema = tc.constraint_schema
   AND ccu.constraint_name = tc.constraint_name
  WHERE tc.table_schema IN ('sales', 'staging')
    AND tc.table_name IN ('customers', 'categories', 'products', 'orders',
                          'order_items', 'flat_sales')
  ORDER BY tc.table_schema, tc.table_name, tc.constraint_name, kcu.ordinal_position
`;

const normalizedQueries: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(o.order_date, 'YYYY-MM') AS month,
           sum(i.unit_price * i.quantity)::numeric(12, 2) AS revenue
    FROM sales.order_items AS i
    JOIN sales.orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
    WHERE o.org_id = $1
    GROUP BY 1 ORDER BY 1
  `,
  top_products: `
    SELECT p.name AS product, sum(i.unit_price * i.quantity)::numeric(12, 2) AS revenue,
           sum(i.quantity)::int AS units
    FROM sales.order_items AS i
    JOIN sales.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1
    GROUP BY p.name ORDER BY revenue DESC, product LIMIT 10
  `,
  best_customers: `
    SELECT c.name AS customer, count(DISTINCT o.order_id)::int AS orders,
           sum(i.unit_price * i.quantity)::numeric(12, 2) AS revenue
    FROM sales.orders AS o
    JOIN sales.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN sales.order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
    GROUP BY c.name ORDER BY revenue DESC, customer LIMIT 10
  `,
  orders_by_month: `
    SELECT to_char(order_date, 'YYYY-MM') AS month, count(*)::int AS orders
    FROM sales.orders WHERE org_id = $1 GROUP BY 1 ORDER BY 1
  `,
  average_order_value: `
    SELECT round(avg(order_total), 2)::numeric(12, 2) AS average_order_value
    FROM (
      SELECT o.order_id, sum(i.unit_price * i.quantity) AS order_total
      FROM sales.orders AS o
      JOIN sales.order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 GROUP BY o.order_id
    ) AS totals
  `,
  products_by_category: `
    SELECT c.name AS category, count(*)::int AS products,
           max(p.catalog_price)::numeric(12, 2) AS highest_catalog_price
    FROM sales.products AS p
    JOIN sales.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = $1
    GROUP BY c.name ORDER BY category
  `,
  customer_cities: `
    SELECT email, city, count(*)::int AS customers
    FROM sales.customers WHERE org_id = $1
    GROUP BY email, city ORDER BY email, city
  `,
  recent_orders: `
    SELECT o.order_id, o.order_date, c.name AS customer,
           sum(i.unit_price * i.quantity)::numeric(12, 2) AS order_total
    FROM sales.orders AS o
    JOIN sales.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN sales.order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
    GROUP BY o.order_id, o.order_date, c.name
    ORDER BY o.order_date DESC, o.order_id DESC LIMIT 10
  `,
  catalog_vs_sale_price: `
    SELECT p.name AS product, p.catalog_price,
           round(avg(i.unit_price), 2)::numeric(12, 2) AS average_sale_price
    FROM sales.order_items AS i
    JOIN sales.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1
    GROUP BY p.name, p.catalog_price ORDER BY product
  `,
  unit_price_drift: `
    SELECT p.name AS product, count(DISTINCT i.unit_price)::int AS distinct_sale_prices,
           min(i.unit_price)::numeric(12, 2) AS lowest,
           max(i.unit_price)::numeric(12, 2) AS highest
    FROM sales.order_items AS i
    JOIN sales.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1
    GROUP BY p.name ORDER BY distinct_sale_prices DESC, product
  `,
};

// The view explodes staging.flat_sales into one row per product without
// changing the raw spreadsheet, so compare_designs really reads that sheet.
const flatQueries: Record<CompareQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(order_date, 'YYYY-MM') AS month,
           sum(unit_price * quantity)::numeric(12, 2) AS revenue
    FROM staging.flat_sales_exploded WHERE org_id = $1 GROUP BY 1 ORDER BY 1
  `,
  top_products: `
    SELECT product_name AS product,
           sum(unit_price * quantity)::numeric(12, 2) AS revenue,
           sum(quantity)::int AS units
    FROM staging.flat_sales_exploded WHERE org_id = $1
    GROUP BY product_name ORDER BY revenue DESC, product LIMIT 10
  `,
  best_customers: `
    SELECT customer_email AS email, customer_name AS customer,
           sum(unit_price * quantity)::numeric(12, 2) AS revenue
    FROM staging.flat_sales_exploded WHERE org_id = $1
    GROUP BY customer_email, customer_name ORDER BY revenue DESC, customer LIMIT 10
  `,
  customer_cities: `
    SELECT customer_email AS email, customer_city AS city,
           count(*)::int AS order_lines
    FROM staging.flat_sales_exploded WHERE org_id = $1
    GROUP BY customer_email, customer_city ORDER BY email, city
  `,
};

function totalsBy(
  rows: QueryRow[],
  keyFields: string[],
  valueField: string,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = keyFields.map((field) => String(row[field])).join("|");
    totals.set(key, (totals.get(key) ?? 0) + Number(row[valueField] ?? 0));
  }
  return totals;
}

function aggregateDifferences(
  flatRows: QueryRow[],
  normalizedRows: QueryRow[],
  keyFields: string[],
  valueField: string,
): string[] {
  const flat = totalsBy(flatRows, keyFields, valueField);
  const normalized = totalsBy(normalizedRows, keyFields, valueField);
  const differences: string[] = [];
  for (const key of new Set([...flat.keys(), ...normalized.keys()])) {
    const flatValue = flat.get(key) ?? 0;
    const normalizedValue = normalized.get(key) ?? 0;
    if (Math.abs(flatValue - normalizedValue) > 0.01) {
      differences.push(
        `${key}: flat=${flatValue.toFixed(2)}, normalized=${normalizedValue.toFixed(2)}`,
      );
    }
  }
  return differences;
}

function cityDifferences(
  flatRows: QueryRow[],
  normalizedRows: QueryRow[],
): string[] {
  const flatCities = new Map<string, Set<string>>();
  for (const row of flatRows) {
    const email = String(row.email);
    const cities = flatCities.get(email) ?? new Set<string>();
    cities.add(String(row.city));
    flatCities.set(email, cities);
  }
  const normalizedCities = new Map<string, Set<string>>();
  for (const row of normalizedRows) {
    const email = String(row.customer_email ?? row.email ?? "");
    if (!email) continue;
    const cities = normalizedCities.get(email) ?? new Set<string>();
    cities.add(String(row.city));
    normalizedCities.set(email, cities);
  }

  const differences: string[] = [];
  for (const [email, cities] of flatCities) {
    if (cities.size > 1) {
      differences.push(
        `${email}: flat sheet has ${cities.size} cities (${[...cities].join(", ")}), normalized design stores one customer city.`,
      );
    }
  }
  for (const [email, cities] of normalizedCities) {
    if (cities.size > 1) {
      differences.push(`${email}: normalized design unexpectedly has ${cities.size} cities.`);
    }
  }
  return differences;
}

function compareRows(
  question: CompareQuestion,
  flatRows: QueryRow[],
  normalizedRows: QueryRow[],
): string[] {
  switch (question) {
    case "monthly_revenue":
      return aggregateDifferences(flatRows, normalizedRows, ["month"], "revenue");
    case "top_products":
      return aggregateDifferences(flatRows, normalizedRows, ["product"], "revenue");
    case "best_customers":
      return aggregateDifferences(flatRows, normalizedRows, ["customer"], "revenue");
    case "customer_cities":
      return cityDifferences(flatRows, normalizedRows);
  }
}

const anomalySql = `
  SELECT customer_email AS email,
         string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
  FROM staging.flat_sales_exploded
  WHERE org_id = $1
  GROUP BY customer_email
  HAVING count(DISTINCT customer_city) > 1
  ORDER BY email
`;

const sparsestCustomerSql = `
  SELECT customer_email AS email, count(DISTINCT order_id)::int AS orders
  FROM staging.flat_sales
  WHERE org_id = $1
  GROUP BY customer_email
  ORDER BY orders ASC, email ASC
  LIMIT 1
`;

function detectAnomalies(
  duplicateCities: QueryRow[],
  sparsestCustomer: QueryRow | undefined,
): string[] {
  const anomalies: string[] = [];

  for (const row of duplicateCities) {
    anomalies.push(
      `Update anomaly: ${String(row.email)} has ${String(row.cities)} in the flat sheet, so updating one order's city leaves the other orders contradictory.`,
    );
  }

  anomalies.push(
    "Insert anomaly: staging.flat_sales requires order_id and order_date, so a new customer who has not placed an order cannot be recorded without inventing an order.",
  );

  if (sparsestCustomer) {
    anomalies.push(
      `Delete anomaly: ${String(sparsestCustomer.email)} has only ${String(sparsestCustomer.orders)} order in the flat sheet, so deleting that order deletes the only record of the customer.`,
    );
  }

  return anomalies;
}

export async function describeSchema(db: Db, orgId: string) {
  return forTenant(db, orgId, async (tx) => {
    const [columns, keys] = await Promise.all([
      tx.query(describeColumnsSql),
      tx.query(describeKeysSql),
    ]);
    return { columns, keys };
  });
}

export async function answerBusinessQuestion(
  db: Db,
  orgId: string,
  question: BusinessQuestion,
): Promise<QueryRow[]> {
  return forTenant(db, orgId, (tx) =>
    tx.query(normalizedQueries[question], [orgId]),
  );
}

export async function compareDesigns(
  db: Db,
  orgId: string,
  question: CompareQuestion,
) {
  return forTenant(db, orgId, async (tx) => {
    const [flatRows, normalizedRows, duplicateCities, sparsestRows] =
      await Promise.all([
        tx.query(flatQueries[question], [orgId]),
        tx.query(normalizedQueries[question], [orgId]),
        tx.query(anomalySql, [orgId]),
        tx.query(sparsestCustomerSql, [orgId]),
      ]);
    return {
      question,
      flatRows,
      normalizedRows,
      differences: compareRows(question, flatRows, normalizedRows),
      anomalies: detectAnomalies(duplicateCities, sparsestRows[0]),
    };
  });
}

const describeSchemaSchema = z.object({});
const answerBusinessQuestionSchema = z.object({ question: questionSchema });
const compareDesignsSchema = z.object({ question: compareQuestionSchema });

/** Register the three read-only sales tools. The model never supplies SQL. */
export function registerSalesTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "List the sales tables, columns and keys so you can explain how customers, categories, products, orders and order items relate. Use before answering a schema-design question.",
      inputSchema: describeSchemaSchema,
      outputSchema: z.object({
        columns: rowsSchema,
        keys: rowsSchema,
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("describe_schema", describeSchemaSchema, async () => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      const schema = await describeSchema(db, tenant.orgId);
      const tableNames = [...new Set(schema.columns.map((row) => String(row.table)))];
      return {
        content: textContent(
          `The sales database has ${tableNames.length} tables: ${tableNames.join(", ")}. Use the structured columns and keys to explain the design.`,
        ),
        structuredContent: schema,
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten named sales questions with a fixed, tenant-scoped SQL query. Never sends model-written SQL. Use for revenue, products, customers, categories and order questions.",
      inputSchema: answerBusinessQuestionSchema,
      outputSchema: z.object({
        question: questionSchema,
        rowCount: z.number().int().nonnegative(),
        rows: rowsSchema,
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("answer_business_question", answerBusinessQuestionSchema, async ({ question }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      const rows = await answerBusinessQuestion(db, tenant.orgId, question);
      return {
        content: textContent(
          `${question} for your company returned ${rows.length} row(s):\n${summary(rows)}`,
        ),
        structuredContent: { question, rowCount: rows.length, rows },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized designs",
      description:
        "Run one named question against both the messy flat spreadsheet and the normalized sales tables, then report the differences and anomalies. Use when the user asks why normalization matters.",
      inputSchema: compareDesignsSchema,
      outputSchema: z.object({
        question: compareQuestionSchema,
        flatRows: rowsSchema,
        normalizedRows: rowsSchema,
        differences: z.array(z.string()),
        anomalies: z.array(z.string()),
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("compare_designs", compareDesignsSchema, async ({ question }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      const result = await compareDesigns(db, tenant.orgId, question);
      const differenceText =
        result.differences.length === 0
          ? "No differences were detected for this question."
          : result.differences.join("\n");
      return {
        content: textContent(
          [
            `${question}: flat design ${result.flatRows.length} row(s), normalized ${result.normalizedRows.length} row(s).`,
            differenceText,
            "Flat-sheet anomalies:",
            ...result.anomalies.map((anomaly) => `- ${anomaly}`),
          ].join("\n"),
        ),
        structuredContent: result,
      };
    }, productionAdapter, () => tenant),
  );
}
