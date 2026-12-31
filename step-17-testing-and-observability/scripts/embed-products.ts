import { pathToFileURL } from "node:url";

import { forTenant, pgDb } from "../src/db";
import { assertVectors, EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../src/embeddings";
import { readDevVars } from "./migrations-lib";
import { resolveAiCredentials, restEmbedder } from "./workers-ai";

/** pgvector accepts a vector as a text literal; same format as src/retrieval.ts. */
function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => value.toFixed(8)).join(",")}]`;
}

/**
 * Single-tenant product embedding job (Step 17).
 * Safety: approved org only, app_connector only, read-only preflights before AI,
 * tenant-scoped transaction for updates, rollback on any failure.
 * Updates only sales.products.description_embedding.
 */
const APPROVED_TARGET_ORG_ID = "8eaf5ef5-5c09-461d-8fc9-2aa6b999f7fa";
const EXPECTED_PRODUCT_IDS = [
  "P-CHAIR",
  "P-DESK",
  "P-KEYBOARD",
  "P-LAPTOP",
  "P-MONITOR",
  "P-MOUSE",
  "P-NOTEBOOK",
  "P-PEN",
] as const;

type ExpectedProductId = (typeof EXPECTED_PRODUCT_IDS)[number];

interface ProductRow {
  [key: string]: unknown;
  productId: string;
  name: string;
  description: string | null;
}

function requiredEnv(values: Record<string, string>, name: string): string {
  const value = process.env[name] ?? values[name];
  if (!value || value.includes("replace-with")) {
    throw new Error(`${name} is missing or placeholder.`);
  }
  return value;
}

function resolveTargetOrgId(values: Record<string, string>): string {
  const value = process.env.TARGET_ORG_ID ?? values.TARGET_ORG_ID;
  if (!value || value.includes("replace-with")) {
    throw new Error("TARGET_ORG_ID is missing or placeholder.");
  }
  if (value === "org-demo") {
    throw new Error("TARGET_ORG_ID must not be org-demo.");
  }
  if (value !== APPROVED_TARGET_ORG_ID) {
    throw new Error(
      `TARGET_ORG_ID is unexpected. This script is approved only for ${APPROVED_TARGET_ORG_ID}.`,
    );
  }
  return value;
}

function sameIds(actual: string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((id, index) => id === expected[index])
  );
}

async function main(): Promise<void> {
  const values = await readDevVars();
  const targetOrgId = resolveTargetOrgId(values);
  const connectionString = requiredEnv(values, "DATABASE_URL"); // connector/app_connector only

  // Never use owner/enterprise connection env vars for this job.
  void process.env.ENTERPRISE_DATABASE_URL;
  void process.env.ENTERPRISE_ORG_ID;
  void process.env.MIGRATION_DATABASE_URL;

  const db = pgDb(connectionString);

  // Read-only DB identity preflight (before any Workers AI call).
  const identityRows = await db.query<{
    database_name: string;
    database_user: string;
    current_schema: string;
  }>(
    `SELECT current_database() AS database_name,
            current_user AS database_user,
            current_schema() AS current_schema`,
  );
  const identity = identityRows[0];
  if (
    !identity ||
    identity.database_name !== "neondb" ||
    identity.database_user !== "app_connector" ||
    identity.current_schema !== "public"
  ) {
    throw new Error(
      `DB identity preflight failed (expected neondb/app_connector/public). Got database=${identity?.database_name ?? "?"}, user=${identity?.database_user ?? "?"}, schema=${identity?.current_schema ?? "?"}.`,
    );
  }

  // Read-only tenant-scoped preflight (before any Workers AI call).
  const preflightRows = await forTenant(db, targetOrgId, async (tx) =>
    tx.query<ProductRow>(
      `SELECT product_id AS "productId", name, description
       FROM sales.products
       WHERE org_id = $1
       ORDER BY product_id`,
      [targetOrgId],
    ),
  );

  const preflightIds = preflightRows.map((row) => row.productId);
  if (!sameIds(preflightIds, EXPECTED_PRODUCT_IDS)) {
    throw new Error(
      `Unexpected product set. Expected: ${EXPECTED_PRODUCT_IDS.join(", ")}. Got: ${preflightIds.join(", ") || "(none)"}.`,
    );
  }

  const missingDescriptions = preflightRows.filter(
    (row) => typeof row.description !== "string" || row.description.trim().length === 0,
  );
  if (missingDescriptions.length > 0) {
    throw new Error(
      `Missing/empty descriptions for: ${missingDescriptions.map((row) => row.productId).join(", ")}.`,
    );
  }

  // Capture exact descriptions used for embedding (by product id).
  const descriptionsForEmbedding = new Map<ExpectedProductId, string>();
  for (const row of preflightRows) {
    descriptionsForEmbedding.set(row.productId as ExpectedProductId, row.description as string);
  }
  const orderedIds = [...EXPECTED_PRODUCT_IDS];
  const orderedDescriptions = orderedIds.map((id) => {
    const description = descriptionsForEmbedding.get(id);
    if (typeof description !== "string") {
      throw new Error(`Missing description capture for ${id}.`);
    }
    return description;
  });

  // Resolve Workers AI credentials only after DB/target preflights pass.
  const embedder = restEmbedder(resolveAiCredentials(values), 0.55);
  const vectors = await embedder.embed(orderedDescriptions);
  assertVectors(vectors, orderedDescriptions.length);
  for (const [index, vector] of vectors.entries()) {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Invalid embedding dimension at index ${index}: ${vector.length} (expected ${EMBEDDING_DIMENSIONS}).`,
      );
    }
  }

  await forTenant(db, targetOrgId, async (tx) => {
    // Re-check inside transaction before update; abort on any description drift.
    const currentRows = await tx.query<ProductRow>(
      `SELECT product_id AS "productId", name, description
       FROM sales.products
       WHERE org_id = $1
       ORDER BY product_id`,
      [targetOrgId],
    );

    const currentIds = currentRows.map((row) => row.productId);
    if (!sameIds(currentIds, EXPECTED_PRODUCT_IDS)) {
      throw new Error("Target product set changed before update; aborting.");
    }

    for (const row of currentRows) {
      const expectedDescription = descriptionsForEmbedding.get(row.productId as ExpectedProductId);
      if (typeof expectedDescription !== "string") {
        throw new Error(`Unexpected product id during update: ${row.productId}.`);
      }
      if (row.description !== expectedDescription) {
        throw new Error(`Description changed before update for ${row.productId}; aborting.`);
      }
    }

    for (let index = 0; index < orderedIds.length; index += 1) {
      const productId = orderedIds[index];
      const vector = vectors[index];
      const updated = await tx.query<{ productId: string }>(
        `UPDATE sales.products
         SET description_embedding = $2::vector
         WHERE org_id = $1
           AND product_id = $3
           AND description = $4
         RETURNING product_id AS "productId"`,
        [targetOrgId, toVectorLiteral(vector), productId, descriptionsForEmbedding.get(productId)],
      );
      if (updated.length !== 1) {
        throw new Error(`Expected to update 1 row for ${productId}, updated ${updated.length}.`);
      }
    }

    // Post-check inside same transaction before commit.
    const postRows = await tx.query<{
      productId: string;
      description: string | null;
      dims: number | null;
    }>(
      `SELECT product_id AS "productId",
              description,
              CASE WHEN description_embedding IS NOT NULL THEN vector_dims(description_embedding) END AS dims
       FROM sales.products
       WHERE org_id = $1
       ORDER BY product_id`,
      [targetOrgId],
    );

    if (!sameIds(postRows.map((row) => row.productId), EXPECTED_PRODUCT_IDS)) {
      throw new Error("Post-check failed: unexpected product set.");
    }
    for (const row of postRows) {
      const expectedDescription = descriptionsForEmbedding.get(row.productId as ExpectedProductId);
      if (row.description !== expectedDescription) {
        throw new Error(`Post-check failed: description mismatch for ${row.productId}.`);
      }
      if (row.dims !== EMBEDDING_DIMENSIONS) {
        throw new Error(`Post-check failed: embedding dims for ${row.productId} = ${String(row.dims)}.`);
      }
    }
  });

  console.log(`Embedded ${orderedIds.length} product descriptions for target org ${targetOrgId}.`);
  console.log(`Model: ${EMBEDDING_MODEL} (${EMBEDDING_DIMENSIONS} dims)`);
  console.log(`Products: ${orderedIds.join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
