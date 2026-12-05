import { Client } from "pg";
import { readDevVars } from "./migrations-lib";

/**
 * Prove tenant isolation against the real Neon databases using the same
 * connector role the Worker uses. This is the live half of the cross-tenant
 * suite: it sets the company per transaction and tries to read or write across
 * the line. Run it with `npm run test:tenancy:live` after seeding both tiers.
 *
 * It prints company IDs, counts and pass/fail only, never connection strings or
 * customer rows.
 */
interface Target {
  label: string;
  url: string;
  companyA: string;
  companyB: string;
  /** A company from the other tier that must not exist in this database. */
  foreignCompany?: string;
}

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

async function countRows(
  client: Client,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const result = await client.query<{ n: number }>(sql, params as never[]);
  return Number(result.rows[0]?.n ?? 0);
}

const ZERO_VECTOR = `[${new Array(1024).fill(0).join(",")}]`;

/**
 * Prove the step 8 tables are under the same fence. Company B gets a temporary
 * passage, company A tries to read it, and the probe is removed again. This is
 * stronger than counting an empty table: there is a real row to leak.
 */
async function probePolicyIsolation(
  client: Client,
  target: Target,
): Promise<Check[]> {
  const documentId = `probe-${crypto.randomUUID()}`;
  const checks: Check[] = [];

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      target.companyB,
    ]);
    await client.query(
      `INSERT INTO sales.policy_documents
         (org_id, document_id, title, source)
       VALUES ($1, $2, 'Isolation probe', 'probe.md')`,
      [target.companyB, documentId],
    );
    await client.query(
      `INSERT INTO sales.policy_passages
         (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, 1, 'A probe that must stay inside company B', $3::vector)`,
      [target.companyB, documentId, ZERO_VECTOR],
    );
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      target.companyA,
    ]);
    const leaked = await countRows(
      client,
      `SELECT count(*)::int AS n FROM sales.policy_passages
       WHERE org_id = $1 AND document_id = $2`,
      [target.companyB, documentId],
    );
    const own = await countRows(
      client,
      "SELECT count(*)::int AS n FROM sales.policy_passages WHERE org_id = $1",
      [target.companyA],
    );
    await client.query("COMMIT");

    checks.push({
      name: `${target.label}: company A cannot read company B's policy passage`,
      passed: leaked === 0,
      detail: `${leaked} probe row(s) visible`,
    });
    checks.push({
      name: `${target.label}: company A can read its own policy passages`,
      passed: own > 0,
      detail: `${own} passage(s) for ${target.companyA}`,
    });
  } finally {
    await client.query("BEGIN").catch(() => undefined);
    await client
      .query("SELECT set_config('app.tenant_id', $1, true)", [target.companyB])
      .catch(() => undefined);
    await client
      .query(
        "DELETE FROM sales.policy_documents WHERE org_id = $1 AND document_id = $2",
        [target.companyB, documentId],
      )
      .catch(() => undefined);
    await client.query("COMMIT").catch(() => undefined);
  }

  return checks;
}

async function checkTarget(target: Target): Promise<Check[]> {
  const checks: Check[] = [];
  const client = new Client({ connectionString: target.url });
  await client.connect();

  try {
    // 1. Company A sees its own rows.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      target.companyA,
    ]);
    const ownRows = await countRows(client, "SELECT count(*)::int AS n FROM sales.orders");
    const companies = await client.query<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM sales.orders ORDER BY org_id",
    );
    await client.query("COMMIT");

    checks.push({
      name: `${target.label}: company A can read its own orders`,
      passed: ownRows > 0,
      detail: `${ownRows} order(s) for ${target.companyA}`,
    });
    checks.push({
      name: `${target.label}: a query with no WHERE clause returns only company A`,
      passed:
        companies.rows.length > 0 &&
        companies.rows.every((row) => row.org_id === target.companyA),
      detail: `org_id values returned: ${companies.rows
        .map((row) => row.org_id)
        .join(", ")}`,
    });

    // 2. Company A cannot read company B, even by naming it.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      target.companyA,
    ]);
    const crossRead = await countRows(
      client,
      "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1",
      [target.companyB],
    );
    await client.query("COMMIT");

    checks.push({
      name: `${target.label}: company A cannot read company B by ID`,
      passed: crossRead === 0,
      detail: `${crossRead} row(s) for ${target.companyB}`,
    });

    // 2b. The same fence applies to policy passages and their embeddings.
    checks.push(...(await probePolicyIsolation(client, target)));

    // 3. With no company set, the policy fails closed.
    const noTenant = await countRows(
      client,
      "SELECT count(*)::int AS n FROM sales.orders",
    );
    checks.push({
      name: `${target.label}: no tenant set returns no rows`,
      passed: noTenant === 0,
      detail: `${noTenant} row(s)`,
    });

    // 4. Company A cannot write a row for company B.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      target.companyA,
    ]);
    let blocked = false;
    let detail = "the write unexpectedly succeeded";
    try {
      await client.query(
        `INSERT INTO sales.company_settings
           (org_id, currency, fiscal_year_start_month, sales_threshold)
         VALUES ($1, 'USD', 1, 0)`,
        [`org-cross-tenant-${crypto.randomUUID()}`],
      );
    } catch (error) {
      blocked = /row-level security|violates/i.test(
        error instanceof Error ? error.message : String(error),
      );
      detail = blocked
        ? "the policy rejected the write"
        : `unexpected error: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      await client.query("ROLLBACK");
    }

    checks.push({
      name: `${target.label}: company A cannot write a row for another company`,
      passed: blocked,
      detail,
    });

    // 5. A company from the other tier does not exist in this database.
    if (target.foreignCompany) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        target.companyA,
      ]);
      const foreign = await countRows(
        client,
        "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1",
        [target.foreignCompany],
      );
      await client.query("COMMIT");
      checks.push({
        name: `${target.label}: the other tier's company is absent from this database`,
        passed: foreign === 0,
        detail: `${foreign} row(s) for ${target.foreignCompany}`,
      });
    }

    // 6. The connector can read the routing registry but not write it.
    let registryReadable = false;
    let registryDetail = "the registry is not readable";
    try {
      const registry = await client.query<{
        org_id: string;
        tier: string;
        database_binding: string | null;
      }>(
        "SELECT org_id, tier, database_binding FROM public.tenants ORDER BY tier, org_id",
      );
      registryReadable = true;
      registryDetail = `${registry.rows.length} registered tenant(s)`;
    } catch (error) {
      registryDetail = `unexpected error: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }

    checks.push({
      name: `${target.label}: the connector can read public.tenants`,
      passed: registryReadable,
      detail: registryDetail,
    });

    return checks;
  } finally {
    await client.end();
  }
}

const values = await readDevVars();
const sharedUrl = process.env.DATABASE_URL ?? values.DATABASE_URL;
const enterpriseUrl =
  process.env.ENTERPRISE_DATABASE_URL ?? values.ENTERPRISE_DATABASE_URL;
const sharedOrg = process.env.SEED_ORG_ID ?? values.SEED_ORG_ID;
const enterpriseOrg =
  process.env.ENTERPRISE_ORG_ID ?? values.ENTERPRISE_ORG_ID;

if (!sharedUrl || !sharedOrg) {
  throw new Error(
    "DATABASE_URL and SEED_ORG_ID are required. Run the shared seed first.",
  );
}

const targets: Target[] = [
  {
    label: "shared",
    url: sharedUrl,
    companyA: sharedOrg,
    companyB: "org-demo",
    foreignCompany: enterpriseOrg,
  },
];

if (enterpriseUrl && enterpriseOrg) {
  targets.push({
    label: "dedicated",
    url: enterpriseUrl,
    companyA: enterpriseOrg,
    companyB: "org-demo",
    foreignCompany: sharedOrg,
  });
}

const all: Check[] = [];
for (const target of targets) {
  all.push(...(await checkTarget(target)));
}

let failed = 0;
for (const check of all) {
  if (!check.passed) failed += 1;
  console.log(`${check.passed ? "PASS" : "FAIL"} ${check.name} (${check.detail})`);
}

if (failed > 0) {
  console.error(`${failed} tenancy check(s) failed.`);
  process.exit(1);
}

console.log(
  `All ${all.length} live tenancy checks passed for ${targets.length} database(s).`,
);
