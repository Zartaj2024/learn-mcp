import { Client } from "pg";

export interface QueryRow {
  [column: string]: unknown;
}

/**
 * The data interface every tool uses. `transaction` sets the company for one
 * Postgres transaction only, so a pooled connection never keeps it.
 */
export interface Db {
  query<T extends QueryRow = QueryRow>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
  transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T>;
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

async function runQuery<T extends QueryRow>(
  client: Client,
  text: string,
  params: unknown[],
): Promise<T[]> {
  const result = await client.query(text, params as never[]);
  return result.rows.map((row) => normalizeRow(row as QueryRow)) as T[];
}

async function withClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * The one helper every tool uses. It opens a transaction, tells Postgres which
 * company this call belongs to, runs the work, and commits.
 */
export function forTenant<T>(
  db: Db,
  orgId: string,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  return db.transaction(orgId, fn);
}

/**
 * Hyperdrive in production and the dev branch locally both hand us a normal
 * Postgres connection string. A client per call keeps the Worker stateless;
 * Hyperdrive (or Neon) pools the expensive TCP connections underneath.
 */
export function pgDb(connectionString: string): Db {
  if (!connectionString) {
    throw new Error("No Postgres connection string is configured.");
  }

  return {
    query(text, params = []) {
      return withClient(connectionString, (client) =>
        runQuery(client, text, params),
      );
    },

    transaction(orgId, fn) {
      return withClient(connectionString, async (client) => {
        await client.query("BEGIN");
        try {
          // `true` makes the setting transaction-local. It is cleared on
          // COMMIT or ROLLBACK, so the next user of this connection sees null.
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            orgId,
          ]);

          const tx: Db = {
            query(text, params = []) {
              return runQuery(client, text, params);
            },
            transaction(_nestedOrgId, nested) {
              // Nested calls join the open transaction instead of starting a
              // second one on a different connection.
              return nested(tx);
            },
          };

          const result = await fn(tx);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
      });
    },
  };
}
