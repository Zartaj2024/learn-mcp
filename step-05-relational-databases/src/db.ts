import { neon } from "@neondatabase/serverless";

export interface QueryRow {
  [column: string]: unknown;
}

/** A tiny query interface so the MCP server can be tested without a network. */
export interface Db {
  query<T extends QueryRow = QueryRow>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
}

function normalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  return value;
}

function normalizeRow(row: QueryRow): QueryRow {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [column, normalize(value)]),
  );
}

/**
 * Neon's fetch-based query function keeps the Worker stateless: each request
 * creates the client and sends fixed SQL with bound parameters.
 */
export function neonDb(connectionString: string): Db {
  const sql = neon(connectionString);
  return {
    async query<T extends QueryRow = QueryRow>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> {
      const rows = await sql.query(text, params as never[]);
      return rows.map((row) => normalizeRow(row as QueryRow)) as T[];
    },
  };
}
