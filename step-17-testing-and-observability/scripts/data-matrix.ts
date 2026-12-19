import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { forTenant, pgDb, type Db, type QueryRow } from "../src/db";
import {
  createOrder,
  getSalesSummary,
  listOrders,
  NotFoundError,
} from "../src/orders";
import {
  answerBusinessQuestion,
  compareDesigns,
  describeSchema,
} from "../src/sales";

const ORG_A = process.env.MATRIX_ORG_A ?? "org-matrix-a";
const ORG_B = process.env.MATRIX_ORG_B ?? "org-matrix-b";

const TABLES = [
  "sales.customers",
  "sales.categories",
  "sales.products",
  "sales.orders",
  "sales.order_items",
  "sales.order_lines_2nf",
  "staging.flat_sales",
  "staging.flat_sales_1nf",
] as const;

const VIEWS = ["staging.flat_sales_exploded"] as const;

type Check = { name: string; detail: string };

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
    // CI can supply the two URLs as environment variables instead.
  }
  return values;
}

function fail(checks: Check[], name: string, detail: string): void {
  checks.push({ name, detail });
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split(/\r?\n/).length;
}

/**
 * The static half of the matrix. RLS catches a missing WHERE clause at
 * runtime, so the test also reads the tool SQL and the policy file directly.
 */
async function staticChecks(checks: Check[]): Promise<void> {
  const srcDir = path.join(process.cwd(), "src");
  const files = (await readdir(srcDir)).filter((name) => name.endsWith(".ts"));
  const sqlPattern = /`([^`]*(?:FROM|JOIN)\s+(?:sales|staging)\.[^`]*)`/g;
  const queryPattern = /\bdb\.query\s*\(/g;

  for (const file of files) {
    if (file === "db.ts") continue;
    const text = await readFile(path.join(srcDir, file), "utf8");

    for (const match of text.matchAll(sqlPattern)) {
      const sql = match[1] ?? "";
      if (!/org_id\s*=\s*\$1/.test(sql)) {
        fail(
          checks,
          "SQL has an org filter",
          `${file}:${lineOf(text, match.index ?? 0)} has business SQL without org_id = $1. This is the planted missing-WHERE bug.`,
        );
      }
    }

    for (const match of text.matchAll(queryPattern)) {
      fail(
        checks,
        "Queries go through forTenant",
        `${file}:${lineOf(text, match.index ?? 0)} calls db.query directly. Everything must run inside forTenant(db, orgId, ...).`,
      );
    }
  }

  const migrationFile = path.join(
    process.cwd(),
    "db",
    "migrations",
    "0006_row_level_security.sql",
  );
  const migration = await readFile(migrationFile, "utf8");
  const policies = migration.split(/CREATE POLICY\s+/).slice(1);
  if (policies.length === 0) {
    fail(checks, "Policy file has policies", "No CREATE POLICY statements found.");
  }
  for (const policy of policies) {
    const block = policy.split(";")[0] ?? "";
    const name = block.split(/\s+/)[0] ?? "unknown";
    if (!/WITH CHECK\s*\(/.test(block)) {
      fail(
        checks,
        "Every policy has WITH CHECK",
        `Policy ${name} in 0006_row_level_security.sql has no WITH CHECK. This is the planted policy bug.`,
      );
    }
    if (!/current_setting\('app\.tenant_id', true\)/.test(block)) {
      fail(
        checks,
        "Every policy uses app.tenant_id",
        `Policy ${name} does not compare org_id with current_setting('app.tenant_id', true).`,
      );
    }
  }

  // Keep the business table list honest if a later migration adds a table.
  for (const table of TABLES) {
    if (!migration.includes(`ALTER TABLE ${table}`)) {
      fail(
        checks,
        "Every business table is covered",
        `0006_row_level_security.sql does not alter ${table}.`,
      );
    }
  }
  for (const table of TABLES) {
    const occurrences = (
      migration.match(new RegExp(`ALTER TABLE ${table.replace(".", "\\.")}`, "g")) ?? []
    ).length;
    if (occurrences < 2) {
      fail(
        checks,
        "Every business table is covered",
        `${table} needs both ENABLE and FORCE row level security.`,
      );
    }
  }
}

async function withTenant<T>(
  client: Client,
  orgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const value = await fn();
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function deleteFixtures(client: Client): Promise<void> {
  for (const orgId of [ORG_A, ORG_B]) {
    await withTenant(client, orgId, async () => {
      await client.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM sales.order_lines_2nf WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM staging.flat_sales_1nf WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
    });
  }
}

async function insertFixture(client: Client, orgId: string, label: string): Promise<void> {
  const customerId = `C-${label}`;
  const productId = `P-${label}`;
  const categoryId = `CAT-${label}`;
  const orderId = `${label}-ORDER-1`;
  const email = `${label.toLowerCase()}@matrix.example`;

  await withTenant(client, orgId, async () => {
    await client.query(
      `INSERT INTO sales.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)`,
      [orgId, categoryId, `Category ${label}`],
    );
    await client.query(
      `INSERT INTO sales.products (org_id, product_id, name, category_id, catalog_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, productId, `Product ${label}`, categoryId, "10.00"],
    );
    await client.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, customerId, `Customer ${label}`, email, "Matrix City"],
    );
    await client.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, $4)`,
      [orgId, orderId, customerId, "2026-01-15"],
    );
    await client.query(
      `INSERT INTO sales.order_items
         (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, orderId, 1, productId, 2, "10.00"],
    );
    await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_1, category_1, price_1, qty_1)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        orgId,
        `${label}-1001`,
        "2026-01-15",
        `Customer ${label}`,
        email,
        "Matrix City",
        `Product ${label}`,
        `Category ${label}`,
        "10.00",
        "2",
      ],
    );
    await client.query(
      `INSERT INTO staging.flat_sales_1nf
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, category_name, unit_price, quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        orgId,
        `${label}-1001`,
        "2026-01-15",
        `Customer ${label}`,
        email,
        "Matrix City",
        `Product ${label}`,
        `Category ${label}`,
        "10.00",
        2,
      ],
    );
    await client.query(
      `INSERT INTO sales.order_lines_2nf
         (org_id, order_id, product_id, customer_name, customer_email, customer_city,
          order_date, product_name, category_name, catalog_price, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        orgId,
        `${label}-1001`,
        productId,
        `Customer ${label}`,
        email,
        "Matrix City",
        "2026-01-15",
        `Product ${label}`,
        `Category ${label}`,
        "10.00",
        2,
        "10.00",
      ],
    );
  });
}

/** A Db wrapper that refuses any query outside a tenant transaction. */
class AuditedDb implements Db {
  private depth = 0;

  constructor(private readonly inner: Db) {}

  async query<T extends QueryRow = QueryRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    if (this.depth === 0) {
      throw new Error("Query ran outside forTenant(). This is the planted transaction bug.");
    }
    return this.inner.query<T>(text, params);
  }

  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    this.depth += 1;
    try {
      return await this.inner.transaction(orgId, (tx) => fn(tx));
    } finally {
      this.depth -= 1;
    }
  }
}

async function liveChecks(
  checks: Check[],
  ownerUrl: string,
  connectorUrl: string,
): Promise<void> {
  const owner = new Client({ connectionString: ownerUrl });
  const connector = new Client({ connectionString: connectorUrl });
  await owner.connect();
  await connector.connect();

  try {
    await deleteFixtures(owner);
    await insertFixture(owner, ORG_A, "A");
    await insertFixture(owner, ORG_B, "B");

    const role = await connector.query<{
      current_user: string;
      rolbypassrls: boolean;
      rolsuper: boolean;
    }>(
      `SELECT current_user, rolbypassrls, rolsuper
       FROM pg_roles WHERE rolname = current_user`,
    );
    const roleRow = role.rows[0];
    if (
      roleRow === undefined ||
      roleRow.rolbypassrls ||
      roleRow.rolsuper ||
      roleRow.current_user !== "app_connector"
    ) {
      fail(
        checks,
        "Connector is least privilege",
        `Expected app_connector without BYPASSRLS or superuser, got ${JSON.stringify(roleRow)}.`,
      );
    }

    for (const table of TABLES) {
      const own = await withTenant(connector, ORG_A, () =>
        connector.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`,
          [ORG_A],
        ),
      );
      const other = await withTenant(connector, ORG_A, () =>
        connector.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`,
          [ORG_B],
        ),
      );
      if ((own.rows[0]?.n ?? 0) < 1) {
        fail(checks, "Matrix fixture is visible", `${table} returned no rows for ${ORG_A}.`);
      }
      if ((other.rows[0]?.n ?? 0) !== 0) {
        fail(
          checks,
          "RLS hides the other company",
          `${table} returned ${other.rows[0]?.n} row(s) for ${ORG_B} while acting as ${ORG_A}.`,
        );
      }
    }

    for (const view of VIEWS) {
      const other = await withTenant(connector, ORG_A, () =>
        connector.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${view} WHERE org_id = $1`,
          [ORG_B],
        ),
      );
      if ((other.rows[0]?.n ?? 0) !== 0) {
        fail(
          checks,
          "RLS hides the other company",
          `${view} returned ${other.rows[0]?.n} row(s) for ${ORG_B} while acting as ${ORG_A}.`,
        );
      }
    }

    for (const table of TABLES) {
      await connector.query("BEGIN");
      try {
        await connector.query("RESET app.tenant_id");
        const none = await connector.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        if ((none.rows[0]?.n ?? 0) !== 0) {
          fail(
            checks,
            "RLS fails closed",
            `${table} returned ${none.rows[0]?.n} row(s) with no tenant set.`,
          );
        }
      } finally {
        await connector.query("ROLLBACK").catch(() => undefined);
      }
    }

    // A write for another company must be refused even if the tool code has a
    // bug. This is the WITH CHECK half of the policy.
    let blocked = false;
    await connector.query("BEGIN");
    try {
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
      await connector.query(
        `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)`,
        [ORG_B, "C-cross-tenant", "Cross Tenant", "cross@matrix.example", "Nowhere"],
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      blocked = code === "42501";
    } finally {
      await connector.query("ROLLBACK").catch(() => undefined);
    }
    if (!blocked) {
      fail(
        checks,
        "WITH CHECK blocks another company",
        "The connector inserted a row for the other company.",
      );
    }

    let canCreate = true;
    try {
      await connector.query("CREATE TABLE public.matrix_should_fail (id integer)");
    } catch (error) {
      canCreate = false;
      const code = (error as { code?: string }).code;
      if (code !== "42501") {
        fail(
          checks,
          "Connector cannot change the schema",
          `CREATE TABLE failed with ${code ?? "an unknown error"}, not a permission error.`,
        );
      }
    }
    if (canCreate) {
      await connector.query("DROP TABLE public.matrix_should_fail").catch(() => undefined);
      fail(checks, "Connector cannot change the schema", "The connector created a table.");
    }

    const policies = await owner.query<{
      schemaname: string;
      tablename: string;
      policyname: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT schemaname, tablename, policyname, qual, with_check
       FROM pg_policies WHERE schemaname IN ('sales', 'staging')`,
    );
    for (const table of TABLES) {
      const [schema, name] = table.split(".");
      const tablePolicies = policies.rows.filter(
        (policy) => policy.schemaname === schema && policy.tablename === name,
      );
      if (tablePolicies.length === 0) {
        fail(checks, "Policy exists", `${table} has no RLS policy.`);
        continue;
      }
      if (
        !tablePolicies.some(
          (policy) =>
            policy.with_check?.includes("app.tenant_id") &&
            policy.qual?.includes("app.tenant_id"),
        )
      ) {
        fail(
          checks,
          "Policy has USING and WITH CHECK",
          `${table} needs a policy with both app.tenant_id checks.`,
        );
      }
    }

    const rls = await owner.query<{
      nspname: string;
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('r', 'p')`,
    );
    for (const table of TABLES) {
      const [schema, name] = table.split(".");
      const row = rls.rows.find((item) => item.nspname === schema && item.relname === name);
      if (row === undefined || !row.relrowsecurity || !row.relforcerowsecurity) {
        fail(checks, "RLS is enabled and forced", `${table} is not forced.`);
      }
    }

    const views = await owner.query<{
      nspname: string;
      relname: string;
      reloptions: string[] | null;
    }>(
      `SELECT n.nspname, c.relname, c.reloptions
       FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE c.relkind = 'v' AND n.nspname IN ('sales', 'staging')`,
    );
    for (const view of VIEWS) {
      const [schema, name] = view.split(".");
      const row = views.rows.find((item) => item.nspname === schema && item.relname === name);
      if (!row?.reloptions?.some((option) => option === "security_invoker=true")) {
        fail(
          checks,
          "View respects RLS",
          `${view} does not have security_invoker=true.`,
        );
      }
    }

    const definer = await owner.query<{ nspname: string; proname: string }>(
      `SELECT n.nspname, p.proname
       FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname IN ('sales', 'staging')
         AND has_function_privilege(current_user, p.oid, 'EXECUTE')`,
    );
    if (definer.rowCount !== 0) {
      fail(
        checks,
        "No reachable SECURITY DEFINER function",
        definer.rows.map((row) => `${row.nspname}.${row.proname}`).join(", "),
      );
    }

    const audited = new AuditedDb(pgDb(connectorUrl));

    try {
      const page = await listOrders(audited, ORG_A, { limit: 1 });
      if (page.orders.some((order) => String(order.orderId).startsWith("B-"))) {
        fail(checks, "list_orders is tenant-scoped", "A B order appeared in A's page.");
      }
      const crossPage = await listOrders(audited, ORG_A, { customerId: "C-B" });
      if (crossPage.orders.length !== 0) {
        fail(checks, "list_orders filters safely", "Filtering by B's customer returned rows.");
      }
    } catch (error) {
      fail(
        checks,
        "list_orders runs",
        error instanceof Error ? error.message : String(error),
      );
    }

    const summary = await getSalesSummary(audited, ORG_A, { by: "month" });
    if (summary.rows.length === 0) {
      fail(checks, "get_sales_summary works", "No summary rows for A.");
    }

    const answer = await answerBusinessQuestion(audited, ORG_A, "monthly_revenue");
    if (answer.length === 0) {
      fail(checks, "answer_business_question works", "No rows for A.");
    }

    const compare = await compareDesigns(audited, ORG_A, "monthly_revenue");
    if (compare.flatRows.length === 0 || compare.normalizedRows.length === 0) {
      fail(checks, "compare_designs works", "No flat or normalized rows for A.");
    }

    try {
      const schema = await describeSchema(audited, ORG_A);
      if (schema.columns.length === 0) {
        fail(checks, "describe_schema works", "No columns returned.");
      }
    } catch (error) {
      fail(
        checks,
        "describe_schema runs inside forTenant",
        error instanceof Error ? error.message : String(error),
      );
    }

    const before = await withTenant(connector, ORG_A, () =>
      connector.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1",
        [ORG_B],
      ),
    );
    const created = await createOrder(audited, ORG_A, {
      customerId: "C-A",
      orderDate: "2026-02-01",
      items: [{ productId: "P-A", quantity: 1 }],
    });
    const after = await withTenant(connector, ORG_A, () =>
      connector.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1",
        [ORG_B],
      ),
    );
    if (!created.orderId.startsWith("ORD-")) {
      fail(checks, "create_order writes", "No order id returned.");
    }
    if (before.rows[0]?.n !== after.rows[0]?.n) {
      fail(checks, "create_order is tenant-scoped", "Writing an A order changed B's rows.");
    }

    await createOrder(audited, ORG_A, {
      customerId: "C-A",
      orderDate: "2026-02-03",
      items: [{ productId: "P-A", quantity: 2 }],
    });
    try {
      const firstPage = await listOrders(audited, ORG_A, { limit: 1 });
      const secondPage = firstPage.nextCursor
        ? await listOrders(audited, ORG_A, {
            limit: 1,
            cursor: firstPage.nextCursor,
          })
        : null;
      if (secondPage === null) {
        fail(checks, "list_orders paginates", "The first page returned no next cursor.");
      } else if (
        secondPage.orders[0]?.orderId === firstPage.orders[0]?.orderId ||
        secondPage.orders.some((order) => String(order.orderId).startsWith("B-"))
      ) {
        fail(
          checks,
          "list_orders paginates",
          "The second page repeated a row or included another company's order.",
        );
      }
    } catch (error) {
      fail(
        checks,
        "list_orders paginates",
        error instanceof Error ? error.message : String(error),
      );
    }

    let rejected = false;
    try {
      await createOrder(audited, ORG_A, {
        customerId: "C-B",
        orderDate: "2026-02-02",
        items: [{ productId: "P-B", quantity: 1 }],
      });
    } catch (error) {
      rejected = error instanceof NotFoundError;
    }
    if (!rejected) {
      fail(
        checks,
        "create_order hides other companies",
        "Creating an order with B's customer did not return the generic not-found error.",
      );
    }

    await forTenant(audited, ORG_A, async (tx) => {
      const result = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1",
        [ORG_A],
      );
      if ((result[0]?.n ?? 0) < 2) {
        fail(checks, "forTenant works", "The A tenant transaction saw fewer rows than expected.");
      }
    });

    await deleteFixtures(owner);
  } finally {
    await deleteFixtures(owner).catch(() => undefined);
    await owner.end();
    await connector.end();
  }
}

const values = await readDevVars();
const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
const connectorUrl = process.env.DATABASE_URL ?? values.DATABASE_URL;
if (!ownerUrl || !connectorUrl) {
  throw new Error(
    "The data matrix needs MIGRATION_DATABASE_URL (owner) and DATABASE_URL (app_connector).",
  );
}

const checks: Check[] = [];
await staticChecks(checks);
await liveChecks(checks, ownerUrl, connectorUrl);

if (checks.length > 0) {
  console.error(`Data matrix failed with ${checks.length} problem(s):`);
  for (const check of checks) {
    console.error(`- ${check.name}: ${check.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `Data matrix passed: ${TABLES.length} tables and ${VIEWS.length} view checked for ${ORG_A} against ${ORG_B}, plus every tool and the planted-bug checks.`,
  );
}
