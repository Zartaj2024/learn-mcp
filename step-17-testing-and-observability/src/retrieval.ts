import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { confirmationFields } from "./confirmation";
import { forTenant, type Db } from "./db";
import { assertVectors, type Embedder } from "./embeddings";
import { splitIntoPassages } from "./policies";
import { isAdmin } from "./tenancy";
import type { TenantContext } from "./types";

/** Keep a document small enough to embed and replace in one transaction. */
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_PASSAGES = 200;
export const DEFAULT_SEARCH_LIMIT = 3;
export const DEFAULT_PRODUCT_LIMIT = 5;

const ABSTAIN_MESSAGE =
  "The company's policy documents do not cover this question. Tell the user the policies don't cover it and suggest asking a manager; do not guess or use general knowledge.";

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const citationSchema = z.object({
  documentId: z.string(),
  source: z.string(),
  title: z.string(),
  line: z.number().int().positive(),
  content: z.string(),
  similarity: z.number(),
});

const productMatchSchema = z.object({
  productId: z.string(),
  name: z.string(),
  description: z.string(),
  similarity: z.number(),
});

interface ProductRow {
  [column: string]: unknown;
  productId: string;
  name: string;
  description: string;
  similarity: number;
}

const searchSchema = z.object({
  question: z.string().min(1).max(1_000),
  limit: z.number().int().min(1).max(5).optional(),
});

const productSearchSchema = z.object({
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(10).optional(),
});

const addDocumentSchema = z
  .object({
    documentId: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^[a-z0-9][a-z0-9-]*$/,
        "Use lowercase letters, numbers and hyphens, for example returns-eu.",
      ),
    title: z.string().min(1).max(200),
    content: z
      .string()
      .min(1)
      .max(MAX_DOCUMENT_CHARS + 1, "The document is too large."),
  })
  .extend(confirmationFields);

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

function toolError(message: string) {
  return { content: textContent(message), isError: true as const };
}

/** pgvector accepts a vector as a text literal; this is the one place we build it. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => value.toFixed(8)).join(",")}]`;
}

function roundSimilarity(value: unknown): number {
  return Math.round(Number(value ?? 0) * 10_000) / 10_000;
}

interface PolicyRow {
  [column: string]: unknown;
  documentId: string;
  source: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

const searchSql = `
  SELECT p.document_id AS "documentId", d.source, d.title, p.line, p.content,
         (1 - (p.embedding <=> $1::vector))::float8 AS similarity
  FROM sales.policy_passages AS p
  JOIN sales.policy_documents AS d
    ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $2
    AND (1 - (p.embedding <=> $1::vector)) >= $3
  ORDER BY p.embedding <=> $1::vector
  LIMIT $4
`;

const productSql = `
  SELECT product_id AS "productId", name, description,
         (1 - (description_embedding <=> $1::vector))::float8 AS similarity
  FROM sales.products
  WHERE org_id = $2 AND description_embedding IS NOT NULL
  ORDER BY description_embedding <=> $1::vector
  LIMIT $3
`;

const upsertDocumentSql = `
  INSERT INTO sales.policy_documents (org_id, document_id, title, source, updated_at)
  VALUES ($1, $2, $3, $4, now())
  ON CONFLICT (org_id, document_id)
  DO UPDATE SET title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now()
`;

const deletePassagesSql = `
  DELETE FROM sales.policy_passages WHERE org_id = $1 AND document_id = $2
`;

const insertPassageSql = `
  INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding)
  VALUES ($1, $2, $3, $4, $5::vector)
`;

/** Search only this company's passages. The company comes from the token. */
export async function searchPolicyPassages(
  db: Db,
  orgId: string,
  embedder: Embedder,
  question: string,
  limit = DEFAULT_SEARCH_LIMIT,
): Promise<{ passages: PolicyRow[]; threshold: number }> {
  const [vector] = await embedder.embed([question]);
  assertVectors([vector], 1);

  const rows = await forTenant(db, orgId, (tx) =>
    tx.query<PolicyRow>(searchSql, [
      toVectorLiteral(vector),
      orgId,
      embedder.threshold,
      limit,
    ]),
  );

  return {
    passages: rows.map((row) => ({
      ...row,
      line: Number(row.line),
      similarity: roundSimilarity(row.similarity),
    })),
    threshold: embedder.threshold,
  };
}

/** Find products by the meaning of their descriptions, within one company. */
export async function findProductsByMeaning(
  db: Db,
  orgId: string,
  embedder: Embedder,
  query: string,
  limit = DEFAULT_PRODUCT_LIMIT,
) {
  const [vector] = await embedder.embed([query]);
  assertVectors([vector], 1);

  const rows = await forTenant(db, orgId, (tx) =>
    tx.query<ProductRow>(productSql, [
      toVectorLiteral(vector),
      orgId,
      limit,
    ]),
  );

  return rows.map((row) => ({
    ...row,
    similarity: roundSimilarity(row.similarity),
  }));
}

export interface AddPolicyInput {
  documentId: string;
  title: string;
  content: string;
}

export interface AddPolicyResult {
  documentId: string;
  title: string;
  passages: number;
  model: string;
}

/**
 * Replace one document for one company in a single transaction: the old
 * passages are deleted and the new ones inserted together, so a reader never
 * sees half an update. Embedding happens before the transaction so a slow model
 * call does not hold a database connection.
 */
export async function replacePolicyDocument(
  db: Db,
  orgId: string,
  embedder: Embedder,
  input: AddPolicyInput,
): Promise<AddPolicyResult> {
  const passages = splitIntoPassages(input.content, input.documentId);
  if (passages.length === 0) {
    throw new Error("The document has no rules. Put one rule on each line.");
  }
  if (passages.length > MAX_PASSAGES) {
    throw new Error(
      `The document has ${passages.length} rules; the limit is ${MAX_PASSAGES}. Split it into smaller documents.`,
    );
  }

  const vectors = await embedder.embed(passages.map((passage) => passage.content));
  assertVectors(vectors, passages.length);

  await forTenant(db, orgId, async (tx) => {
    await tx.query(upsertDocumentSql, [
      orgId,
      input.documentId,
      input.title,
      `${input.documentId}.md`,
    ]);
    await tx.query(deletePassagesSql, [orgId, input.documentId]);
    for (let index = 0; index < passages.length; index += 1) {
      const passage = passages[index];
      await tx.query(insertPassageSql, [
        orgId,
        input.documentId,
        passage.line,
        passage.content,
        toVectorLiteral(vectors[index]),
      ]);
    }
  });

  return {
    documentId: input.documentId,
    title: input.title,
    passages: passages.length,
    model: embedder.name,
  };
}

/** Register the three retrieval tools. The company is never an input. */
export function registerRetrievalTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  embedder: Embedder,
): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies by meaning",
      description:
        "Search this company's sales policy documents by meaning. Returns up to three passages, each with its document, line and similarity, or abstained: true when nothing is close enough. Always cite the document and line in your answer. Use for discount, returns and credit-term questions phrased in the user's own words.",
      inputSchema: searchSchema,
      outputSchema: z.object({
        question: z.string(),
        model: z.string(),
        threshold: z.number(),
        abstained: z.boolean(),
        message: z.string(),
        passages: z.array(citationSchema),
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("search_sales_policy", searchSchema, async ({ question, limit }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      const { passages, threshold } = await searchPolicyPassages(
        db,
        tenant.orgId,
        embedder,
        question,
        limit ?? DEFAULT_SEARCH_LIMIT,
      );

      if (passages.length === 0) {
        return {
          content: textContent(ABSTAIN_MESSAGE),
          structuredContent: {
            question,
            model: embedder.name,
            threshold,
            abstained: true,
            message: ABSTAIN_MESSAGE,
            passages: [],
          },
        };
      }

      const message = [
        `Found ${passages.length} passage(s). Cite the document and line in your answer:`,
        ...passages.map(
          (passage) =>
            `- ${passage.source} line ${passage.line} (similarity ${passage.similarity}): ${passage.content}`,
        ),
      ].join("\n");

      return {
        content: textContent(message),
        structuredContent: {
          question,
          model: embedder.name,
          threshold,
          abstained: false,
          message,
          passages,
        },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find products by the meaning of their descriptions, scoped to this company. Use for questions such as 'something for keeping vaccines cold' or 'a display for video calls'. Cite the product name and description you use.",
      inputSchema: productSearchSchema,
      outputSchema: z.object({
        query: z.string(),
        model: z.string(),
        products: z.array(productMatchSchema),
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("find_products", productSearchSchema, async ({ query, limit }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      const products = await findProductsByMeaning(
        db,
        tenant.orgId,
        embedder,
        query,
        limit ?? DEFAULT_PRODUCT_LIMIT,
      );

      const message =
        products.length === 0
          ? "No products matched this description."
          : [
              `Found ${products.length} product(s) by meaning:`,
              ...products.map(
                (product) =>
                  `- ${product.name} (similarity ${product.similarity}): ${product.description}`,
              ),
            ].join("\n");

      return {
        content: textContent(message),
        structuredContent: { query, model: embedder.name, products },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admin only)",
      description:
        "Admin only. Replace one policy document for this company. The content is split into one passage per line, embedded with the same model as the search, and stored atomically, replacing the previous version of that document. Use one rule per line.",
      inputSchema: addDocumentSchema,
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        passages: z.number().int().positive(),
        model: z.string(),
      }),
      annotations: writeAnnotations,
    },
    withToolTracing("add_policy_document", addDocumentSchema, async ({ documentId, title, content }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      if (!isAdmin(tenant)) {
        return toolError(
          "Only an admin or owner can add a policy document for this company.",
        );
      }
      if (content.length > MAX_DOCUMENT_CHARS) {
        return toolError(
          `The document is too large: ${content.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`,
        );
      }

      try {
        const result = await replacePolicyDocument(db, tenant.orgId, embedder, {
          documentId,
          title,
          content,
        });
        return {
          content: textContent(
            `Replaced ${result.documentId} with ${result.passages} passage(s). Future searches for this company use the new version.`,
          ),
          structuredContent: result,
        };
      } catch (error) {
        return toolError(
          error instanceof Error ? error.message : "The document could not be stored.",
        );
      }
    }, productionAdapter, () => tenant),
  );
}
