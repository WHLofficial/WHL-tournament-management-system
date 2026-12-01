// 0039 迁移：窗口 ↔ 阶段轮次显式映射（stage_round_window）+ S9 回填。
// 后续读端（DAO、排期）全部押在「stage + round + leg → window」的显式映射上，
// 这里的约束必须在 SQLite 真库上验过，不能只靠设计文档。
//
// 【与 plan §3.3 的偏差】本迁移不改窗口键：37–42 保持 stream='playoff', round=1..6，
// 连续编号 15..20 由映射行的 display_round 提供。原因见 0039 文件头注释——
// MAX(round) 判末轮（kickoffSeason.ts/kickoff.ts）、单场改期（kickoff.ts:973）、
// 赛历生成器（kickoffCalendar.ts）、前端文案（KickoffTab.tsx）都按现行键工作，
// 改键会立刻改变现网行为，而 plan §4 没有配套任务。0039 一行都不写已有表，
// 现网行为不变；等 §4 读端上线后再消除「决赛阶段挂在 playoff 流下」的语义偏差。
//
// 种子的形态取自生产 S9 副本：7 个 stage、52 条窗口、233 场比赛，
// 赛事名 / stage config_json / 窗口键 / (stage, round, leg) 组合与
// docs/superpowers/plans/2026-11-30-round-window-stage-mapping-plan.md §2 一致；
// week/day 是简化值，slot_override/locked_at 只在 40/47 上挂了人造值
//（用于断言这些字段被原样保留，迁移本就不碰窗口行）。
//
// 注意总行数是 58 不是 plan §3.2 写的 56：plan 把 stage7（冠军杯淘汰赛）记成 3 行，
// 只按 stage_round 数、漏了 1/4 决赛与半决赛各自的 leg1/leg2；只建 3 行的话
// stage7 次回合 6 场会查不到映射，违反同 plan §5「233 场无 unmapped」。
// 22+14+6+6+2+3+5 = 58，两个要求里「无 unmapped」是硬验收，行数口径按它修正。

import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyMigrations, sqlAll, sqlGet } from "./d1";

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));

// 回填只对迁移执行时已存在的数据生效：先在 0038 的库上造出 S9，再单独跑 0039
function dbBefore0039(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (f >= "0039") continue;
    sqlite.exec(readFileSync(dir + f, "utf8"));
  }
  return sqlite;
}

function run0039(sqlite: DatabaseSync): void {
  const f = readdirSync(dir).find((f) => f.startsWith("0039"));
  if (!f) throw new Error("migrations 里找不到 0039");
  sqlite.exec(readFileSync(dir + f, "utf8"));
}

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
// 键（tournament, stream, round, leg）与副本一致；40 挂 slot_override/locked_at、
// 47 挂 slot_override，用来看迁移不会动这些字段。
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
  // 次级决赛阶段 playoff 1..6 = id 37..42（week 23..28）——键不动，映射行挂在上面
  ...Array.from({ length: 6 }, (_, i) => ({
    id: i + 37,
    stream: "playoff" as const,
    round: i + 1,
    leg: null,
    week: i + 23,
    dayStart: i % 2 === 0 ? 5 : 6,
    dayEnd: 7,
    ...(i === 3 ? { slotOverride: '[{"time":"21:00","cap":2}]', lockedAt: "2026-11-28T10:00:00.000Z" } : {}),
  })),
  // 次级升级附加赛 playoff round=0 leg1/2 = id 43/44（week 30）
  { id: 43, stream: "playoff", round: 0, leg: 1, week: 30, dayStart: 2, dayEnd: 3 },
  { id: 44, stream: "playoff", round: 0, leg: 2, week: 30, dayStart: 6, dayEnd: 7 },
  // 冠军杯小组 group 1..3 = id 45..47（week 8/10/12）
  { id: 45, stream: "group", round: 1, leg: null, week: 8, dayStart: 2, dayEnd: 3 },
  { id: 46, stream: "group", round: 2, leg: null, week: 10, dayStart: 2, dayEnd: 3 },
  {
    id: 47,
    stream: "group",
    round: 3,
    leg: null,
    week: 12,
    dayStart: 2,
    dayEnd: 3,
    slotOverride: '[{"time":"21:00","cap":5}]',
  },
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

interface WindowRow {
  id: number;
  stream: string;
  round: number;
  leg: number | null;
  week: number;
  day_start: number;
  day_end: number;
  slot_override: string | null;
  locked_at: string | null;
}

// 生产 233 场的 (stage, round, leg) 组合：顶级 132 + 次级预赛 56 + 附加赛 2 + 杯赛小组 30 + 杯赛淘汰 13。
// stage3/4（决赛阶段）目前还没有比赛，但映射行已经就位。
const S9_MATCHES: MatchSeed[] = [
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

function seedS9(sqlite: DatabaseSync): void {
  sqlite.exec("INSERT INTO user (id, name, password_hash) VALUES (1, '管理员', 'x')");
  sqlite.exec("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)");
  const insTournament = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (?, 1, ?, ?, 'running', 1)",
  );
  insTournament.run(1, "S9 | 顶级联赛", "round_robin");
  insTournament.run(2, "S9 | 次级联赛", "round_robin");
  insTournament.run(3, "S9 | 冠军杯", "group_knockout");

  // stage 的 config_json 用生产真实串：stage3/4 有 source（决赛阶段），stage2 没有
  const insStage = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, ?, ?, ?, ?)",
  );
  insStage.run(1, 1, "round_robin", 1, '{"loops":2}');
  insStage.run(2, 2, "round_robin", 1, '{"loops":2}');
  insStage.run(
    3,
    2,
    "round_robin",
    2,
    '{"loops":2,"source":{"from":1,"to":4,"fromStage":2},"carry":{"mode":"record","multiplier":1.0,"fromStage":2}}',
  );
  insStage.run(
    4,
    2,
    "round_robin",
    3,
    '{"loops":2,"source":{"from":5,"to":8,"fromStage":2},"carry":{"mode":"record","multiplier":1,"fromStage":2}}',
  );
  insStage.run(5, 2, "elim", 4, '{"legs":2,"third_place":false,"source":{"from":2,"to":3,"fromStage":3}}');
  insStage.run(
    6,
    3,
    "group",
    1,
    '{"group_count":5,"group_size":4,"loops":1,"qualify_per_group":2,"cross":["A1-B2","B1-A2","C1-D2","D1-C2","E1-A2"]}',
  );
  insStage.run(
    7,
    3,
    "elim",
    2,
    '{"legs":2,"third_place":false,"source":{"from":1,"to":8,"fromStage":6},"final_legs":1}',
  );

  const insWindow = sqlite.prepare(
    `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end, slot_override, locked_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      w.lockedAt ?? null,
    );
  }

  const insMatch = sqlite.prepare("INSERT INTO match (stage_id, round, slot, leg) VALUES (?, ?, ?, ?)");
  for (const m of S9_MATCHES) {
    for (let slot = 1; slot <= m.slots; slot++) insMatch.run(m.stageId, m.round, slot, m.leg);
  }

  // 快照与版本都锚定 window id：0039 一行不写已有表，它们必须原样
  const insSnapshot = sqlite.prepare(
    "INSERT INTO schedule_snapshot (window_id, payload, created_by) VALUES (?, ?, 'admin@example.com')",
  );
  insSnapshot.run(10, '{"matches":6}');
  insSnapshot.run(37, '{"matches":4}');
  insSnapshot.run(48, '{"matches":4}');

  sqlite.exec(
    "INSERT INTO schedule_revision (id, season_id, revision, hash, status) VALUES (1, 1, 1, 'sha256:deadbeef', 'committed')",
  );
  const insAssignment = sqlite.prepare(
    `INSERT INTO schedule_revision_assignment
       (revision_id, season_id, segment_id, match_id, match_key, week, day, time)
     VALUES (1, 1, ?, ?, ?, ?, ?, ?)`,
  );
  insAssignment.run(37, 1, "2:1:1:", 23, 5, "18:30");
  insAssignment.run(43, 2, "5:1:1:1", 30, 2, "20:00");
  insAssignment.run(48, 200, "7:1:1:1", 20, 2, "21:00");
}

describe("0039 stage_round_window", () => {
  it("空库上全量迁移不报错，只建表不回填（CI / 新环境路径）", () => {
    const sqlite = new DatabaseSync(":memory:");
    expect(() => applyMigrations(sqlite)).not.toThrow();

    const cols = sqlAll<{ name: string }>(sqlite, "PRAGMA table_info(stage_round_window)").map((c) => c.name);
    expect(cols).toEqual(["stage_id", "stage_round", "leg", "window_id", "display_round"]);

    const indexes = sqlAll<{ name: string }>(sqlite, "PRAGMA index_list(stage_round_window)").map((i) => i.name);
    expect(indexes).toContain("idx_stage_round_window_window");

    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window")!.n).toBe(0);
  });

  it("S9 数据上回填 58 行（22+14+6+6+2+3+5），(stage, round, leg) 无重复", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    const perStage = sqlAll<{ stage_id: number; n: number }>(
      sqlite,
      "SELECT stage_id, COUNT(*) AS n FROM stage_round_window GROUP BY stage_id ORDER BY stage_id",
    );
    expect(perStage).toEqual([
      { stage_id: 1, n: 22 },
      { stage_id: 2, n: 14 },
      { stage_id: 3, n: 6 },
      { stage_id: 4, n: 6 },
      { stage_id: 5, n: 2 },
      { stage_id: 6, n: 3 },
      { stage_id: 7, n: 5 },
    ]);
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window")!.n).toBe(58);

    // 主键挡重复：同一 (stage, round, leg) 插第二行必须炸
    expect(() =>
      sqlite.exec("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id) VALUES (1, 1, 0, 1)"),
    ).toThrow();
  });

  it("顶级/预赛/小组：stage_round 与窗口 round 一一对应，display_round 同号", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    expect(sqlGet(sqlite, "SELECT * FROM stage_round_window WHERE stage_id = 1 AND stage_round = 1")).toEqual({
      stage_id: 1,
      stage_round: 1,
      leg: 0,
      window_id: 1,
      display_round: 1,
    });
    expect(sqlGet(sqlite, "SELECT * FROM stage_round_window WHERE stage_id = 1 AND stage_round = 22")).toEqual({
      stage_id: 1,
      stage_round: 22,
      leg: 0,
      window_id: 22,
      display_round: 22,
    });
    expect(sqlGet(sqlite, "SELECT * FROM stage_round_window WHERE stage_id = 2 AND stage_round = 14")).toEqual({
      stage_id: 2,
      stage_round: 14,
      leg: 0,
      window_id: 36,
      display_round: 14,
    });
    expect(sqlGet(sqlite, "SELECT * FROM stage_round_window WHERE stage_id = 6 AND stage_round = 3")).toEqual({
      stage_id: 6,
      stage_round: 3,
      leg: 0,
      window_id: 47,
      display_round: 3,
    });
  });

  it("stage3/4 指向同一组 6 个 window（id 37..42），stage_round 1..6、display 15..20，窗口键保持 playoff 1..6", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    const s3 = sqlAll<{ window_id: number }>(
      sqlite,
      "SELECT DISTINCT window_id FROM stage_round_window WHERE stage_id = 3 ORDER BY window_id",
    );
    const s4 = sqlAll<{ window_id: number }>(
      sqlite,
      "SELECT DISTINCT window_id FROM stage_round_window WHERE stage_id = 4 ORDER BY window_id",
    );
    expect(s3.map((r) => r.window_id)).toEqual([37, 38, 39, 40, 41, 42]);
    expect(s4.map((r) => r.window_id)).toEqual(s3.map((r) => r.window_id));

    expect(
      sqlAll(
        sqlite,
        "SELECT stage_id, stage_round, leg, window_id, display_round FROM stage_round_window WHERE stage_id IN (3, 4) ORDER BY stage_id, stage_round",
      ),
    ).toEqual([
      { stage_id: 3, stage_round: 1, leg: 0, window_id: 37, display_round: 15 },
      { stage_id: 3, stage_round: 2, leg: 0, window_id: 38, display_round: 16 },
      { stage_id: 3, stage_round: 3, leg: 0, window_id: 39, display_round: 17 },
      { stage_id: 3, stage_round: 4, leg: 0, window_id: 40, display_round: 18 },
      { stage_id: 3, stage_round: 5, leg: 0, window_id: 41, display_round: 19 },
      { stage_id: 3, stage_round: 6, leg: 0, window_id: 42, display_round: 20 },
      { stage_id: 4, stage_round: 1, leg: 0, window_id: 37, display_round: 15 },
      { stage_id: 4, stage_round: 2, leg: 0, window_id: 38, display_round: 16 },
      { stage_id: 4, stage_round: 3, leg: 0, window_id: 39, display_round: 17 },
      { stage_id: 4, stage_round: 4, leg: 0, window_id: 40, display_round: 18 },
      { stage_id: 4, stage_round: 5, leg: 0, window_id: 41, display_round: 19 },
      { stage_id: 4, stage_round: 6, leg: 0, window_id: 42, display_round: 20 },
    ]);

    // 键保持原样：那 6 窗还是 playoff 1..6，次级赛事（tournament 2）的 league 流
    // 最大轮仍是 14（MAX(round) 末轮口径不被扰动；顶级 league 15..22 是合法原键）
    expect(
      sqlAll(sqlite, "SELECT id, stream, round FROM round_window WHERE id IN (37,38,39,40,41,42) ORDER BY id"),
    ).toEqual([
      { id: 37, stream: "playoff", round: 1 },
      { id: 38, stream: "playoff", round: 2 },
      { id: 39, stream: "playoff", round: 3 },
      { id: 40, stream: "playoff", round: 4 },
      { id: 41, stream: "playoff", round: 5 },
      { id: 42, stream: "playoff", round: 6 },
    ]);
    expect(
      sqlGet<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM round_window WHERE stream = 'league' AND tournament_id = 2 AND round > 14",
      )!.n,
    ).toBe(0);
  });

  it("stage3/4 的映射行可按 match.round 直查（生成场次后即命中，含单场改期口径）", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    // 生产里 stage3/4 还没有比赛；这里模拟生成后的场次走同一查表键
    sqlite.exec("INSERT INTO match (stage_id, round, slot, leg) VALUES (3, 1, 1, NULL)");
    sqlite.exec("INSERT INTO match (stage_id, round, slot, leg) VALUES (4, 6, 1, NULL)");

    const lookup = (stageId: number, round: number) =>
      sqlAll<{ window_id: number; display_round: number }>(
        sqlite,
        `SELECT srw.window_id, srw.display_round
           FROM match m JOIN stage_round_window srw
             ON srw.stage_id = m.stage_id
            AND srw.stage_round = m.round
            AND srw.leg = COALESCE(m.leg, 0)
          WHERE m.stage_id = ? AND m.round = ?`,
        stageId,
        round,
      );
    expect(lookup(3, 1)).toEqual([{ window_id: 37, display_round: 15 }]);
    expect(lookup(4, 6)).toEqual([{ window_id: 42, display_round: 20 }]);
  });

  it("stage5 附加赛：两行 leg 1/2，display_round 为 NULL，窗口保持 playoff round=0", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    expect(
      sqlAll(
        sqlite,
        "SELECT stage_id, stage_round, leg, window_id, display_round FROM stage_round_window WHERE stage_id = 5 ORDER BY leg",
      ),
    ).toEqual([
      { stage_id: 5, stage_round: 1, leg: 1, window_id: 43, display_round: null },
      { stage_id: 5, stage_round: 1, leg: 2, window_id: 44, display_round: null },
    ]);
    expect(
      sqlAll(sqlite, "SELECT id, stream, round, leg FROM round_window WHERE stream = 'playoff' ORDER BY id"),
    ).toEqual([
      { id: 37, stream: "playoff", round: 1, leg: null },
      { id: 38, stream: "playoff", round: 2, leg: null },
      { id: 39, stream: "playoff", round: 3, leg: null },
      { id: 40, stream: "playoff", round: 4, leg: null },
      { id: 41, stream: "playoff", round: 5, leg: null },
      { id: 42, stream: "playoff", round: 6, leg: null },
      { id: 43, stream: "playoff", round: 0, leg: 1 },
      { id: 44, stream: "playoff", round: 0, leg: 2 },
    ]);
  });

  it("stage7 冠军杯淘汰赛：5 行（两回合各 leg1/2 + 决赛 leg0），display 1..3", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    expect(
      sqlAll(
        sqlite,
        "SELECT stage_round, leg, window_id, display_round FROM stage_round_window WHERE stage_id = 7 ORDER BY stage_round, leg",
      ),
    ).toEqual([
      { stage_round: 1, leg: 1, window_id: 48, display_round: 1 },
      { stage_round: 1, leg: 2, window_id: 49, display_round: 1 },
      { stage_round: 2, leg: 1, window_id: 50, display_round: 2 },
      { stage_round: 2, leg: 2, window_id: 51, display_round: 2 },
      { stage_round: 3, leg: 0, window_id: 52, display_round: 3 },
    ]);
  });

  it("233 场比赛按 stage+round+COALESCE(leg,0) 全部能查到窗口，52 条窗口全部被映射引用", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match")!.n).toBe(233);

    const unmapped = sqlAll<{ id: number; stage_id: number; round: number; leg: number | null }>(
      sqlite,
      `SELECT m.id, m.stage_id, m.round, m.leg
         FROM match m
        WHERE NOT EXISTS (
          SELECT 1 FROM stage_round_window srw
           WHERE srw.stage_id = m.stage_id
             AND srw.stage_round = m.round
             AND srw.leg = COALESCE(m.leg, 0))`,
    );
    expect(unmapped).toEqual([]);

    const orphans = sqlAll<{ id: number }>(
      sqlite,
      `SELECT w.id FROM round_window w
        WHERE NOT EXISTS (SELECT 1 FROM stage_round_window srw WHERE srw.window_id = w.id)`,
    );
    expect(orphans).toEqual([]);
  });

  it("窗口一行不动：迁移前后 52 条逐字段全等（现网行为不变的数据面证据）", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);

    const windowRows = () =>
      sqlAll<WindowRow>(
        sqlite,
        "SELECT id, stream, round, leg, week, day_start, day_end, slot_override, locked_at FROM round_window ORDER BY id",
      );
    const before = windowRows();
    expect(before.length).toBe(52);

    run0039(sqlite);

    expect(windowRows()).toEqual(before);
  });

  it("快照与排期版本不受影响：行数、segment_id 都不变", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);

    const before = {
      snapshots: sqlAll<{ id: number; window_id: number; payload: string }>(
        sqlite,
        "SELECT id, window_id, payload FROM schedule_snapshot ORDER BY id",
      ),
      assignments: sqlAll<{ segment_id: number; match_id: number }>(
        sqlite,
        "SELECT segment_id, match_id FROM schedule_revision_assignment ORDER BY match_id",
      ),
    };

    run0039(sqlite);

    expect(
      sqlAll(sqlite, "SELECT id, window_id, payload FROM schedule_snapshot ORDER BY id"),
    ).toEqual(before.snapshots);
    expect(
      sqlAll(sqlite, "SELECT segment_id, match_id FROM schedule_revision_assignment ORDER BY match_id"),
    ).toEqual(before.assignments);
  });

  it("重复执行幂等：行数不涨、窗口键不位移", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    expect(() => run0039(sqlite)).not.toThrow();
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window")!.n).toBe(58);
    expect(sqlGet<{ round: number }>(sqlite, "SELECT round FROM round_window WHERE id = 37")!.round).toBe(1);
    expect(
      sqlGet<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM round_window WHERE stream = 'league' AND tournament_id = 2 AND round > 14",
      )!.n,
    ).toBe(0);
  });

  it("外键级联：窗口删除时映射行跟着走，不留孤儿", () => {
    const sqlite = dbBefore0039();
    seedS9(sqlite);
    run0039(sqlite);

    sqlite.exec("DELETE FROM round_window WHERE id = 1");
    expect(
      sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window WHERE window_id = 1")!.n,
    ).toBe(0);
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window")!.n).toBe(57);
  });

  it("只认 S9：S10 数据的窗口一字不动、不回填", () => {
    const sqlite = dbBefore0039();
    sqlite.exec("INSERT INTO user (id, name, password_hash) VALUES (1, '管理员', 'x')");
    sqlite.exec("INSERT INTO season (id, name, weeks) VALUES (1, 'S10', 31)");
    sqlite.exec(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (1, 1, 'S10 | 次级联赛', 'round_robin', 'running', 1)",
    );
    sqlite.exec("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (1, 1, 'round_robin', 1, '{}')");
    sqlite.exec(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (1, 1, 1, 'playoff', 3, NULL, 9, 5, 7)`,
    );

    run0039(sqlite);

    expect(sqlGet<{ stream: string; round: number }>(sqlite, "SELECT stream, round FROM round_window WHERE id = 1")).toEqual({
      stream: "playoff",
      round: 3,
    });
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window")!.n).toBe(0);
  });

  it("重名赛事不会静默丢一半：IN 圈定让每个重名赛事的窗口各自回填", () => {
    // tournament.name 没有唯一约束；SQLite 的标量子查询遇到多行不报错、只取第一行
    //（node:sqlite 实测），所以圈定用 IN 而不是 `= (标量子查询)`：
    // 两个同名的"S9 | 次级联赛"各自的预赛窗口都能拿到映射行。
    const sqlite = dbBefore0039();
    sqlite.exec("INSERT INTO user (id, name, password_hash) VALUES (1, '管理员', 'x')");
    sqlite.exec("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)");
    sqlite.exec(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (2, 1, 'S9 | 次级联赛', 'round_robin', 'running', 1)",
    );
    sqlite.exec(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (3, 1, 'S9 | 次级联赛', 'round_robin', 'running', 1)",
    );
    sqlite.exec("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (1, 2, 'round_robin', 1, '{}')");
    sqlite.exec("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (2, 3, 'round_robin', 1, '{}')");
    sqlite.exec(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (1, 1, 2, 'league', 1, NULL, 5, 6, 7)`,
    );
    sqlite.exec(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (2, 1, 3, 'league', 1, NULL, 5, 6, 7)`,
    );

    run0039(sqlite);

    expect(
      sqlAll(
        sqlite,
        "SELECT stage_id, stage_round, leg, window_id, display_round FROM stage_round_window ORDER BY stage_id",
      ),
    ).toEqual([
      { stage_id: 1, stage_round: 1, leg: 0, window_id: 1, display_round: 1 },
      { stage_id: 2, stage_round: 1, leg: 0, window_id: 2, display_round: 1 },
    ]);
  });
});
