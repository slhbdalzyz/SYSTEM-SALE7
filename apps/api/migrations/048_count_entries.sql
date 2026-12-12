-- A phone that loses the internet in the aisles keeps what it counted and sends it once it is back.
-- Each entry carries its own id, so an entry sent twice (the answer lost on the way back) counts once.
CREATE TABLE IF NOT EXISTS stock_count_entries (
  id uuid PRIMARY KEY,
  count_id uuid NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_count_entries_count ON stock_count_entries (count_id);
