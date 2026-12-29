-- 逐轮排名快照：每场次每个完整轮次为每支参赛队存一条排名与战绩，供趋势/排名变化读取。
-- 只在轮次完整（该轮及之前所有真实场次 finished）后生成；轮空场不计入。
CREATE TABLE IF NOT EXISTS standing_rank_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
  stage_id INTEGER NOT NULL REFERENCES stage(id) ON DELETE CASCADE,
  group_key INTEGER NOT NULL DEFAULT 0,
  stage_round INTEGER NOT NULL,
  entry_id INTEGER NOT NULL REFERENCES entry(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES team(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL,
  played INTEGER NOT NULL,
  won INTEGER NOT NULL,
  drawn INTEGER NOT NULL,
  lost INTEGER NOT NULL,
  goals_for INTEGER NOT NULL,
  goals_against INTEGER NOT NULL,
  pts INTEGER NOT NULL,
  points_deducted INTEGER NOT NULL DEFAULT 0,
  UNIQUE(tournament_id, stage_id, group_key, stage_round, entry_id)
);

CREATE INDEX IF NOT EXISTS idx_standing_rank_snapshot_stage_round
  ON standing_rank_snapshot(tournament_id, stage_id, stage_round);
