import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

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
    // The deployed Worker uses secrets instead, so a local file is optional.
  }
  return values;
}

const values = await readDevVars();
const connectionString =
  process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
const orgId = process.env.SEED_ORG_ID ?? values.SEED_ORG_ID;

if (!connectionString) {
  throw new Error(
    "MIGRATION_DATABASE_URL is missing. Seeding reads the demo company as the owner role.",
  );
}
if (!orgId || orgId === "org-demo" || orgId.includes("replace-with")) {
  throw new Error(
    "SEED_ORG_ID must be your own company ID from the Better Auth token, not org-demo.",
  );
}

const client = new Client({ connectionString });
await client.connect();

try {
  await client.query("BEGIN");

  // Read the demo copy with the demo tenant set. RLS is forced even on the
  // owner, so the app.tenant_id setting is what makes these rows visible.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [
    "org-demo",
  ]);

  const flatSales = await client.query(
    `SELECT order_id, order_date, customer_name, customer_email, customer_city,
            product_1, category_1, price_1, qty_1,
            product_2, category_2, price_2, qty_2,
            product_3, category_3, price_3, qty_3
     FROM staging.flat_sales WHERE org_id = 'org-demo'`,
  );
  if (flatSales.rowCount === 0) {
    throw new Error(
      "The demo company (org-demo) has no sales data on this branch. Run the step 5 seed first.",
    );
  }

  const flatSales1nf = await client.query(
    `SELECT order_id, order_date, customer_name, customer_email, customer_city,
            product_name, category_name, unit_price, quantity
     FROM staging.flat_sales_1nf WHERE org_id = 'org-demo'`,
  );
  const customers = await client.query(
    `SELECT customer_id, name, email, city
     FROM sales.customers WHERE org_id = 'org-demo'`,
  );
  const categories = await client.query(
    `SELECT category_id, name FROM sales.categories WHERE org_id = 'org-demo'`,
  );
  const products = await client.query(
    `SELECT product_id, name, category_id, catalog_price
     FROM sales.products WHERE org_id = 'org-demo'`,
  );
  const orders = await client.query(
    `SELECT order_id, customer_id, order_date
     FROM sales.orders WHERE org_id = 'org-demo'`,
  );
  const orderItems = await client.query(
    `SELECT order_id, line_no, product_id, quantity, unit_price
     FROM sales.order_items WHERE org_id = 'org-demo'`,
  );

  // Switch the same transaction to the signed-in learner's company. The
  // WITH CHECK half of every policy now accepts only rows for this company.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  await client.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM staging.flat_sales_1nf WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);

  for (const row of flatSales.rows) {
    await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_1, category_1, price_1, qty_1,
          product_2, category_2, price_2, qty_2,
          product_3, category_3, price_3, qty_3)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        orgId,
        row.order_id,
        row.order_date,
        row.customer_name,
        row.customer_email,
        row.customer_city,
        row.product_1,
        row.category_1,
        row.price_1,
        row.qty_1,
        row.product_2,
        row.category_2,
        row.price_2,
        row.qty_2,
        row.product_3,
        row.category_3,
        row.price_3,
        row.qty_3,
      ],
    );
  }

  for (const row of flatSales1nf.rows) {
    await client.query(
      `INSERT INTO staging.flat_sales_1nf
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, category_name, unit_price, quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        orgId,
        row.order_id,
        row.order_date,
        row.customer_name,
        row.customer_email,
        row.customer_city,
        row.product_name,
        row.category_name,
        row.unit_price,
        row.quantity,
      ],
    );
  }

  for (const row of customers.rows) {
    await client.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, row.customer_id, row.name, row.email, row.city],
    );
  }

  for (const row of categories.rows) {
    await client.query(
      `INSERT INTO sales.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)`,
      [orgId, row.category_id, row.name],
    );
  }

  for (const row of products.rows) {
    await client.query(
      `INSERT INTO sales.products (org_id, product_id, name, category_id, catalog_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, row.product_id, row.name, row.category_id, row.catalog_price],
    );
  }

  for (const row of orders.rows) {
    await client.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, $4)`,
      [orgId, row.order_id, row.customer_id, row.order_date],
    );
  }

  for (const row of orderItems.rows) {
    await client.query(
      `INSERT INTO sales.order_items
         (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        orgId,
        row.order_id,
        row.line_no,
        row.product_id,
        row.quantity,
        row.unit_price,
      ],
    );
  }

  await client.query("COMMIT");
  console.log(
    `Seeded ${orders.rowCount} orders and ${orderItems.rowCount} order items for company ${orgId}.`,
  );
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
