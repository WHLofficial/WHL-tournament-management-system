-- 0047：finish 异步任务 —— 阶段级 finish_job 状态机 + generation 防守。
-- 口径见 docs/superpowers/specs/2026-12-10-finish-async-design.md §4。
-- 一个阶段最多一行 finish_job。每次终场/改判把 generation +1，旧 generation 的
-- phase 批次会被组合外键挡下并整批回滚，不会覆盖新 job。
-- finish_job_match 累积本阶段触发终场的 match，finish_job_guard 由 phase 批次
-- 第一条语句 upsert，用它把批次钉在当前 generation 上。
CREATE TABLE IF NOT EXISTS finish_job (
  stage_id      INTEGER PRIMARY KEY REFERENCES stage(id) ON DELETE CASCADE,
  tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
  generation    INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','running','done','conflict','failed')),
  phase         TEXT NOT NULL DEFAULT 'standings'
                CHECK (phase IN ('standings','advance','autofill','restat','reports','cron','done')),
  cursor_json   TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_match_id INTEGER,
  last_round    INTEGER,
  last_actor_user_id INTEGER,
  last_origin   TEXT,
  injury_ids_json TEXT,
  last_error    TEXT,
  last_query_count INTEGER,
  last_elapsed_ms  INTEGER,
  injuries_deferred INTEGER NOT NULL DEFAULT 0,
  read_model_pending INTEGER NOT NULL DEFAULT 1,
  injury_recover_attempts INTEGER NOT NULL DEFAULT 0,
  cron_enqueued_at TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_finish_job_status
  ON finish_job(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_finish_job_tournament_status
  ON finish_job(tournament_id, status);

-- generation 防守：phase batch 的第一条语句必须命中当前 generation。
-- 旧 generation 的 FK 查不到 (stage_id,generation)，整批回滚，不会覆盖新 job。
CREATE UNIQUE INDEX IF NOT EXISTS ux_finish_job_generation
  ON finish_job(stage_id, generation);

CREATE TABLE IF NOT EXISTS finish_job_match (
  stage_id   INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  match_id   INTEGER NOT NULL REFERENCES match(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(stage_id, generation, match_id),
  FOREIGN KEY(stage_id, generation)
    REFERENCES finish_job(stage_id, generation)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS finish_job_guard (
  stage_id   INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL,
  FOREIGN KEY(stage_id, generation)
    REFERENCES finish_job(stage_id, generation)
    ON UPDATE CASCADE ON DELETE CASCADE
);
