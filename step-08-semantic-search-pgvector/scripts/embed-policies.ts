import { forTenant, pgDb } from "../src/db";
import { POLICY_DOCUMENTS, type PolicyCompany } from "../src/policies";
import { replacePolicyDocument, toVectorLiteral } from "../src/retrieval";
import { readDevVars } from "./migrations-lib";
import { resolveAiCredentials, restEmbedder } from "./workers-ai";

/**
 * Load the teaching policies and product descriptions into each company's
 * database. This runs on the learner's machine, calls Workers AI over REST and
 * writes through the same connector role and the same per-tenant transaction
 * the Worker uses, so loading data proves the row-level security path rather
 * than bypassing it.
 */
interface Target {
  label: string;
  company: PolicyCompany;
  connectionString: string;
  orgId: string;
}

const values = await readDevVars();

function connection(key: string): string {
  const value = process.env[key] ?? values[key];
  if (!value || value.startsWith("postgresql://owner")) {
    throw new Error(
      `${key} is missing. Run the step 8 migrations first and put the connector URL in .dev.vars.`,
    );
  }
  return value;
}

function orgId(key: string): string {
  const value = process.env[key] ?? values[key];
  if (!value || value.startsWith("replace-with")) {
    throw new Error(`${key} is missing. It is the signed-in company's org ID.`);
  }
  return value;
}

const targets: Target[] = [
  {
    label: "shared company",
    company: "shared",
    connectionString: connection("DATABASE_URL"),
    orgId: orgId("SEED_ORG_ID"),
  },
  {
    label: "enterprise company",
    company: "enterprise",
    connectionString: connection("ENTERPRISE_DATABASE_URL"),
    orgId: orgId("ENTERPRISE_ORG_ID"),
  },
];

const credentials = resolveAiCredentials(values);
const embedder = restEmbedder(credentials, 0.55);

for (const target of targets) {
  const db = pgDb(target.connectionString);

  let passages = 0;
  for (const document of POLICY_DOCUMENTS[target.company]) {
    const result = await replacePolicyDocument(db, target.orgId, embedder, {
      documentId: document.documentId,
      title: document.title,
      content: document.content,
    });
    passages += result.passages;
    console.log(
      `${target.label}: ${result.documentId} -> ${result.passages} passage(s).`,
    );
  }

  const products = await forTenant(db, target.orgId, async (tx) => {
    const rows = await tx.query<{ productId: string; description: string }>(
      `SELECT product_id AS "productId", description
       FROM sales.products
       WHERE org_id = $1 AND description IS NOT NULL
       ORDER BY product_id`,
      [target.orgId],
    );
    if (rows.length === 0) return 0;

    const vectors = await embedder.embed(
      rows.map((row) => row.description),
    );
    for (let index = 0; index < rows.length; index += 1) {
      await tx.query(
        `UPDATE sales.products
         SET description_embedding = $1::vector
         WHERE org_id = $2 AND product_id = $3`,
        [
          toVectorLiteral(vectors[index]),
          target.orgId,
          rows[index].productId,
        ],
      );
    }
    return rows.length;
  });

  console.log(
    `${target.label}: ${passages} passage(s) and ${products} product description(s) embedded with ${embedder.name}.`,
  );
}
