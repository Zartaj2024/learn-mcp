/**
 * Embeddings turn text into a fixed list of numbers, so pgvector can rank
 * passages by meaning. bge-m3 on Workers AI always returns 1,024 numbers, and
 * the database column is `vector(1024)`, so every helper checks the length and
 * fails loudly rather than storing a vector of the wrong size.
 */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface Embedder {
  /** Model name, shown in tool output so a learner can see what ran. */
  readonly name: string;
  /** Lowest cosine similarity the search accepts before it abstains. */
  readonly threshold: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** Throws on a count or dimension mismatch; never lets a bad vector through. */
export function assertVectors(vectors: number[][], expectedCount: number): void {
  if (vectors.length !== expectedCount) {
    throw new Error(
      `Embedding count mismatch: expected ${expectedCount}, received ${vectors.length}.`,
    );
  }
  vectors.forEach((vector, index) => {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding ${index} has ${vector.length} dimensions; ${EMBEDDING_MODEL} must return ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    if (!vector.every((value) => Number.isFinite(value))) {
      throw new Error(`Embedding ${index} contains a non-finite number.`);
    }
  });
}

/**
 * The real embedder: the Worker's AI binding, the same model that embedded the
 * passages. Questions and passages must use one model, because similarity only
 * means something inside a single model's vector space.
 */
export function workersAiEmbedder(ai: Ai, threshold = 0.55): Embedder {
  return {
    name: EMBEDDING_MODEL,
    threshold,
    async embed(texts) {
      if (texts.length === 0) return [];
      const response = await ai.run(EMBEDDING_MODEL, { text: texts });
      const data = (response as { data?: number[][] }).data;
      if (!Array.isArray(data)) {
        throw new Error(`${EMBEDDING_MODEL} returned no embedding data.`);
      }
      assertVectors(data, texts.length);
      return data;
    },
  };
}

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "to", "of", "and", "or", "for", "in", "on", "at", "by", "with", "from",
  "as", "that", "this", "these", "those", "it", "its", "can", "could",
  "may", "might", "must", "should", "would", "will", "shall", "do", "does",
  "did", "has", "have", "had", "i", "we", "you", "your", "our", "their",
  "they", "he", "she", "not", "no", "if", "then", "than", "so", "such",
  "when", "where", "which", "who", "whom", "whose", "how", "what", "why",
  "all", "any", "each", "more", "most", "some", "there", "about", "into",
]);

/** A tiny, deterministic stemmer so "discounts" and "discount" match. */
function stem(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .map(stem)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

/** FNV-1a: small, fast and stable across runtimes. */
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * A deterministic bag-of-words embedder for unit tests and CI. No network, no
 * Cloudflare login and the same output every run. It is not the real model; it
 * is a stable stand-in that still ranks passages sharing words with a question
 * above unrelated ones, so a regression in passage splitting or the question
 * set shows up without spending a Workers AI call.
 */
export function deterministicTestEmbedder(threshold = 0.3): Embedder {
  return {
    name: "deterministic-test-embedder",
    threshold,
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        for (const token of tokens(text)) {
          vector[hash32(token) % EMBEDDING_DIMENSIONS] += 1;
        }
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
        if (norm === 0) return vector;
        return vector.map((value) => value / norm);
      });
    },
  };
}

/**
 * Pick the embedder per request. Tests set `TEST_EMBEDDER=1` so no remote
 * binding is touched; production uses bge-m3 through the AI binding.
 */
export function selectEmbedder(env: {
  AI: Ai;
  TEST_EMBEDDER?: string;
}): Embedder {
  if (env.TEST_EMBEDDER === "1") return deterministicTestEmbedder();
  return workersAiEmbedder(env.AI);
}
