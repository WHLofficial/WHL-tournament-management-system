-- 0054：公平竞赛默认红牌系数调整为 3，重算存量 standing.fair_play。
-- 0053 已加列并按其默认黄 1 红 2 回填；本迁移只重算默认口径（黄 1、红 3），
-- 使尚未按赛事配置重建的环境也得到正确的默认值；部署后仍需触发 standings/toplists 重建。
UPDATE standing
SET fair_play = COALESCE(
  (
    SELECT SUM(CASE me.type WHEN 'yellow' THEN 1 ELSE 3 END)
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
