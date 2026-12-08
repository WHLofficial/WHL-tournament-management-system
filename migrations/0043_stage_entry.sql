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

-- 回填 1：第一阶段补全部报名队（match 里只有实际打过的队，bye/未用队会漏）
-- 先做这步，再让 match 回填 OR IGNORE 跳过已有行，第一阶段的行才是 initial 而不是 backfill。
INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, group_id, entry_source, seed, status)
SELECT e.tournament_id, s.id, e.id,
       (SELECT g.id FROM "group" g WHERE g.stage_id = s.id AND g.id = e.group_id),
       'initial', e.seed, 'active'
FROM entry e JOIN stage s ON s.tournament_id = e.tournament_id
WHERE s.sort_order = 1;

-- 回填 2：每个阶段已出现在 match 里的 entry（含 bye/未打的空位不补）
INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status)
SELECT s.tournament_id, m.stage_id, m.home_entry_id, 'backfill', 0, 'active'
FROM match m JOIN stage s ON s.id = m.stage_id
WHERE m.home_entry_id IS NOT NULL
UNION
SELECT s.tournament_id, m.stage_id, m.away_entry_id, 'backfill', 0, 'active'
FROM match m JOIN stage s ON s.id = m.stage_id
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

-- 回填 4：历史 source.entries（旧「手动编排」死配置）转 manual
INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status)
SELECT s.tournament_id, s.id, CAST(je.value AS INTEGER), 'manual', 0, 'active'
FROM stage s, json_each(json_extract(s.config_json, '$.source.entries')) je
WHERE json_extract(s.config_json, '$.source.entries') IS NOT NULL
  AND CAST(je.value AS INTEGER) > 0;
