-- 公开读模型：把重构建的完整响应体物化成一行，公开路由只做一次主键读。
-- 目前用于 /api/public/tournaments/:id/standings；后续 toplists/stats 可复用同一张表。
CREATE TABLE IF NOT EXISTS public_read_model (
  kind TEXT NOT NULL,
  model_key TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (kind, model_key)
);
