-- 0053：积分榜公平竞赛积分列。
-- 设计见 docs/superpowers/specs/2027-01-01-fair-play-points-design.md。
--
-- fair_play = 黄牌 × 1 + 红牌 × 2（存量按默认系数回填；后续由 standings 重建按赛事配置覆盖）。
-- 牌数口径与 worker/lib/topstats.ts 一致：
--   - 只统计已完赛且非轮空比赛的 match_event.type IN ('yellow','red','red_2y')；
--   - 同场同人存在 red_2y 时该场 yellow 不计黄牌（第二黄只算红牌 1 次）；
--   - red 与 red_2y 均计 1 张红牌（2 分）；
--   - 牌计入 match_event.entry_id，且只统计与 standing 同阶段（standing.stage_id）的比赛。
-- 无牌事件回填 0。

ALTER TABLE standing ADD COLUMN fair_play INTEGER NOT NULL DEFAULT 0;

UPDATE standing
SET fair_play = COALESCE(
  (
    SELECT SUM(CASE me.type WHEN 'yellow' THEN 1 ELSE 2 END)
    FROM match_event me
    JOIN match m ON m.id = me.match_id
    WHERE m.stage_id = standing.stage_id
      AND m.status = 'finished'
      AND COALESCE(m.note, '') <> '轮空'
      AND me.entry_id = standing.entry_id
      AND (
        me.type IN ('red', 'red_2y')
        OR (
          me.type = 'yellow'
          AND NOT EXISTS (
            SELECT 1 FROM match_event r
            WHERE r.match_id = me.match_id
              AND r.player_id = me.player_id
              AND r.type = 'red_2y'
          )
        )
      )
  ),
  0
);
