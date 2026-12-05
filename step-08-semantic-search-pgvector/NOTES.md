# Step 08 notes — search by meaning with pgvector

Live server: https://learn-mcp-step-08.zartajalichanna25.workers.dev/mcp

## What changed from Step 7

Step 8 keeps Step 7's tenant model and adds retrieval inside it:

- The Worker is renamed `learn-mcp-step-08` and gets its own D1 database, KV
  namespace, Neon branches and Hyperdrive configs, so earlier steps stay live.
- pgvector is enabled in the same Neon database and the same `sales` schema.
- `sales.policy_documents` and `sales.policy_passages` hold the teaching
  policies and their `vector(1024)` embeddings. Both tables have forced
  row-level security with `USING` and `WITH CHECK`.
- `sales.products` gains a plain-language `description` and a
  `description_embedding vector(1024)` column, so products can be found by
  meaning as well as by name.
- Three tools are added: `search_sales_policy`, `find_products` and the
  admin-only `add_policy_document`.
- `npm run embed` loads the policies and product descriptions with bge-m3.
- `evals/retrieval.json` and `npm run eval:retrieval` measure retrieval; the
  GitHub Actions workflow fails the build when top-three hits or abstentions
  drop below the baseline.
- Unit tests use a deterministic test embedder with `remoteBindings: false`, so
  CI needs no Cloudflare login and no network.

## How search works

1. The MCP client sends the question to `search_sales_policy`.
2. The Worker embeds the question with `@cf/baai/bge-m3` through the `AI`
   binding and checks that the result has 1,024 finite numbers.
3. `forTenant` opens one transaction, sets `app.tenant_id` from the verified
   token, and runs the similarity query. The company is never a tool input.
4. pgvector ranks the company's passages with cosine distance (`<=>`), keeps
   the top three, and returns each with `documentId`, `source`, `title`, `line`,
   `content` and `similarity`.
5. If nothing reaches the threshold (0.55 with the real model), the tool returns
   `abstained: true`, an empty passage list and a message telling the model to
   say the policies do not cover the question instead of guessing.

`find_products` follows the same path over `sales.products.description_embedding`.
`add_policy_document` splits the content into one passage per non-empty line,
embeds the passages before opening the transaction, then replaces the document's
passages atomically. Members are refused before any database call.

## The teaching corpus

Each company gets three short documents — discounts, returns and credit terms —
with one numbered rule per line. The enterprise company (`Northwind Retail
Group`) has a higher discount limit, a longer returns window and longer payment
terms than the shared company (`Freak@123's company`), so the same question
returns a different rule for each company. `npm run embed` loaded
15 passages and 8 product descriptions per company with bge-m3.

## Tenant isolation

Paths and embeddings are ordinary business rows under the step 6 rules:

- `org_id` is in every primary key: `(org_id, document_id)` and
  `(org_id, document_id, line)`.
- RLS is enabled and forced on both new tables, with both `USING` and
  `WITH CHECK`; `app_tenant_id` is set only inside the transaction.
- The connector role has no `BYPASSRLS`; Hyperdrive query caching is off.
- The search SQL filters `org_id` and runs inside the tenant transaction.
- `tests/tenancy/retrieval.test.ts` proves a search only sees the caller's
  passages, abstains when nothing matches, refuses a member for
  `add_policy_document`, and refuses a call with no verified identity.
- `npm run test:tenancy:live` writes a temporary passage for company B and
  proves company A cannot read it, then removes the probe. It also proves each
  company can read its own 15 passages.

## Retrieval eval

`evals/retrieval.json` has 12 questions, six per company: five the policies
answer and one they do not. `npm run eval:retrieval` uses the deterministic test
embedder and needs no network; `npm run eval:retrieval -- --real` uses bge-m3
and the real Neon rows.

| Run | Threshold | Found in top 3 | Correct abstentions |
| --- | --- | --- | --- |
| Deterministic test embedder (CI) | 0.30 | 10/10 | 2/2 |
| bge-m3 against Neon | 0.55 | 10/10 | 2/2 |

The real similarities for the answerable questions were between 0.72 and 0.80;
the off-topic questions stayed below the threshold. CI fails if either number
drops below the recorded baseline.

## Index and cost at this size

`EXPLAIN (ANALYZE, BUFFERS)` on the shared company's 15 passages showed a bitmap
index scan on the primary key for `org_id` followed by a top-N sort, not the HNSW
index, in about 0.5 ms. At this size an exact scan is faster and simpler. The
HNSW indexes on `policy_passages.embedding` and
`products.description_embedding` start to matter when a company has thousands of
passages, where approximate nearest-neighbour search avoids scanning every row.

One `vector(1024)` uses 1,024 × 4 bytes = 4 KB. A thousand passages is therefore
about 4 MB of vectors, plus text and HNSW overhead, so plan for roughly 10 MB.
bge-m3 costs $0.012 per million input tokens (1,075 neurons per million
tokens). A thousand short passages of about 30 tokens each is roughly 30,000
tokens, or about $0.0004 — well inside Workers AI's free daily allowance.

## Tests and checks

- `npm run typecheck`: passed.
- `npm test`: **49 tests passed** across 6 files.
- `npm run test:tenancy:live`: **18/18 checks passed** against the shared and
  enterprise Neon databases.
- `npm run eval:retrieval`: 10/10 top-three, 2/2 abstentions.
- `npm run eval:retrieval -- --real`: 10/10 top-three, 2/2 abstentions.

## Deployment

- Worker: `learn-mcp-step-08`
- URL: https://learn-mcp-step-08.zartajalichanna25.workers.dev/mcp
- `GET /health` returns 200; `POST /mcp` without a token returns 401 with
  `WWW-Authenticate` pointing at `/.well-known/oauth-protected-resource/mcp`;
  both the protected-resource and authorization-server metadata endpoints
  return 200.
- The three Worker secrets are the same names as Step 7: `BETTER_AUTH_SECRET`,
  `DATABASE_URL` and `ENTERPRISE_DATABASE_URL`. Only `.dev.vars.example` is
  committed.

## Clients

Tested on 5 December 2026 with the admin test user
`govstudent40@gmail.com`:

- **claude.ai:** added **Learn MCP Step 08** as a custom connector at
  `https://learn-mcp-step-08.zartajalichanna25.workers.dev/mcp`. The connector
  is Active and its tools are enabled in the chat.
  - "What discount can we give a new customer?" returned **discounts.md, line 1**
    and the rule that standard discounts are limited to 10 percent, with related
    rules from lines 2 and 3 and credit-terms.md, line 4.
  - "What is our policy for shipping live animals to customers?" returned
    "Our sales policy documents don't cover shipping live animals... the search
    found nothing close enough to cite" (the tool reported `abstained: true`).
  - `find_products` returned the three nearest catalogue descriptions (laptop,
    pen, chair) for a waterproof-jacket query, with low similarity scores; the
    model correctly said the catalogue has no relevant match.
- **ChatGPT Plugins:** added **Learn MCP Step 08** as a custom MCP server, then
  connected it through OAuth as `govstudent40@gmail.com` (Connected on
  5 Dec 2026).
  - The discount question returned the same **discounts.md, line 1** citation
    and the 10 percent rule.
  - The live-animals question returned "The company's available sales policy
    documents do not cover live-animal shipping" and recommended asking the
    sales manager.

The shared company's policy says 10 percent while the enterprise company's
policy says 15 percent, so the answers above are the shared company's rules, not
the other company's. The cross-tenant checks in `tests/tenancy/retrieval.test.ts`
and `npm run test:tenancy:live` (18/18) prove the boundary directly.

One fix was needed during client testing: the imported auth database carried
Step 7's JWKS row, encrypted with Step 7's `BETTER_AUTH_SECRET`. Step 8 has a new
secret, so the token endpoint returned 500 with
`Failed to decrypt private key` and claude.ai reported
`mcp_token_exchange_failed`. Deleting the imported `jwks` row let Better Auth
generate a fresh signing key with the Step 8 secret, and both clients then
connected normally. No secret or key material is recorded here.

Claude Desktop was not separately tested; the checklist accepts claude.ai or
Claude Desktop, and claude.ai passed.

## Screenshots

- `claude.png`: the claude.ai conversation with the cited discount answer, the
  live-animals abstention, and the `find_products` miss.
- `chatgpt.png`: the ChatGPT conversation with the same cited discount answer
  and the live-animals abstention.

Both were captured with the browser chrome and sidebars hidden so no private
chat list or account details are included.

## Project defence

<!-- Add the link to the recording here. The defence must cover: it works, one
tool end to end, one tenant-isolation decision, and one change made. -->

## Reflection

- **What I learned:** how an embedding model turns text into a vector, why the
  question and the passages must use the same model, and how cosine distance
  plus a threshold turns "nearest match" into a citation or an honest
  abstention.
- **What was hard:** keeping retrieval inside the tenant boundary while still
  making the demo show two companies getting different answers from the same
  question; the live probe that writes a row as one company and tries to read it
  as another made the boundary visible.
- **What I will learn next:** how hybrid search (words plus meaning) changes
  exact-code lookups, and how to measure latency and cost as the corpus grows.
