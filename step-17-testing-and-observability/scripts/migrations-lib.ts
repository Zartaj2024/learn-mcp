import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

export interface Dotenv {
  [key: string]: string;
}

export async function readDevVars(): Promise<Dotenv> {
  const values: Dotenv = {};
  try {
    const text = await readFile(path.join(process.cwd(), ".dev.vars"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!match) continue;
      values[match[1]] = match[2]
        .replace(/^"(.*)"$/, "$1")
        .replace(/^'(.*)'$/, "$1");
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

/**
 * Apply every pending numbered migration to one database. The same files run
 * against the shared database and against each dedicated tenant database, so
 * an enterprise company gets exactly the shared schema. The migration history
 * table keeps step 7 compatible with the branches that already ran steps 5-6.
 */
export async function applyMigrations(
  connectionString: string,
  label = "database",
): Promise<void> {
  if (!connectionString) {
    throw new Error(`No connection string configured for ${label}.`);
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    const migrationsDir = path.join(process.cwd(), "db", "migrations");
    const files = (await readdir(migrationsDir))
      .filter((name) => name.endsWith(".sql"))
      .sort();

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
      console.log(
        `${label}: no pending migrations. ${files.length} file(s) already applied.`,
      );
      return;
    }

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
        throw new Error(
          `${label}: ${name} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      console.log(`${label}: applied ${name} (${statements.length} statement(s)).`);
    }
  } finally {
    await client.end();
  }
}
