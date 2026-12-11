import { Client } from "pg";
import { readDevVars } from "./migrations-lib";

/**
 * Register tenant routing in the shared control plane (`public.tenants`).
 * Companies with no row are on the shared tier, so only an enterprise company
 * needs to be written here. Run this after migrating both databases.
 *
 * Usage:
 *   npm run db:tenants
 *
 * It reads ENTERPRISE_ORG_ID and SEED_ORG_ID from .dev.vars. The enterprise
 * row points at the HYPERDRIVE_ENTERPRISE binding; the shared row is optional
 * and exists to make the routing explicit for the primary demo company.
 */
const values = await readDevVars();
const connectionString =
  process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
const enterpriseOrgId = process.env.ENTERPRISE_ORG_ID ?? values.ENTERPRISE_ORG_ID;
const sharedOrgId = process.env.SEED_ORG_ID ?? values.SEED_ORG_ID;

if (!connectionString) {
  throw new Error(
    "MIGRATION_DATABASE_URL is missing. Tenant registration runs as the shared database owner.",
  );
}

const client = new Client({ connectionString });
await client.connect();

try {
  if (sharedOrgId) {
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding)
       VALUES ($1, 'shared', NULL)
       ON CONFLICT (org_id) DO UPDATE
         SET tier = 'shared', database_binding = NULL`,
      [sharedOrgId],
    );
    console.log(`shared: ${sharedOrgId}`);
  }

  if (enterpriseOrgId) {
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding)
       VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')
       ON CONFLICT (org_id) DO UPDATE
         SET tier = 'dedicated',
             database_binding = 'HYPERDRIVE_ENTERPRISE'`,
      [enterpriseOrgId],
    );
    console.log(`dedicated: ${enterpriseOrgId} -> HYPERDRIVE_ENTERPRISE`);
  }

  const rows = await client.query<{
    org_id: string;
    tier: string;
    database_binding: string | null;
  }>(
    `SELECT org_id, tier, database_binding
     FROM public.tenants ORDER BY tier, org_id`,
  );
  console.table(rows.rows);
} finally {
  await client.end();
}
