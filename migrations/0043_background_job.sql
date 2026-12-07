-- 0043：background_job —— Free-first 后台任务队列。
-- 请求路径只 INSERT 一行；JobRunnerDO 的 alarm 负责消费并调用 ComputeDO 重建。
-- 部分唯一索引只去重 pending：running 期间的新触发会另排一行，确保重建能看到最新状态。
CREATE TABLE IF NOT EXISTS background_job (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_background_job_pending
  ON background_job(kind, payload) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_background_job_status
  ON background_job(status, id);
