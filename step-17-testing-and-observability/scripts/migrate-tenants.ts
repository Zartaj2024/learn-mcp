import { applyMigrations, readDevVars } from "./migrations-lib";

/**
 * Apply the same numbered migrations to every tenant database: the shared
 * database that serves the pooled tier, and each enterprise database. A new
 * dedicated tenant is added by setting ENTERPRISE_MIGRATION_DATABASE_URL (and
 * its sibling secrets) before running this script.
 */
const values = await readDevVars();
const shared =
  process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
const enterprise =
  process.env.ENTERPRISE_MIGRATION_DATABASE_URL ??
  values.ENTERPRISE_MIGRATION_DATABASE_URL;

if (!shared) {
  throw new Error(
    "MIGRATION_DATABASE_URL is missing. It must be the shared database's owner role.",
  );
}

await applyMigrations(shared, "shared");

if (!enterprise) {
  console.log(
    "ENTERPRISE_MIGRATION_DATABASE_URL is not set, so only the shared database was migrated.",
  );
} else {
  await applyMigrations(enterprise, "dedicated enterprise");
}
