import { readFile } from "node:fs/promises";
import path from "node:path";
import { neon } from "@neondatabase/serverless";

async function readDevVars(): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  try {
    const text = await readFile(path.join(process.cwd(), ".dev.vars"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!match) continue;
      values[match[1]] = match[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    }
  } catch {
    // The deployed Worker uses a secret instead, so a local file is optional.
  }
  return values;
}

const values = await readDevVars();
const connectionString = process.env.DATABASE_URL ?? values.DATABASE_URL;
const orgId = process.env.SEED_ORG_ID ?? values.SEED_ORG_ID;

if (!connectionString) {
  throw new Error("DATABASE_URL is missing. Put it in .dev.vars or export it.");
}
if (!orgId || orgId === "org-demo" || orgId.includes("replace-with")) {
  throw new Error(
    "SEED_ORG_ID must be your own company ID from the Better Auth token, not org-demo.",
  );
}

const sql = neon(connectionString);

await sql.transaction((tx) => [
  tx.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]),
  tx.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]),
  tx.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]),
  tx.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]),
  tx.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]),
  tx.query("DELETE FROM staging.flat_sales_1nf WHERE org_id = $1", [orgId]),
  tx.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]),

  tx.query(
    `INSERT INTO staging.flat_sales
     SELECT $1, order_id, order_date, customer_name, customer_email, customer_city,
            product_1, category_1, price_1, qty_1,
            product_2, category_2, price_2, qty_2,
            product_3, category_3, price_3, qty_3
     FROM staging.flat_sales WHERE org_id = 'org-demo'`,
    [orgId],
  ),
  tx.query(
    `INSERT INTO staging.flat_sales_1nf
     SELECT $1, order_id, order_date, customer_name, customer_email, customer_city,
            product_name, category_name, unit_price, quantity
     FROM staging.flat_sales_1nf WHERE org_id = 'org-demo'`,
    [orgId],
  ),
  tx.query(
    `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city
     FROM sales.customers WHERE org_id = 'org-demo'`,
    [orgId],
  ),
  tx.query(
    `INSERT INTO sales.categories (org_id, category_id, name)
     SELECT $1, category_id, name
     FROM sales.categories WHERE org_id = 'org-demo'`,
    [orgId],
  ),
  tx.query(
    `INSERT INTO sales.products (org_id, product_id, name, category_id, catalog_price)
     SELECT $1, product_id, name, category_id, catalog_price
     FROM sales.products WHERE org_id = 'org-demo'`,
    [orgId],
  ),
  tx.query(
    `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
     SELECT $1, order_id, customer_id, order_date
     FROM sales.orders WHERE org_id = 'org-demo'`,
    [orgId],
  ),
  tx.query(
    `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, order_id, line_no, product_id, quantity, unit_price
     FROM sales.order_items WHERE org_id = 'org-demo'`,
    [orgId],
  ),
]);

console.log(`Seeded sales data for company ${orgId}.`);
