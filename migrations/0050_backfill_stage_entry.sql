-- 回填 5：补 0043 之后才出现的阶段名册。
-- 0043 的名册回填只在迁移那一刻按当时的 match 做了一次；P1 期间「自动生成赛程/自动
-- 晋级」仍走旧路径，0043 之后新建或生成的阶段（S9 次级联赛的冲刺组、挑战组）就一行
-- 名册都没有：管理端显示「名册 0」、每支队「未加入」，公开端整块「参赛 N 队」直接
-- 不渲染，而赛程里的对阵其实是对的。
--
-- 口径与 0043 回填 2 一致：只补「该阶段已经有对阵」的报名，绝不凭空造名册；
-- 首阶段与已有行不动（INSERT OR IGNORE + UNIQUE(stage_id, entry_id)），迁移可反复执行。
--
-- seed 尽量还原生成时的取人序号：有 source.fromStage 的决赛阶段按来源阶段名次
-- （积分 → 净胜球 → 进球，最后回落来源名册 seed，与 sortSourceStandings 的非 h2h
-- 链一致）重排，落在区间内的行标 range 且 seed = 区间内序号；名次行缺失或不在区间内
-- 的（历史脏数据、手工编排）退回 backfill、seed 0，不猜。
WITH src AS (
  SELECT s.id AS stage_id,
         CAST(json_extract(s.config_json, '$.source.fromStage') AS INTEGER) AS from_stage,
         CAST(json_extract(s.config_json, '$.source.from') AS INTEGER) AS rfrom,
         CAST(json_extract(s.config_json, '$.source.to') AS INTEGER) AS rto
  FROM stage s
  WHERE s.kind = 'round_robin'
    AND json_valid(s.config_json)
    AND json_type(s.config_json, '$.source.fromStage') = 'integer'
    AND json_type(s.config_json, '$.source.from') = 'integer'
    AND json_type(s.config_json, '$.source.to') = 'integer'
    -- 只为已经生成过对阵的阶段补名册：配置了但还没抽签的阶段不预先写名册
    AND EXISTS (SELECT 1 FROM match m WHERE m.stage_id = s.id)
),
pool AS (
  SELECT src.stage_id, src.from_stage, src.rfrom, src.rto, se.entry_id,
         ROW_NUMBER() OVER (
           PARTITION BY src.stage_id
           ORDER BY COALESCE(st.pts, 0) DESC,
                    (COALESCE(st.gf, 0) - COALESCE(st.ga, 0)) DESC,
                    COALESCE(st.gf, 0) DESC,
                    se.seed ASC, se.entry_id ASC
         ) AS rn
  FROM src
  JOIN stage_entry se ON se.stage_id = src.from_stage
  LEFT JOIN standing st ON st.stage_id = src.from_stage AND st.entry_id = se.entry_id
),
appeared AS (
  SELECT s.tournament_id, m.stage_id, m.home_entry_id AS entry_id
  FROM match m
  JOIN stage s ON s.id = m.stage_id
  JOIN entry e ON e.id = m.home_entry_id AND e.tournament_id = s.tournament_id
  WHERE m.home_entry_id IS NOT NULL
  UNION
  SELECT s.tournament_id, m.stage_id, m.away_entry_id
  FROM match m
  JOIN stage s ON s.id = m.stage_id
  JOIN entry e ON e.id = m.away_entry_id AND e.tournament_id = s.tournament_id
  WHERE m.away_entry_id IS NOT NULL
)
INSERT OR IGNORE INTO stage_entry
  (tournament_id, stage_id, entry_id, entry_source, seed, status, from_stage_id)
SELECT a.tournament_id, a.stage_id, a.entry_id,
       CASE WHEN p.rn BETWEEN p.rfrom AND p.rto THEN 'range' ELSE 'backfill' END,
       CASE WHEN p.rn BETWEEN p.rfrom AND p.rto THEN p.rn - p.rfrom + 1 ELSE 0 END,
       'active',
       CASE WHEN p.rn BETWEEN p.rfrom AND p.rto THEN p.from_stage END
FROM appeared a
LEFT JOIN pool p ON p.stage_id = a.stage_id AND p.entry_id = a.entry_id;
