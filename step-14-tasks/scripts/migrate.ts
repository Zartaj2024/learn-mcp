import { applyMigrations, readDevVars } from "./migrations-lib";

const values = await readDevVars();
const connectionString =
  process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
if (!connectionString) {
  throw new Error(
    "MIGRATION_DATABASE_URL is missing. Migrations must run as the owner role, not the connector.",
  );
}

await applyMigrations(connectionString, "shared database");
