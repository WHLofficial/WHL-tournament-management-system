-- 伤停生命周期：显式伤愈、自动伤愈暂停、重算痕迹、存量口径归一。
-- 口径见 docs/superpowers/specs/2026-12-05-auto-injury-lifecycle-design.md §7.1。
-- 依赖 0040 的 out_days / return_day / calendar_season_id / auto_expand。

ALTER TABLE injury ADD COLUMN healed_at TEXT;
ALTER TABLE injury ADD COLUMN healed_source TEXT
  CHECK (healed_source IS NULL OR healed_source IN ('auto', 'manual'));
ALTER TABLE injury ADD COLUMN auto_heal_paused INTEGER NOT NULL DEFAULT 0;
-- 手动伤愈删除的 pending 行快照；unheal 用它恢复，避免不可逆丢行。
ALTER TABLE injury ADD COLUMN heal_snapshot TEXT;
ALTER TABLE injury ADD COLUMN last_recalc_at TEXT;
ALTER TABLE injury ADD COLUMN last_recalc_diff TEXT;

-- 存量标记：1 = 0040 旧口径写入、尚未回填；回填成功置 0。
-- 不能用 last_recalc_at IS NULL 识别存量：新手动登记永远不会写这个字段，
-- 而回填排在 cron 和触发点之后，届时新记录已经存在。
ALTER TABLE injury ADD COLUMN legacy_lifecycle INTEGER NOT NULL DEFAULT 0
  CHECK (legacy_lifecycle IN (0, 1));

-- 口径归一：0040 的 return_day 是旧口径 D+N（复出日当天可出场），
-- 新口径 R=D+N+1。必须在任何代码读 return_day 之前执行，且只执行一次。
UPDATE injury SET return_day = return_day + 1 WHERE return_day IS NOT NULL;

-- 标记全部存量（含 return_day 为空的 0 场记录）。
UPDATE injury SET legacy_lifecycle = 1;

CREATE INDEX IF NOT EXISTS idx_injury_lifecycle ON injury(legacy_lifecycle, auto_expand, healed_at);
