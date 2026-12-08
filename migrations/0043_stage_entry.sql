-- 阶段名册：一行 = 一支队参加一个阶段。
-- 0043 只建表 + 回填存量；P2 才让生成/抽签/积分榜读它。
CREATE TABLE IF NOT EXISTS stage_entry (
  id            INTEGER PRIMARY KEY,
  tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
  stage_id      INTEGER NOT NULL REFERENCES stage(id) ON DELETE CASCADE,
  entry_id      INTEGER NOT NULL REFERENCES entry(id) ON DELETE CASCADE,
  group_id      INTEGER REFERENCES "group"(id) ON DELETE SET NULL,
  entry_source  TEXT NOT NULL CHECK (entry_source IN
                  ('initial','manual','range','cross','promote','backfill')),
  seed          INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn')),
  from_stage_id INTEGER REFERENCES stage(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (stage_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_stage_entry_stage ON stage_entry(stage_id, status, seed);
CREATE INDEX IF NOT EXISTS idx_stage_entry_entry ON stage_entry(entry_id);
CREATE INDEX IF NOT EXISTS idx_stage_entry_tournament ON stage_entry(tournament_id);

-- 回填 1：首阶段补全部报名队（match 里只有实际打过的队，bye/未用队会漏）。
-- 首阶段按「同赛事没有更早阶段」判定，不能写死 sort_order = 1：未开打的阶段可被删除且
-- 删除时不重排 sort_order，原第一阶段删掉后最早幸存阶段的 sort_order 可能不是 1。
-- 先做这步，再让 match 回填 OR IGNORE 跳过已有行，首阶段的行才是 initial 而不是 backfill。
INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, group_id, entry_source, seed, status)
SELECT e.tournament_id, s.id, e.id,
       (SELECT g.id FROM "group" g WHERE g.stage_id = s.id AND g.id = e.group_id),
       'initial', e.seed, 'active'
FROM entry e JOIN stage s ON s.tournament_id = e.tournament_id
WHERE NOT EXISTS (
  SELECT 1 FROM stage s2
  WHERE s2.tournament_id = s.tournament_id
    AND s2.sort_order < s.sort_order
);

-- 回填 2：每个阶段已出现在 match 里的 entry（含 bye/未打的空位不补）
-- 场次脏数据容错：只认本赛事自己的报名，别赛事的 entry 不造出跨赛事名册行。
INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status)
SELECT s.tournament_id, m.stage_id, m.home_entry_id, 'backfill', 0, 'active'
FROM match m JOIN stage s ON s.id = m.stage_id
JOIN entry e ON e.id = m.home_entry_id AND e.tournament_id = s.tournament_id
WHERE m.home_entry_id IS NOT NULL
UNION
SELECT s.tournament_id, m.stage_id, m.away_entry_id, 'backfill', 0, 'active'
FROM match m JOIN stage s ON s.id = m.stage_id
JOIN entry e ON e.id = m.away_entry_id AND e.tournament_id = s.tournament_id
WHERE m.away_entry_id IS NOT NULL;

-- 回填 3：阶段级分组（只回填该阶段的 group 行确实存在的）
UPDATE stage_entry
SET group_id = (
  SELECT g.id FROM entry e JOIN "group" g ON g.id = e.group_id
  WHERE e.id = stage_entry.entry_id AND g.stage_id = stage_entry.stage_id
)
WHERE group_id IS NULL
  AND EXISTS (
    SELECT 1 FROM entry e JOIN "group" g ON g.id = e.group_id
    WHERE e.id = stage_entry.entry_id AND g.stage_id = stage_entry.stage_id
  );

-- 回填 4：历史 source.entries（旧「手动编排」死配置）转 manual。
-- 脏数据容错：config_json 不是合法 JSON 时视为空配置；只插本赛事真实存在的报名，
-- 不存在的 / 别的赛事的 id 直接跳过（否则整条迁移会因外键失败而中止）。
INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status)
SELECT s.tournament_id, s.id, e.id, 'manual', 0, 'active'
FROM stage s
JOIN json_each(CASE WHEN json_valid(s.config_json) THEN json_extract(s.config_json, '$.source.entries') END) je
JOIN entry e ON e.id = CAST(je.value AS INTEGER) AND e.tournament_id = s.tournament_id
WHERE CAST(je.value AS INTEGER) > 0;
