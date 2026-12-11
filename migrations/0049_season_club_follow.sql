-- 0049：赛季跟随 Club —— season 增加 club_season/status/club_synced_at，
-- tournament 增加 season_id/competition_type，并按名字回填线上存量。
-- 口径见 docs/superpowers/specs/2026-12-11-season-follow-and-calendar-design.md §4。
--
-- club_season 是 Club 平台的赛季号（整数，如 9），用部分唯一索引挡重复绑定；
-- 新赛季由 seasonSync 创建，本迁移只回填 name 形如 S<整数> 的存量赛季。
-- status 默认 preparing，只有 S9 对齐 Club 当前状态 running；其余赛季保持 preparing。
-- club_synced_at 与仓库其他时间列一致，用 ISO（strftime ...Z），避免前端按本地时间解析。
-- tournament.season_id 允许为空以兼容历史；competition_type 按名字包含回填。
ALTER TABLE season ADD COLUMN club_season INTEGER;
ALTER TABLE season ADD COLUMN status TEXT NOT NULL DEFAULT 'preparing'
  CHECK (status IN ('preparing', 'running', 'settled'));
ALTER TABLE season ADD COLUMN club_synced_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_season_club_season
  ON season(club_season) WHERE club_season IS NOT NULL;

ALTER TABLE tournament ADD COLUMN season_id INTEGER REFERENCES season(id) ON DELETE SET NULL;
ALTER TABLE tournament ADD COLUMN competition_type TEXT
  CHECK (competition_type IS NULL OR competition_type IN
    ('league_premier','league_second','champions_cup','super_cup','qualifying'));
CREATE INDEX IF NOT EXISTS idx_tournament_season ON tournament(season_id);

-- 所有 name 形如 S<整数> 的存量赛季都写 club_season；状态不动（默认 preparing）。
-- 9 是当前唯一已存在的 Club 赛季；新赛季由 seasonSync 创建。
UPDATE season
   SET club_season = CAST(substr(name, 2) AS INTEGER)
 WHERE club_season IS NULL
   AND name GLOB 'S[0-9]*'
   AND name = 'S' || CAST(substr(name, 2) AS INTEGER)
   AND CAST(substr(name, 2) AS INTEGER) > 0;

-- 只有 S9 已开赛：状态对齐 Club 的 running，并记一次同步时间。
UPDATE season
   SET status = 'running',
       club_synced_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE name = 'S9'
   AND club_season = 9;

UPDATE tournament
   SET season_id = (
     SELECT s.id FROM season s
      WHERE s.club_season IS NOT NULL
        AND tournament.name LIKE 'S' || s.club_season || ' | %'
      LIMIT 1
   )
 WHERE season_id IS NULL;

-- competition_type 按名字包含匹配（允许「顶级联赛 常规赛」这类带后辍的名字）。
UPDATE tournament
   SET competition_type = CASE
     WHEN name LIKE '% | 顶级联赛%' THEN 'league_premier'
     WHEN name LIKE '% | 次级联赛%' THEN 'league_second'
     WHEN name LIKE '% | 冠军杯%' THEN 'champions_cup'
     WHEN name LIKE '% | 超级杯%' THEN 'super_cup'
     WHEN name LIKE '% | 资格赛%' THEN 'qualifying'
   END
 WHERE competition_type IS NULL
   AND (name LIKE '% | 顶级联赛%' OR name LIKE '% | 次级联赛%' OR name LIKE '% | 冠军杯%'
        OR name LIKE '% | 超级杯%' OR name LIKE '% | 资格赛%');
