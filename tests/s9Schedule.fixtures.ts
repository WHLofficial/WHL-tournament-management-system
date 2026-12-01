// S9 生产形状夹具（0039 §4 路由/DAO 测试用）。
// 与 tests/roundWindowStageMapping.migration.test.ts 的 seedS9 同源：赛事名 / stage config_json /
// 52 条窗口键 / 233 场 (stage, round, leg) 组合都与生产副本一致。区别在于这里映射行直接落库
// ——路由测试走全量迁移 + 显式种子，不依赖 0039 的按名字回填（那是空库路径）。
import { DatabaseSync } from "node:sqlite";
import { applyMigrations } from "./d1";

interface WindowSeed {
  id: number;
  stream: "league" | "playoff" | "group" | "elim";
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
  slotOverride?: string;
  lockedAt?: string;
}

// 生产 S9 副本的 52 条窗口（顶级 22 + 次级预赛 14 + 次级决赛阶段 6 + 附加赛 2 + 杯赛 8）。
const S9_WINDOWS: WindowSeed[] = [
  // 顶级联赛 league 1..22 = id 1..22（week 5..28）
  ...Array.from({ length: 22 }, (_, i) => ({
    id: i + 1,
    stream: "league" as const,
    round: i + 1,
    leg: null,
    week: i + 5,
    dayStart: 6,
    dayEnd: 7,
  })),
  // 次级预赛 league 1..14 = id 23..36（week 5..21）
  ...Array.from({ length: 14 }, (_, i) => ({
    id: i + 23,
    stream: "league" as const,
    round: i + 1,
    leg: null,
    week: i + 5,
    dayStart: 6,
    dayEnd: 7,
  })),
  // 次级决赛阶段 playoff 1..6 = id 37..42（week 23..28）；stage3/4 两组共用
  ...Array.from({ length: 6 }, (_, i) => ({
    id: i + 37,
    stream: "playoff" as const,
    round: i + 1,
    leg: null,
    week: i + 23,
    dayStart: i % 2 === 0 ? 5 : 6,
    dayEnd: 7,
  })),
  // 次级升级附加赛 playoff round=0 leg1/2 = id 43/44（week 30）
  { id: 43, stream: "playoff", round: 0, leg: 1, week: 30, dayStart: 2, dayEnd: 3 },
  { id: 44, stream: "playoff", round: 0, leg: 2, week: 30, dayStart: 6, dayEnd: 7 },
  // 冠军杯小组 group 1..3 = id 45..47（week 8/10/12）
  { id: 45, stream: "group", round: 1, leg: null, week: 8, dayStart: 2, dayEnd: 3 },
  { id: 46, stream: "group", round: 2, leg: null, week: 10, dayStart: 2, dayEnd: 3 },
  { id: 47, stream: "group", round: 3, leg: null, week: 12, dayStart: 2, dayEnd: 3 },
  // 冠军杯淘汰赛 elim = id 48..52：1/4 决赛、半决赛各两回合，决赛单回合
  { id: 48, stream: "elim", round: 1, leg: 1, week: 20, dayStart: 2, dayEnd: 3 },
  { id: 49, stream: "elim", round: 1, leg: 2, week: 22, dayStart: 2, dayEnd: 3 },
  { id: 50, stream: "elim", round: 2, leg: 1, week: 24, dayStart: 2, dayEnd: 3 },
  { id: 51, stream: "elim", round: 2, leg: 2, week: 25, dayStart: 2, dayEnd: 3 },
  { id: 52, stream: "elim", round: 3, leg: null, week: 31, dayStart: 6, dayEnd: 6 },
];

interface MatchSeed {
  stageId: number;
  round: number;
  leg: number | null;
  slots: number;
}

// 生产 233 场的 (stage, round, leg) 组合：顶级 132 + 次级预赛 56 + 附加赛 2 + 杯赛小组 30 + 杯赛淘汰 13。
// stage3/4（决赛阶段）目前还没有比赛，但映射行已经就位。
export const S9_MATCHES: MatchSeed[] = [
  ...Array.from({ length: 22 }, (_, i) => ({ stageId: 1, round: i + 1, leg: null, slots: 6 })),
  ...Array.from({ length: 14 }, (_, i) => ({ stageId: 2, round: i + 1, leg: null, slots: 4 })),
  { stageId: 5, round: 1, leg: 1, slots: 1 },
  { stageId: 5, round: 1, leg: 2, slots: 1 },
  ...Array.from({ length: 3 }, (_, i) => ({ stageId: 6, round: i + 1, leg: null, slots: 10 })),
  { stageId: 7, round: 1, leg: 1, slots: 4 },
  { stageId: 7, round: 1, leg: 2, slots: 4 },
  { stageId: 7, round: 2, leg: 1, slots: 2 },
  { stageId: 7, round: 2, leg: 2, slots: 2 },
  { stageId: 7, round: 3, leg: null, slots: 1 },
];

/** 在全量迁移后的空库上铺 S9：user/season/3 赛事/7 stage/52 窗/58 映射/233 场。 */
export function seedS9(sqlite: DatabaseSync): void {
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)").run();
  const insTournament = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (?, 1, ?, ?, 'running', 1)"
  );
  insTournament.run(1, "S9 | 顶级联赛", "round_robin");
  insTournament.run(2, "S9 | 次级联赛", "round_robin");
  insTournament.run(3, "S9 | 冠军杯", "group_knockout");

  // stage 的 config_json 用生产真实串：stage3/4 有 source（决赛阶段），stage2 没有
  const insStage = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, ?, ?, ?, ?)"
  );
  insStage.run(1, 1, "round_robin", 1, '{"loops":2}');
  insStage.run(2, 2, "round_robin", 1, '{"loops":2}');
  insStage.run(
    3,
    2,
    "round_robin",
    2,
    '{"loops":2,"source":{"from":1,"to":4,"fromStage":2},"carry":{"mode":"record","multiplier":1.0,"fromStage":2}}'
  );
  insStage.run(
    4,
    2,
    "round_robin",
    3,
    '{"loops":2,"source":{"from":5,"to":8,"fromStage":2},"carry":{"mode":"record","multiplier":1,"fromStage":2}}'
  );
  insStage.run(5, 2, "elim", 4, '{"legs":2,"third_place":false,"source":{"from":2,"to":3,"fromStage":3}}');
  insStage.run(
    6,
    3,
    "group",
    1,
    '{"group_count":5,"group_size":4,"loops":1,"qualify_per_group":2,"cross":["A1-B2","B1-A2","C1-D2","D1-C2","E1-A2"]}'
  );
  insStage.run(
    7,
    3,
    "elim",
    2,
    '{"legs":2,"third_place":false,"source":{"from":1,"to":8,"fromStage":6},"final_legs":1}'
  );

  const insWindow = sqlite.prepare(
    `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end, slot_override, locked_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const tournamentOf = (id: number) => (id <= 22 ? 1 : id <= 44 ? 2 : 3);
  for (const w of S9_WINDOWS) {
    insWindow.run(
      w.id,
      tournamentOf(w.id),
      w.stream,
      w.round,
      w.leg,
      w.week,
      w.dayStart,
      w.dayEnd,
      w.slotOverride ?? null,
      w.lockedAt ?? null
    );
  }

  // 0039 的 58 行映射：键保持窗口原键（37..42 仍是 playoff 1..6），display_round 表达次级决赛
  // 阶段的「显示轮次 15..20」；stage5 附加赛挂 round=0 两窗，display 留空。
  const insMapping = sqlite.prepare(
    `INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
     VALUES (?, ?, ?, ?, ?)`
  );
  for (let r = 1; r <= 22; r += 1) insMapping.run(1, r, 0, r, r);
  for (let r = 1; r <= 14; r += 1) insMapping.run(2, r, 0, 22 + r, r);
  for (let r = 1; r <= 6; r += 1) {
    insMapping.run(3, r, 0, 36 + r, r + 14);
    insMapping.run(4, r, 0, 36 + r, r + 14);
  }
  insMapping.run(5, 1, 1, 43, null);
  insMapping.run(5, 1, 2, 44, null);
  for (let r = 1; r <= 3; r += 1) insMapping.run(6, r, 0, 44 + r, r);
  insMapping.run(7, 1, 1, 48, 1);
  insMapping.run(7, 1, 2, 49, 1);
  insMapping.run(7, 2, 1, 50, 2);
  insMapping.run(7, 2, 2, 51, 2);
  insMapping.run(7, 3, 0, 52, 3);

  const insMatch = sqlite.prepare("INSERT INTO match (stage_id, round, slot, leg) VALUES (?, ?, ?, ?)");
  for (const m of S9_MATCHES) {
    for (let slot = 1; slot <= m.slots; slot += 1) insMatch.run(m.stageId, m.round, slot, m.leg);
  }
}
