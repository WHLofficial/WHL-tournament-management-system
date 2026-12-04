-- 伤停日历：给 injury 补伤停天数/复出日/赛季/自动展开/随机源元数据，给 injury_miss 补来源。
-- 口径见 docs/superpowers/specs/2026-12-01-injury-schedule-integration-design.md §6.1。
--
-- 全部是 ADD COLUMN，旧行默认 NULL / 0 / 'manual'，不需要重建表：
--   out_days 空 = 旧登记或未定天数；auto_expand=0 = 手动快照；injury_miss.source='manual'。
-- out_days 的 DB 硬上限按 INJURY_HARD_MAX_OUT_DAYS（84）写，当前业务校验仍是 1..53；
-- 将来切 84 只改服务端开关，不再迁移。
-- calendar_season_id 用 ON DELETE SET NULL：删赛季不连带删伤停登记；injury_miss 仍随 match 级联。
-- draw_json 只存抽选元数据（不含 API Key），服务端另限 4KB。
ALTER TABLE injury ADD COLUMN out_days INTEGER CHECK (out_days IS NULL OR out_days BETWEEN 1 AND 84);
ALTER TABLE injury ADD COLUMN return_day INTEGER;
ALTER TABLE injury ADD COLUMN calendar_season_id INTEGER REFERENCES season(id) ON DELETE SET NULL;
ALTER TABLE injury ADD COLUMN auto_expand INTEGER NOT NULL DEFAULT 0;
ALTER TABLE injury ADD COLUMN random_source TEXT;
ALTER TABLE injury ADD COLUMN draw_json TEXT;

ALTER TABLE injury_miss ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';

CREATE INDEX IF NOT EXISTS idx_injury_calendar_season ON injury(calendar_season_id);
