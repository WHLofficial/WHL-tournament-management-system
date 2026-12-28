CREATE TABLE IF NOT EXISTS feed_item (
  id TEXT PRIMARY KEY,
  segment TEXT NOT NULL,
  at TEXT,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_feed_item_segment ON feed_item(segment);
CREATE INDEX IF NOT EXISTS idx_feed_item_at ON feed_item(at DESC, id ASC);
CREATE TABLE IF NOT EXISTS feed_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
