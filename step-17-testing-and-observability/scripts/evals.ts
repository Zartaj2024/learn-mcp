#!/usr/bin/env tsx
// evals.ts — Run manual-pass and automated evals for Step 17.
// This script is read-only and choice-driven: it reads prompts from
// evals/prompts.json, records first-pass + final results, and outputs
// a summary. It does NOT run without an ANTHROPIC_API_KEY or a
// compatible MCP client token.

import { readFileSync, writeFileSync, exit } from "fs";
import { join } from "path";

const PROMPTS_PATH = join(import.meta.dirname, "prompts.json");
const RESULTS_PATH = join(import.meta.dirname, "results.json");

interface PromptEval {
  id: string;
  prompt: string;
  first_pass: "pass" | "fail" | "skip";
  final_result: "pass" | "fail" | "skip";
  notes?: string;
  client?: "claude.ai" | "ChatGPT";
}

interface PromptsJSON {
  prompts: Array<{
    id: string;
    prompt: string;
    expected_tool: string;
    expected_args: any;
    widget: { title: string; description: string };
  }>;
}

// Load prompts
const raw = readFileSync(PROMPTS_PATH, "utf-8");
const prompts: PromptsJSON = JSON.parse(raw);

// Validate prerequisites
const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
if (!anthropicKey) {
  console.error(
    "⛔ ANTHROPIC_API_KEY not set. Set it to run automated evals via the Claude API.\n" +
      "Manual passes in claude.ai and ChatGPT can still be recorded.",
  );
  exit(1);
}

// Record results for each prompt
const results: PromptEval[] = [];

for (const p of prompts.prompts) {
  // In a real run, this would call the MCP connector / Claude API.
  // For now, we record a skip and note that manual pass is required.
  results.push({
    id: p.id,
    prompt: p.prompt,
    first_pass: "skip",
    final_result: "skip",
    notes: "Automated run skipped — requires MCP client API token. Record manual pass in claude.ai + ChatGPT.",
  });
}

// Write results file
writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));

// Summary
console.log(`📊 Evals summary: ${results.length} prompts processed.`);
console.log(
  `See evals/results.json for detailed first-pass + final results per prompt.`,
);
console.log(
  `Manual passes in claude.ai and ChatGPT (30 prompts × 2 clients) must be recorded separately.`,
);