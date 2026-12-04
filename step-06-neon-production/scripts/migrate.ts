import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

interface Dotenv {
  [key: string]: string;
}

async function readDevVars(): Promise<Dotenv> {
  const values: Dotenv = {};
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

/** Comments and blank lines are removed; semicolons inside quotes are kept. */
export function splitSql(sql: string): string[] {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");

  const statements: string[] = [];
  let current = "";
  let inQuote = false;

  for (const char of withoutComments) {
    if (char === "'") inQuote = !inQuote;
    if (char === ";" && !inQuote) {
      if (current.trim() !== "") statements.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim() !== "") statements.push(current.trim());
  return statements;
}

const values = await readDevVars();
const connectionString =
  process.env.MIGRATION_DATABASE_URL ?? values.MIGRATION_DATABASE_URL;
if (!connectionString) {
  throw new Error(
    "MIGRATION_DATABASE_URL is missing. Migrations must run as the owner role, not the connector.",
  );
}

const client = new Client({ connectionString });
await client.connect();

try {
  const migrationsDir = path.join(process.cwd(), "db", "migrations");
  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  // Step 6 inherits step 5's branch and its migration history, so the table
  // name stays the same and this run only applies new files such as 0006.
  await client.query(
    `CREATE TABLE IF NOT EXISTS public.step05_migrations (
       name text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );

  const appliedRows = await client.query<{ name: string }>(
    "SELECT name FROM public.step05_migrations",
  );
  const applied = new Set(appliedRows.rows.map((row) => row.name));
  const pending = files.filter((name) => !applied.has(name));

  if (pending.length === 0) {
    console.log(`No pending migrations. ${files.length} file(s) already applied.`);
  } else {
    for (const name of pending) {
      const text = await readFile(path.join(migrationsDir, name), "utf8");
      const statements = splitSql(text);
      await client.query("BEGIN");
      try {
        for (const statement of statements) {
          await client.query(statement);
        }
        await client.query(
          "INSERT INTO public.step05_migrations (name) VALUES ($1)",
          [name],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      console.log(`Applied ${name} (${statements.length} statement(s)).`);
    }
  }
} finally {
  await client.end();
}
