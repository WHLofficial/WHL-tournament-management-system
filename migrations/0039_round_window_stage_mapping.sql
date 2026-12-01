-- 0039：窗口 ↔ 阶段轮次显式映射（stage_round_window）+ S9 回填。
-- 设计与口径见 docs/superpowers/plans/2026-11-30-round-window-stage-mapping-plan.md §3。
--
-- 此前「stage + round + leg → round_window」靠两处代码推断
--（worker/lib/kickoffSeason.ts 的 stageIdsForWindow / worker/routes/admin/kickoff.ts
-- 的 stageIdsFor），按 kind、config_json.source、round=0 猜，换一届赛事就可能猜错。
-- 本迁移把这份关系落成显式数据：
--
--   stage_round_window(stage_id, stage_round, leg, window_id, display_round)
--
--   leg = 0 表示单回合/联赛；两回合用 1/2，与 match.leg 同口径。
--   查表键 = stage_id + round + COALESCE(leg, 0)（读端 DAO 见 plan §4.1）。
--   display_round 只影响展示，不影响身份；NULL = 不显示轮次数字。
--
-- 【与 plan §3.3 的偏差：不改窗口键】plan §3.3 要求把次级 stage3/4（冲刺组/挑战组）
-- 共享的 6 条窗口从 stream='playoff', round=1..6 改成 stream='league', round=15..20，
-- 但 plan §7 自己的门禁是「确认没有代码按旧 stream/round 硬编码查窗口」——逐处
-- 排查的结果是有，而且不止读推断一处：
--   * worker/lib/kickoffSeason.ts:505-510/:564 用 MAX(round) GROUP BY
--     tournament_id, stream 判末轮：改键后次级 league 最大轮 14→20，预赛末轮窗口 36
--     失去「末轮同开」豁免，已公布的 4 场同开排期立刻变成硬冲突「超出容量 4/2」；
--     同时 playoff 最大轮 6→0，升级附加赛窗口 43/44 反被当成末轮折叠。
--   * worker/routes/admin/kickoff.ts:225-226/:304-308 同样按 MAX(round) 判末轮。
--   * worker/routes/admin/kickoff.ts:106-132 与 worker/lib/kickoffSeason.ts:277-302
--     的 stage 推断按 stream 分支：改键后 37–42 的 stageIds 从 [3,4] 变 [2]。
--   * worker/routes/admin/kickoff.ts:973 单场改期 PATCH 按 w.round 对 match.round。
--   * worker/lib/kickoffCalendar.ts:105-131 生成窗口键仍是 playoff 1..6：改键后
--     重跑 import-calendar 会按新键插出 6 条无映射的重复窗口。
--   * src/pages/KickoffTab.tsx:82-91 文案直接拼 stream/round。
-- plan §6 的发布顺序（先部署 §4 代码再跑迁移）只能救 stageIds 那一条；MAX(round)
-- 末轮口径在 §4 里没有任何任务处理。因此本迁移**一行都不动已有表**：窗口保持
-- playoff 1..6，连续编号 15..20 由映射行的 display_round 提供（读端 §4 上线后
-- 从查表拿展示号，不再依赖窗口键），语义偏差（round_robin 的决赛阶段挂在
-- playoff 流下）留待 §4/§6 改代码时一并消除，登记见任务 openIssues。
--
-- 回填按赛事名识别 S9（'S9 | 顶级联赛' / 'S9 | 次级联赛' / 'S9 | 冠军杯'），
-- 换届不误伤；空库（新环境/CI）上无 S9 数据，只建表、回填 0 行。
-- 幂等：重复执行时 INSERT OR IGNORE 跳过已存在的 (stage_id, stage_round, leg)
--（与 0037 回填同一手法）。
-- 赛事用 IN (SELECT id FROM tournament WHERE name = …) 圈定而不是 `= (标量子查询)`：
-- tournament.name 没有唯一约束，而 SQLite 的标量子查询遇到多行不会报错、只默默取
-- 第一行（node:sqlite 实测如此），重名赛事会被静默跳过一半；IN 圈定则两个重名
-- 赛事的窗口都各自完成映射，行为确定。season.name 在 0031 里有 UNIQUE，
-- 赛季子查询用标量没有歧义。

CREATE TABLE IF NOT EXISTS stage_round_window (
  stage_id      INTEGER NOT NULL REFERENCES stage(id) ON DELETE CASCADE,
  stage_round   INTEGER NOT NULL,
  leg           INTEGER NOT NULL DEFAULT 0,
  window_id     INTEGER NOT NULL REFERENCES round_window(id) ON DELETE CASCADE,
  display_round INTEGER,
  PRIMARY KEY (stage_id, stage_round, leg)
);
CREATE INDEX IF NOT EXISTS idx_stage_round_window_window ON stage_round_window(window_id);

-- 以下回填全部按「窗口键」选行，不依赖窗口 id；stage2（预赛，round_robin 无
-- source）与 stage3/4（决赛阶段，round_robin 有 source）用 config_json.source 区分。

-- S9 顶级：stage1 r1..22 → league 1..22。
INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
SELECT s.id, w.round, 0, w.id, w.round
  FROM round_window w
  JOIN stage s ON s.tournament_id = w.tournament_id AND s.kind = 'round_robin'
 WHERE w.stream = 'league'
   AND w.round BETWEEN 1 AND 22
   AND w.tournament_id IN (SELECT id FROM tournament WHERE name = 'S9 | 顶级联赛')
   AND w.season_id = (SELECT id FROM season WHERE name = 'S9');

-- S9 次级预赛：stage2 r1..14 → league 1..14。
INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
SELECT s.id, w.round, 0, w.id, w.round
  FROM round_window w
  JOIN stage s ON s.tournament_id = w.tournament_id AND s.kind = 'round_robin'
              AND json_extract(s.config_json, '$.source') IS NULL
 WHERE w.stream = 'league'
   AND w.round BETWEEN 1 AND 14
   AND w.tournament_id IN (SELECT id FROM tournament WHERE name = 'S9 | 次级联赛')
   AND w.season_id = (SELECT id FROM season WHERE name = 'S9');

-- S9 次级决赛阶段：stage3/4 r1..6 → playoff 1..6（两 stage 指向同一组 window id，
-- 生产 id 37–42，键不动）。stage_round 用 stage 自己的 1..6（与 match.round 对齐，
-- 单场改期 PATCH 的 w.round 匹配继续成立），display_round 用连续编号 15..20。
INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
SELECT s.id, w.round, 0, w.id, w.round + 14
  FROM round_window w
  JOIN stage s ON s.tournament_id = w.tournament_id AND s.kind = 'round_robin'
              AND json_extract(s.config_json, '$.source') IS NOT NULL
 WHERE w.stream = 'playoff'
   AND w.round BETWEEN 1 AND 6
   AND w.tournament_id IN (SELECT id FROM tournament WHERE name = 'S9 | 次级联赛')
   AND w.season_id = (SELECT id FROM season WHERE name = 'S9');

-- S9 次级升级附加赛：stage5 r1 leg1/2 → playoff round=0 的两窗
--（窗口 round=0 视作 stage 第 1 轮，与现行 segmentIdForMatch 的口径一致），
-- display_round = NULL：附加赛不显示轮次数字。
INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
SELECT s.id, w.round + 1, COALESCE(w.leg, 0), w.id, NULL
  FROM round_window w
  JOIN stage s ON s.tournament_id = w.tournament_id AND s.kind = 'elim'
 WHERE w.stream = 'playoff'
   AND w.round = 0
   AND w.tournament_id IN (SELECT id FROM tournament WHERE name = 'S9 | 次级联赛')
   AND w.season_id = (SELECT id FROM season WHERE name = 'S9');

-- S9 冠军杯小组赛：stage6 r1..3 → group 1..3。
INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
SELECT s.id, w.round, 0, w.id, w.round
  FROM round_window w
  JOIN stage s ON s.tournament_id = w.tournament_id AND s.kind = 'group'
 WHERE w.stream = 'group'
   AND w.round BETWEEN 1 AND 3
   AND w.tournament_id IN (SELECT id FROM tournament WHERE name = 'S9 | 冠军杯')
   AND w.season_id = (SELECT id FROM season WHERE name = 'S9');

-- S9 冠军杯淘汰赛：stage7 → elim。1/4 决赛、半决赛两回合各一窗（leg 1/2），
-- 决赛单回合（leg NULL → 0）。因此是 5 行：1/4 决赛、半决赛各按 (round, leg)
-- 两行，决赛一行。只按 stage_round 数会漏掉次回合 6 场映射，违反 §5「233 场无 unmapped」。
-- 总数因此是 22+14+6+6+2+3+5 = 58 行（旧计划曾写 56，已按实施事实修订）。
INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
SELECT s.id, w.round, COALESCE(w.leg, 0), w.id, w.round
  FROM round_window w
  JOIN stage s ON s.tournament_id = w.tournament_id AND s.kind = 'elim'
 WHERE w.stream = 'elim'
   AND w.round BETWEEN 1 AND 3
   AND w.tournament_id IN (SELECT id FROM tournament WHERE name = 'S9 | 冠军杯')
   AND w.season_id = (SELECT id FROM season WHERE name = 'S9');
