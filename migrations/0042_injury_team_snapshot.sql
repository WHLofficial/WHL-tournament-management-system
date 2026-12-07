-- 伤停球队归属与队名/队徽快照。
-- 口径见 docs/superpowers/specs/2026-12-06-injury-team-transfer-and-snapshot-design.md §4.1。
--
-- 与 0042_public_read_model.sql 同号：两份互不依赖、先后无关；按文件名序本文件先执行。
-- 迁移只补列并做保守回填，不改 injury.team_id（受伤队永不因转会变化）。
--
-- 回填口径（与 spec §4.1 的差异见计划 Task 9 勘误）：
--   current_team_id 取 team_id，不取“现在的开放窗口”——否则上个赛季受伤、休赛期转会的
--   球员一上线展示队就漂走，随后还会被冻结写死。部署前已转会的登记由赛季未关闭的 cron
--   对账（按球员）纠正，已关闭的按存储值冻结。
--   外键统一 ON DELETE SET NULL：删队不连带删伤停登记，也不把删队变成 500。
--   无赛季映射且没有未完赛缺阵行的存量直接冻结成受伤队。

ALTER TABLE injury ADD COLUMN team_name_snapshot TEXT;
ALTER TABLE injury ADD COLUMN team_logo_key_snapshot TEXT;
ALTER TABLE injury ADD COLUMN current_team_id INTEGER REFERENCES team(id) ON DELETE SET NULL;
ALTER TABLE injury ADD COLUMN season_end_team_id INTEGER REFERENCES team(id) ON DELETE SET NULL;
ALTER TABLE injury ADD COLUMN season_end_team_name_snapshot TEXT;
ALTER TABLE injury ADD COLUMN season_end_team_logo_key_snapshot TEXT;
ALTER TABLE injury_miss ADD COLUMN team_id INTEGER REFERENCES team(id) ON DELETE SET NULL;

-- 受伤时快照：只能取当前值（spec §4.1 已知限制）。
-- current_team_id 保守取 team_id：不用“现在的开放窗口”覆盖历史赛季。
-- 是否仍在同一赛季交给代码判定（实时解析、cron 冻结与对账）。
UPDATE injury
   SET team_name_snapshot = (SELECT t.name FROM team t WHERE t.id = injury.team_id),
       team_logo_key_snapshot = (SELECT t.logo_key FROM team t WHERE t.id = injury.team_id),
       current_team_id = team_id
 WHERE team_name_snapshot IS NULL;

UPDATE injury_miss
   SET team_id = (SELECT i.team_id FROM injury i WHERE i.id = injury_miss.injury_id)
 WHERE team_id IS NULL;

-- 无赛季映射且没有未完赛缺阵行的存量：直接冻结成受伤队
UPDATE injury
   SET season_end_team_id = team_id,
       season_end_team_name_snapshot = team_name_snapshot,
       season_end_team_logo_key_snapshot = team_logo_key_snapshot
 WHERE season_end_team_id IS NULL
   AND calendar_season_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM injury_miss im JOIN match m ON m.id = im.match_id
      WHERE im.injury_id = injury.id AND m.status <> 'finished');

CREATE INDEX IF NOT EXISTS idx_injury_miss_team ON injury_miss(team_id);
