-- Step 8 keeps search by meaning inside the same Neon database, the same
-- schema and the same forced row-level security as every other business table.
-- pgvector stores one 1,024-number vector per passage (bge-m3's size), so a
-- search can rank passages by cosine distance without a second database or a
-- second copy of each company's data.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document, one row per rule in that document. The pair
-- (org_id, document_id) is the key, so two companies can use the same file
-- name without colliding. `line` is the rule's line in the source document.
CREATE TABLE IF NOT EXISTS sales.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  title text NOT NULL,
  source text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS sales.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line integer NOT NULL CHECK (line > 0),
  content text NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES sales.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Forced RLS, exactly like step 6: the connector sets app.tenant_id inside
-- the transaction, and a query with no setting matches nothing.
ALTER TABLE sales.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.policy_documents;
CREATE POLICY tenant_isolation ON sales.policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales.policy_passages;
CREATE POLICY tenant_isolation ON sales.policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Products get a plain-language description to search by meaning. The text is
-- written here so every company's catalog has the same teaching data; the
-- embedding is filled in by `npm run embed`, which calls Workers AI.
ALTER TABLE sales.products ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE sales.products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

UPDATE sales.products
SET description = CASE name
  WHEN 'Chair' THEN 'A padded office chair for long work sessions.'
  WHEN 'Desk' THEN 'A sturdy desk with room for a monitor and keyboard.'
  WHEN 'Keyboard' THEN 'A full-size keyboard with quiet keys for typing.'
  WHEN 'Laptop' THEN 'A portable laptop with a long battery life.'
  WHEN 'Monitor' THEN 'A large display for spreadsheets and video calls.'
  WHEN 'Mouse' THEN 'A wireless mouse that fits comfortably in one hand.'
  WHEN 'Notebook' THEN 'A ruled paper notebook for meeting notes.'
  WHEN 'Pen' THEN 'A smooth ballpoint pen for everyday writing.'
  ELSE description
END
WHERE description IS NULL;

-- Approximate nearest-neighbour indexes. At a few dozen passages the planner
-- still scans, which is exact and fast; the index starts to matter as a
-- company's documents grow. It is a global index over all companies, but RLS
-- still filters every row the search can see.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx
  ON sales.policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS products_description_embedding_idx
  ON sales.products USING hnsw (description_embedding vector_cosine_ops);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON sales.policy_documents, sales.policy_passages TO app_connector;
GRANT UPDATE (description, description_embedding)
  ON sales.products TO app_connector;
