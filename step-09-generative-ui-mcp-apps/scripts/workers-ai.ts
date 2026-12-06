import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import type { Embedder } from "../src/embeddings";
import { assertVectors, EMBEDDING_MODEL } from "../src/embeddings";
import type { Dotenv } from "./migrations-lib";

const require = createRequire(import.meta.url);
const AI_URL = "https://api.cloudflare.com/client/v4/accounts";

export interface AiCredentials {
  accountId: string;
  token: string;
}

/** A clear error instead of a half-empty .dev.vars being used by accident. */
function required(values: Dotenv, key: string, hint: string): string {
  const value = process.env[key] ?? values[key];
  if (!value || value.startsWith("replace-with")) {
    throw new Error(`${key} is missing. ${hint}`);
  }
  return value;
}

/**
 * `wrangler auth token` returns the OAuth token from the Wrangler login, which
 * already has the AI scope. We use it only when WORKERS_AI_API_TOKEN is not
 * set, so a learner can either paste a dedicated token into .dev.vars or just
 * stay logged in to Wrangler. Neither path puts a token in git.
 */
function wranglerToken(): string {
  try {
    const bin = require.resolve("wrangler/bin/wrangler.js");
    const output = execFileSync(process.execPath, [bin, "auth", "token"], {
      encoding: "utf8",
      timeout: 30_000,
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    return output.at(-1) ?? "";
  } catch {
    return "";
  }
}

/**
 * Read the account ID and token for the Workers AI REST API. The token is
 * deliberately named WORKERS_AI_API_TOKEN, not CLOUDFLARE_API_TOKEN, because
 * Wrangler also reads CLOUDFLARE_API_TOKEN for deploys.
 */
export function resolveAiCredentials(values: Dotenv): AiCredentials {
  const accountId = required(
    values,
    "CLOUDFLARE_ACCOUNT_ID",
    "Copy it from `npx wrangler whoami` or the Cloudflare dashboard URL.",
  );
  const token =
    process.env.WORKERS_AI_API_TOKEN ??
    values.WORKERS_AI_API_TOKEN ??
    wranglerToken();
  if (!token) {
    throw new Error(
      "No Workers AI token found. Add WORKERS_AI_API_TOKEN to your git-ignored .dev.vars, or run `npx wrangler login`.",
    );
  }
  return { accountId, token };
}

/** One REST call; bge-m3 returns one vector per input string, in order. */
async function embedBatch(
  credentials: AiCredentials,
  texts: string[],
): Promise<number[][]> {
  const response = await fetch(
    `${AI_URL}/${credentials.accountId}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    },
  );

  const body = (await response.json()) as {
    success?: boolean;
    errors?: Array<{ message?: string }>;
    result?: { data?: number[][] };
  };
  if (!response.ok || body.success === false) {
    const detail = body.errors?.map((error) => error.message).join("; ");
    throw new Error(
      `Workers AI returned ${response.status}${detail ? `: ${detail}` : "."}`,
    );
  }
  const data = body.result?.data;
  if (!Array.isArray(data)) {
    throw new Error(`${EMBEDDING_MODEL} returned no embedding data.`);
  }
  assertVectors(data, texts.length);
  return data;
}

/**
 * The same model the Worker uses, called over REST so a one-off script can
 * load or measure passages without being deployed. Batches keep requests
 * small; a failure stops the run instead of storing a partial corpus.
 */
export function restEmbedder(
  credentials: AiCredentials,
  threshold: number,
  batchSize = 20,
): Embedder {
  return {
    name: EMBEDDING_MODEL,
    threshold,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        vectors.push(...(await embedBatch(credentials, batch)));
      }
      return vectors;
    },
  };
}
