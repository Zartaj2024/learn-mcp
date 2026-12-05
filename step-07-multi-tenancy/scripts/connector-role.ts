import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

const ROLE = "app_connector";
const DEV_VARS = path.join(process.cwd(), ".dev.vars");

async function readDevVars(): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  try {
    const text = await readFile(DEV_VARS, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!match) continue;
      values[match[1]] = match[2]
        .replace(/^"(.*)"$/, "$1")
        .replace(/^'(.*)'$/, "$1");
    }
  } catch {
    // Deployment reads secrets from Wrangler; a local file is optional.
  }
  return values;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const values = await readDevVars();
const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
if (!ownerUrl) {
  throw new Error(
    "MIGRATION_DATABASE_URL is missing. It must be the owner role, not the connector.",
  );
}

// A hex password contains no quotes, so it is safe inside ALTER ROLE. Prefer
// CONNECTOR_PASSWORD when you need the same password across environments.
const password =
  process.env.CONNECTOR_PASSWORD ?? randomBytes(24).toString("hex");

const client = new Client({ connectionString: ownerUrl });
await client.connect();
try {
  const database = await client.query<{ name: string }>(
    "SELECT current_database() AS name",
  );
  const databaseName = database.rows[0]?.name;
  if (!databaseName) throw new Error("Could not read the database name.");

  const existing = await client.query(
    "SELECT 1 FROM pg_roles WHERE rolname = $1",
    [ROLE],
  );

  if (existing.rowCount === 0) {
    await client.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${password}'`);
  } else {
    await client.query(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD '${password}'`);
  }

  await client.query(
    `GRANT CONNECT ON DATABASE ${quoteIdent(databaseName)} TO ${ROLE}`,
  );
} finally {
  await client.end();
}

const connectorUrl = new URL(ownerUrl);
connectorUrl.username = ROLE;
connectorUrl.password = password;

const outFile = process.env.CONNECTOR_URL_OUT;
if (outFile) {
  await writeFile(outFile, connectorUrl.toString(), "utf8");
  console.log(`The ${ROLE} role is ready. The connector URL was written to the requested file.`);
} else {
  let text = await readFile(DEV_VARS, "utf8");
  text = text.replace(
    /^DATABASE_URL=.*$/m,
    `DATABASE_URL=${connectorUrl.toString()}`,
  );
  await writeFile(DEV_VARS, text, "utf8");
  console.log(
    `The ${ROLE} role is ready. .dev.vars now points DATABASE_URL at it.`,
  );
}
