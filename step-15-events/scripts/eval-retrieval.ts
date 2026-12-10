import { readFile } from "node:fs/promises";
import path from "node:path";
import { pgDb } from "../src/db";
import {
  deterministicTestEmbedder,
  type Embedder,
} from "../src/embeddings";
import {
  POLICY_DOCUMENTS,
  splitIntoPassages,
  type PolicyCompany,
} from "../src/policies";
import { searchPolicyPassages } from "../src/retrieval";
import { readDevVars } from "./migrations-lib";
import { resolveAiCredentials, restEmbedder } from "./workers-ai";

/**
 * Measure retrieval against a fixed question set.
 *
 * Default (CI) mode uses the deterministic test embedder and the same policy
 * files `npm run embed` loads. It needs no network and no database, yet it
 * still catches a dropped question, a changed passage split, a broken
 * threshold or a question set that stopped abstaining.
 *
 * `--real` mode calls bge-m3 through Workers AI and runs the actual SQL against
 * Neon, so a learner can tune the real threshold before deploying. It reads
 * the connector URLs and company IDs from the git-ignored .dev.vars.
 */
interface ExpectedCitation {
  documentId: string;
  line: number;
}

interface Question {
  company: PolicyCompany;
  question: string;
  expect: ExpectedCitation | { abstain: true };
}

interface EvalFile {
  baseline: { foundInTop3: number; abstentions: number };
  thresholds: { test: number; real: number };
  questions: Question[];
}

interface Passage {
  documentId: string;
  line: number;
  content: string;
  vector: number[];
  score: number;
}

const evalFile = JSON.parse(
  await readFile(path.join(process.cwd(), "evals", "retrieval.json"), "utf8"),
) as EvalFile;

const real = process.argv.includes("--real") || process.env.EVAL_REAL === "1";
const threshold = real ? evalFile.thresholds.real : evalFile.thresholds.test;

function isAbstain(
  expected: ExpectedCitation | { abstain: true },
): expected is { abstain: true } {
  return "abstain" in expected;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let index = 0; index < a.length; index += 1) dot += a[index] * b[index];
  return dot;
}

/** Build the same passages `npm run embed` splits, with the test embedder. */
async function buildCorpus(
  company: PolicyCompany,
  embedder: Embedder,
): Promise<Passage[]> {
  const passages = POLICY_DOCUMENTS[company].flatMap((document) =>
    splitIntoPassages(document.content, document.documentId),
  );
  const vectors = await embedder.embed(
    passages.map((passage) => passage.content),
  );
  return passages.map((passage, index) => ({
    ...passage,
    vector: vectors[index],
    score: 0,
  }));
}

function rank(passages: Passage[], questionVector: number[]): Passage[] {
  return passages
    .map((passage) => ({
      ...passage,
      score: cosine(questionVector, passage.vector),
    }))
    .filter((passage) => passage.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

async function runTestMode(): Promise<void> {
  const embedder = deterministicTestEmbedder(threshold);
  const corpus = new Map<PolicyCompany, Passage[]>();
  for (const company of ["shared", "enterprise"] as const) {
    corpus.set(company, await buildCorpus(company, embedder));
  }

  let found = 0;
  let abstained = 0;
  let answerable = 0;
  let offTopic = 0;

  for (const item of evalFile.questions) {
    const passages = corpus.get(item.company) ?? [];
    const [vector] = await embedder.embed([item.question]);
    const ranked = rank(passages, vector);

    if (isAbstain(item.expect)) {
      offTopic += 1;
      const correct = ranked.length === 0;
      if (correct) abstained += 1;
      console.log(
        `${correct ? "PASS" : "FAIL"} ${item.company} abstain: ${item.question}${
          correct
            ? ""
            : ` (top match ${ranked[0]?.documentId} line ${ranked[0]?.line}, score ${ranked[0]?.score.toFixed(3)})`
        }`,
      );
      continue;
    }

    answerable += 1;
    const hit = ranked.find(
      (passage) =>
        passage.documentId === item.expect.documentId &&
        passage.line === item.expect.line,
    );
    if (hit) found += 1;
    console.log(
      `${hit ? "PASS" : "FAIL"} ${item.company} ${item.expect.documentId}:${item.expect.line}: ${item.question}${
        hit
          ? ` (score ${hit.score.toFixed(3)})`
          : ` (top: ${
              ranked
                .map((passage) => `${passage.documentId}:${passage.line}`)
                .join(", ") || "none above threshold"
            })`
      }`,
    );
  }

  report({
    mode: `test embedder (${embedder.name})`,
    threshold,
    found,
    answerable,
    abstained,
    offTopic,
  });
}

async function runRealMode(): Promise<void> {
  const values = await readDevVars();
  const credentials = resolveAiCredentials(values);
  const embedder = restEmbedder(credentials, threshold);

  const targets: Record<
    PolicyCompany,
    { db: ReturnType<typeof pgDb>; orgId: string }
  > = {
    shared: {
      db: pgDb(values.DATABASE_URL),
      orgId: values.SEED_ORG_ID,
    },
    enterprise: {
      db: pgDb(values.ENTERPRISE_DATABASE_URL),
      orgId: values.ENTERPRISE_ORG_ID,
    },
  };

  let found = 0;
  let abstained = 0;
  let answerable = 0;
  let offTopic = 0;

  for (const item of evalFile.questions) {
    const target = targets[item.company];
    const { passages } = await searchPolicyPassages(
      target.db,
      target.orgId,
      embedder,
      item.question,
      3,
    );

    if (isAbstain(item.expect)) {
      offTopic += 1;
      const correct = passages.length === 0;
      if (correct) abstained += 1;
      console.log(
        `${correct ? "PASS" : "FAIL"} ${item.company} abstain: ${item.question}${
          correct
            ? ""
            : ` (top match ${passages[0]?.documentId} line ${passages[0]?.line}, similarity ${passages[0]?.similarity})`
        }`,
      );
      continue;
    }

    answerable += 1;
    const hit = passages.find(
      (passage) =>
        passage.documentId === item.expect.documentId &&
        passage.line === item.expect.line,
    );
    if (hit) found += 1;
    console.log(
      `${hit ? "PASS" : "FAIL"} ${item.company} ${item.expect.documentId}:${item.expect.line}: ${item.question}${
        hit
          ? ` (similarity ${hit.similarity})`
          : ` (top: ${
              passages
                .map((passage) => `${passage.documentId}:${passage.line}`)
                .join(", ") || "none above threshold"
            })`
      }`,
    );
  }

  report({
    mode: `Workers AI (${embedder.name})`,
    threshold,
    found,
    answerable,
    abstained,
    offTopic,
  });
}

function report(summary: {
  mode: string;
  threshold: number;
  found: number;
  answerable: number;
  abstained: number;
  offTopic: number;
}): void {
  const baseline = evalFile.baseline;
  console.log(
    `\n${summary.mode}, threshold ${summary.threshold}: found in top 3 ${summary.found}/${summary.answerable}, correct abstentions ${summary.abstained}/${summary.offTopic}.`,
  );
  console.log(
    `Baseline: found in top 3 ${baseline.foundInTop3}/${summary.answerable}, correct abstentions ${baseline.abstentions}/${summary.offTopic}.`,
  );

  if (
    summary.found < baseline.foundInTop3 ||
    summary.abstained < baseline.abstentions
  ) {
    console.error("Retrieval dropped below the baseline; failing the build.");
    process.exitCode = 1;
  }
}

if (real) {
  await runRealMode();
} else {
  await runTestMode();
}
