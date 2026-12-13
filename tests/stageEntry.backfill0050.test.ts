// 0050 回填：0043 之后才生成的阶段补名册。
// 与 tests/stageEntry.test.ts 同法：先跑到 0049、造出「决赛阶段已有对阵但没有名册行」
// 的现场，再单独执行 0050 —— applyMigrations 一次跑全时迁移发生在数据之前，测不到回填。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
const MIGRATION = "0050_backfill_stage_entry.sql";

function applyUntil(sqlite: DatabaseSync, migration: string): void {
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && f < migration)
    .sort()) {
    sqlite.exec(readFileSync(dir + file, "utf8"));
  }
}

const run0050 = (sqlite: DatabaseSync) => sqlite.exec(readFileSync(dir + MIGRATION, "utf8"));

const iso = "2026-01-01T00:00:00Z";
type Roster = [entryId: number, name: string, pts: number, gf: number, ga: number];

// S9 次级的形状：预赛 8 队 → 冲刺组取 1-4、挑战组取 5-8；升级附加赛还没落位。
function freshSqlite(roster: Roster[]): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyUntil(sqlite, MIGRATION);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (2, 1, 'S9 | 次级联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  const stage = (id: number, kind: string, sort: number, config: unknown) =>
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, 2, ?, ?, ?, ?)"
      )
      .run(id, kind, sort, `阶段${sort}`, JSON.stringify(config));
  stage(2, "round_robin", 1, { loops: 2 });
  stage(3, "round_robin", 2, {
    loops: 2,
    source: { from: 1, to: 4, fromStage: 2 },
    carry: { mode: "record", multiplier: 1, fromStage: 2 },
  });
  stage(4, "round_robin", 3, {
    loops: 2,
    source: { from: 5, to: 8, fromStage: 2 },
    carry: { mode: "record", multiplier: 1, fromStage: 2 },
  });
  stage(5, "elim", 4, { legs: 2, third_place: false, source: { from: 2, to: 3, fromStage: 3 } });
  // 配置了但还没抽签的阶段：0050 不该预先写名册
  stage(6, "round_robin", 5, { loops: 2, source: { from: 1, to: 4, fromStage: 2 } });

  roster.forEach(([id, name, pts, gf, ga], i) => {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 2, ?, ?)").run(id, id, i + 1);
    // 预赛已完成：standing 与 initial 名册都在
    sqlite.prepare("INSERT INTO standing (stage_id, entry_id, pts, gf, ga) VALUES (2, ?, ?, ?, ?)").run(id, pts, gf, ga);
    sqlite
      .prepare(
        "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (2, 2, ?, 'initial', ?, 'active')"
      )
      .run(id, i + 1);
  });

  const pending = (id: number, stageId: number, round: number, slot: number, home: number, away: number) =>
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')"
      )
      .run(id, stageId, round, slot, home, away);
  let mid = 900;
  for (const [stageId, pool] of [
    [3, roster.slice(0, 4)],
    [4, roster.slice(4)],
  ] as const) {
    if (pool.length < 2) continue;
    for (let r = 1; r <= 3; r++) {
      pending(mid++, stageId, r, 1, pool[(r - 1) % pool.length][0], pool[r % pool.length][0]);
    }
  }
  // 附加赛空壳：两回合都在，但队还没落位
  pending(950, 5, 1, 1, null as never, null as never);
  pending(951, 5, 1, 2, null as never, null as never);
  return sqlite;
}

const ROSTER: Roster[] = [
  [8, "皇家马德里", 35, 40, 11],
  [6, "诺丁汉森林", 34, 38, 18],
  [1, "阿斯顿维拉(CPU)", 21, 26, 21],
  [3, "阿森纳", 16, 20, 31],
  [5, "奥林匹亚科斯", 14, 22, 32],
  [7, "RB莱比锡", 14, 18, 36],
  [4, "曼城(CPU)", 12, 20, 26],
  [2, "拜仁慕尼黑", 10, 15, 30],
];

describe("0050 阶段名册回填", () => {
  it("按来源名次与区间补出 range 名册，seed 为区间内序号", () => {
    const sqlite = freshSqlite(ROSTER);
    run0050(sqlite);
    const rows = (stageId: number) =>
      sqlite
        .prepare("SELECT entry_id, entry_source, seed, from_stage_id FROM stage_entry WHERE stage_id = ? ORDER BY seed")
        .all(stageId) as { entry_id: number; entry_source: string; seed: number; from_stage_id: number | null }[];

    expect(rows(3)).toEqual([
      { entry_id: 8, entry_source: "range", seed: 1, from_stage_id: 2 },
      { entry_id: 6, entry_source: "range", seed: 2, from_stage_id: 2 },
      { entry_id: 1, entry_source: "range", seed: 3, from_stage_id: 2 },
      { entry_id: 3, entry_source: "range", seed: 4, from_stage_id: 2 },
    ]);
    expect(rows(4)).toEqual([
      { entry_id: 5, entry_source: "range", seed: 1, from_stage_id: 2 },
      { entry_id: 7, entry_source: "range", seed: 2, from_stage_id: 2 },
      { entry_id: 4, entry_source: "range", seed: 3, from_stage_id: 2 },
      { entry_id: 2, entry_source: "range", seed: 4, from_stage_id: 2 },
    ]);
    // 淘汰赛还没落位、没抽签的阶段没有名册
    expect(rows(5)).toEqual([]);
    expect(rows(6)).toEqual([]);
  });

  it("反复执行不新增也不改已有行", () => {
    const sqlite = freshSqlite(ROSTER);
    run0050(sqlite);
    const before = sqlite.prepare("SELECT * FROM stage_entry ORDER BY id").all();
    run0050(sqlite);
    expect(sqlite.prepare("SELECT * FROM stage_entry ORDER BY id").all()).toEqual(before);
  });

  it("名次行缺失的报名退回 backfill、seed 0，不猜区间", () => {
    const sqlite = freshSqlite(ROSTER);
    // 场次里出现了，但来源阶段没有名次行（历史脏数据/名次缓存缺失）
    sqlite.prepare("DELETE FROM standing WHERE stage_id = 2 AND entry_id = 8").run();
    run0050(sqlite);
    const row = sqlite
      .prepare("SELECT entry_source, seed FROM stage_entry WHERE stage_id = 3 AND entry_id = 8")
      .get() as { entry_source: string; seed: number };
    expect(row).toEqual({ entry_source: "backfill", seed: 0 });
  });
});
