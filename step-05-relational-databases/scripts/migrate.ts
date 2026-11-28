import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { neon } from "@neondatabase/serverless";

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
    // The deployed Worker uses a secret instead, so a local file is optional.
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
const connectionString = process.env.DATABASE_URL ?? values.DATABASE_URL;
if (!connectionString) {
  throw new Error(
    "DATABASE_URL is missing. Put it in .dev.vars or export it before running db:migrate.",
  );
}

const sql = neon(connectionString);
const migrationsDir = path.join(process.cwd(), "db", "migrations");
const files = (await readdir(migrationsDir))
  .filter((name) => name.endsWith(".sql"))
  .sort();

await sql.query(
  `CREATE TABLE IF NOT EXISTS public.step05_migrations (
     name text PRIMARY KEY,
     applied_at timestamptz NOT NULL DEFAULT now()
   )`,
);

const appliedRows = await sql.query<{ name: string }>(
  "SELECT name FROM public.step05_migrations",
);
const applied = new Set(appliedRows.map((row) => row.name));
const pending = files.filter((name) => !applied.has(name));

if (pending.length === 0) {
  console.log(`No pending migrations. ${files.length} file(s) already applied.`);
} else {
  for (const name of pending) {
    const text = await readFile(path.join(migrationsDir, name), "utf8");
    const statements = splitSql(text);
    await sql.transaction((tx) => [
      ...statements.map((statement) => tx.query(statement)),
      tx.query("INSERT INTO public.step05_migrations (name) VALUES ($1)", [name]),
    ]);
    console.log(`Applied ${name} (${statements.length} statement(s)).`);
  }
}
