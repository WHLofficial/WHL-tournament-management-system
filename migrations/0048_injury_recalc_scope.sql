-- 0048：伤停重算分片 checkpoint 表。
-- 口径见 docs/superpowers/specs/2026-12-10-injury-shard-design.md §4.1。
-- ids_json 是 scope 解析后的 id 快照（按 id ASC），cursor 是下标不是 injury id，
-- 崩溃后最多重跑 chunk_size 条。同 scope 的不同代靠 UNIQUE(scope,scope_key,generation)
-- 区分：finish 用 scope_key = stageId:generation，archive 用 archive:tournamentId。
-- read_model_queries_json 在 scan 时确定，scope done 后逐个入队读模型。
CREATE TABLE IF NOT EXISTS injury_recalc_scope (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  scope         TEXT NOT NULL,
  scope_key     TEXT NOT NULL,
  generation    INTEGER NOT NULL DEFAULT 0,
  ids_json      TEXT NOT NULL,
  cursor        INTEGER NOT NULL DEFAULT 0,
  chunk_size    INTEGER NOT NULL DEFAULT 2,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','running','done','failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  failed_count  INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  last_skipped_code TEXT,
  last_query_count INTEGER,
  last_elapsed_ms  INTEGER,
  "trigger"     TEXT NOT NULL DEFAULT 'cron',
  actor_user_id INTEGER,
  read_model_queries_json TEXT NOT NULL DEFAULT '[]',
  read_model_enqueued INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE(scope, scope_key, generation)
);
CREATE INDEX IF NOT EXISTS idx_injury_recalc_scope_status
  ON injury_recalc_scope(status, updated_at);
