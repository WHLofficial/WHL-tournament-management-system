// 阶段名册 stage_entry（0043）的迁移回填与读取层。
// 回填断言必须在「存量数据已存在」的库上执行 0043，所以没有用 applyMigrations 一次跑全：
// 先跑到 0042、造赛事/阶段/报名/场次夹具，再单独执行 0043（与 tests/injury.migration.test.ts 同法）。
// 空库整体迁移路径由最后一个用例经 createTestDb（内部调用 applyMigrations）覆盖。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createTestDb, createTestD1, sqlAll, sqlGet } from "./d1";
import type { StageRosterState } from "../shared/types";
import {
  ensureInitialStageEntries,
  listStageEntries,
  listStageEntriesForStages,
  stageRosterState,
  stageRosterStates,
} from "../worker/lib/stageEntry";

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
const MIGRATION = "0043_stage_entry.sql";

function applyUpToStageEntry(sqlite: DatabaseSync): void {
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && f < MIGRATION)
    .sort()) {
    sqlite.exec(readFileSync(dir + file, "utf8"));
  }
}

function runStageEntryMigration(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(dir + MIGRATION, "utf8"));
}

function freshSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyUpToStageEntry(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)",
    )
    .run();
  return sqlite;
}

// 夹具：赛事 7 —— 阶段 70（第一阶段 round_robin）、71（分组阶段，group 110）、
// 72（历史 source.entries）、73（空阶段）；报名 500-503 = 队 10-13（seed 1-4），
// 502 挂在阶段 71 的 group 110；阶段 70 场次 800（500 vs 501），阶段 71 场次 810（502 vs 503）。
function legacyDb(): DatabaseSync {
  const sqlite = freshSqlite();
  const iso = "2026-01-01T00:00:00Z";
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (12, 1, '绿队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (13, 1, '黄队', ?)").run(iso);
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (71, 7, 'group', 2)").run();
  sqlite.prepare("INSERT INTO \"group\" (id, stage_id, name, sort_order) VALUES (110, 71, 'A', 1)").run();
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (72, 7, 'elim', 3, '{\"source\":{\"entries\":[503]}}')",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (73, 7, 'round_robin', 4)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (502, 7, 12, 3)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (503, 7, 13, 4)").run();
  sqlite.prepare("UPDATE entry SET group_id = 110 WHERE id = 502").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (800, 70, 1, 1, 500, 501, 'pending')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (810, 71, 1, 2, 502, 503, 'pending')",
    )
    .run();
  return sqlite;
}

// 夹具：赛事 10 —— 原第一阶段已被删，最早幸存阶段 sort_order=2（没有 sort_order=1 的阶段）；
// 报名 600-602 = 队 30-32（seed 1-3），600/601 已在阶段 100 的场次 900 打过。
function noSortOneDb(): DatabaseSync {
  const sqlite = freshSqlite();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (30, 1, '甲队')").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (31, 1, '乙队')").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (32, 1, '丙队')").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (10, 1, '残阵赛', 'round_robin', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (100, 10, 'round_robin', 2)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600, 10, 30, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (601, 10, 31, 2)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (602, 10, 32, 3)").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (900, 100, 1, 1, 600, 601, 'pending')",
    )
    .run();
  return sqlite;
}

// 夹具：赛事 11 —— 首阶段本身就是分组阶段（kind='group'），group 120 挂在首阶段；
// 报名 700（seed 1，group 120）、701（seed 2）= 队 40/41。
function groupFirstStageDb(): DatabaseSync {
  const sqlite = freshSqlite();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (40, 1, '丁队')").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (41, 1, '戊队')").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (11, 1, '分组赛', 'group_knockout', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (111, 11, 'group', 1)").run();
  sqlite.prepare("INSERT INTO \"group\" (id, stage_id, name, sort_order) VALUES (120, 111, 'A', 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (700, 11, 40, 1, 120)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (701, 11, 41, 2)").run();
  return sqlite;
}

// 夹具：赛事 9 —— 阶段 89（首阶段）、90（source.entries=[1,999]）、
// 92（source.entries 指向赛事 12 的报名 2）。报名 1 属于赛事 9（队 20），
// 报名 2 属于赛事 12（队 21），999 不存在。
function dirtyBackfillDb(): DatabaseSync {
  const sqlite = freshSqlite();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (20, 1, '己队')").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (21, 1, '庚队')").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (9, 1, '脏数据赛', 'single_elim', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (89, 9, 'elim', 1)").run();
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (90, 9, 'elim', 2, '{\"source\":{\"entries\":[1,999]}}')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (92, 9, 'elim', 4, '{\"source\":{\"entries\":[2]}}')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (12, 1, '邻赛', 'single_elim', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (1, 9, 20, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (2, 12, 21, 1)").run();
  return sqlite;
}

// 夹具：赛事 13 —— 阶段 130（首阶段）、131（config_json 不是合法 JSON）。
function invalidJsonConfigDb(): DatabaseSync {
  const sqlite = freshSqlite();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (22, 1, '辛队')").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (13, 1, '坏配置赛', 'single_elim', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (130, 13, 'elim', 1)").run();
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (131, 13, 'elim', 2, 'not json')")
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (3, 13, 22, 1)").run();
  return sqlite;
}

function migratedFrom(sqlite: DatabaseSync): { sqlite: DatabaseSync; db: D1Database } {
  runStageEntryMigration(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
}

function migratedDb(): { sqlite: DatabaseSync; db: D1Database } {
  return migratedFrom(legacyDb());
}

type RosterRow = {
  entry_id: number;
  entry_source: string;
  seed: number;
  status: string;
  group_id: number | null;
};

describe("0043 stage_entry 回填", () => {
  it("第一阶段补全全部报名队，来源 initial、种子取 entry.seed", () => {
    const { sqlite } = migratedDb();
    const rows = sqlAll<RosterRow>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status, group_id FROM stage_entry WHERE stage_id = 70 ORDER BY seed",
    );
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.entry_id)).toEqual([500, 501, 502, 503]);
    expect(rows.map((r) => r.entry_source)).toEqual(["initial", "initial", "initial", "initial"]);
    expect(rows.map((r) => r.seed)).toEqual([1, 2, 3, 4]);
    expect(rows.every((r) => r.status === "active")).toBe(true);
  });

  it("其它阶段按 match 里出现过的队回填 backfill，组归属只挂本阶段的 group", () => {
    const { sqlite } = migratedDb();
    const rows = sqlAll<RosterRow>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status, group_id FROM stage_entry WHERE stage_id = 71 ORDER BY entry_id",
    );
    expect(rows).toEqual([
      { entry_id: 502, entry_source: "backfill", seed: 0, status: "active", group_id: 110 },
      { entry_id: 503, entry_source: "backfill", seed: 0, status: "active", group_id: null },
    ]);
  });

  it("历史 source.entries 转成 manual", () => {
    const { sqlite } = migratedDb();
    const rows = sqlAll<RosterRow>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status, group_id FROM stage_entry WHERE stage_id = 72",
    );
    expect(rows).toEqual([
      { entry_id: 503, entry_source: "manual", seed: 0, status: "active", group_id: null },
    ]);
  });

  it("重复执行迁移脚本不改变名册（幂等）", () => {
    const { sqlite } = migratedDb();
    const select = "SELECT stage_id, entry_id, entry_source, seed, status, group_id FROM stage_entry ORDER BY stage_id, entry_id";
    const before = sqlAll<Record<string, unknown>>(sqlite, select);
    expect(before.length).toBeGreaterThan(0);
    runStageEntryMigration(sqlite);
    expect(sqlAll<Record<string, unknown>>(sqlite, select)).toEqual(before);
  });
});

describe("0043 回填 4 脏数据容错", () => {
  it("source.entries 里不存在或别的赛事的 id 跳过，只插同赛事合法 id", () => {
    const { sqlite } = migratedFrom(dirtyBackfillDb());
    const rows = sqlAll<RosterRow>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status, group_id FROM stage_entry WHERE stage_id = 90",
    );
    expect(rows).toEqual([{ entry_id: 1, entry_source: "manual", seed: 0, status: "active", group_id: null }]);
    // 92 的 [2] 指向赛事 12 的报名，不能算赛事 9 的 manual 行。
    expect(sqlAll<Record<string, unknown>>(sqlite, "SELECT 1 AS one FROM stage_entry WHERE stage_id = 92")).toEqual([]);
  });

  it("config_json 不是合法 JSON 时迁移不抛错，也不产生 manual 行", () => {
    const { sqlite } = migratedFrom(invalidJsonConfigDb());
    expect(sqlAll<Record<string, unknown>>(sqlite, "SELECT 1 AS one FROM stage_entry WHERE stage_id = 131")).toEqual([]);
    // 迁移整体跑完：首阶段的 initial 回填照常。
    expect(
      sqlAll<Record<string, unknown>>(
        sqlite,
        "SELECT 1 AS one FROM stage_entry WHERE stage_id = 130 AND entry_source = 'initial'",
      ),
    ).toHaveLength(1);
  });

  it("回填 2 跳过别赛事的 entry：场次脏数据不造出 tournament_id 不一致的行", () => {
    const sqlite = legacyDb();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (8, 1, '邀请赛', 'round_robin', 'running', 1)",
      )
      .run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (599, 8, 10, 1)").run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (811, 71, 1, 3, 599, NULL, 'pending')",
      )
      .run();

    const { sqlite: migrated } = migratedFrom(sqlite);
    expect(
      sqlAll<Record<string, unknown>>(migrated, "SELECT 1 AS one FROM stage_entry WHERE entry_id = 599"),
    ).toEqual([]);
    expect(
      sqlAll<{ entry_id: number }>(
        migrated,
        "SELECT entry_id FROM stage_entry WHERE stage_id = 71 ORDER BY entry_id",
      ).map((r) => r.entry_id),
    ).toEqual([502, 503]);
  });
});

describe("首阶段判定（同赛事没有更早阶段）", () => {
  it("没有 sort_order=1 时，最早幸存阶段仍补全全部报名队", () => {
    const { sqlite } = migratedFrom(noSortOneDb());
    const rows = sqlAll<RosterRow>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status, group_id FROM stage_entry WHERE stage_id = 100 ORDER BY seed",
    );
    expect(rows).toEqual([
      { entry_id: 600, entry_source: "initial", seed: 1, status: "active", group_id: null },
      { entry_id: 601, entry_source: "initial", seed: 2, status: "active", group_id: null },
      { entry_id: 602, entry_source: "initial", seed: 3, status: "active", group_id: null },
    ]);
  });

  it("最早幸存阶段丢了一行时 stageRosterState 报 missing_initial", async () => {
    const { sqlite, db } = migratedFrom(noSortOneDb());
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 100 AND entry_id = 602").run();
    expect(await stageRosterState(db, 100)).toBe("missing_initial");
  });
});

describe("分组首阶段", () => {
  it("首阶段是 group 时 initial 行带上本阶段的 group_id", async () => {
    const { sqlite, db } = migratedFrom(groupFirstStageDb());
    const rows = sqlAll<RosterRow>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status, group_id FROM stage_entry WHERE stage_id = 111 ORDER BY seed",
    );
    expect(rows).toEqual([
      { entry_id: 700, entry_source: "initial", seed: 1, status: "active", group_id: 120 },
      { entry_id: 701, entry_source: "initial", seed: 2, status: "active", group_id: null },
    ]);
    const dtos = await listStageEntries(db, 111);
    expect(dtos.map((d) => d.groupId)).toEqual([120, null]);
    // ensureInitialStageEntries 补行也要带上 group_id。
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 111 AND entry_id = 700").run();
    expect(await ensureInitialStageEntries(db, 11, 111)).toBe(1);
    expect(
      sqlGet<{ group_id: number | null }>(
        sqlite,
        "SELECT group_id FROM stage_entry WHERE stage_id = 111 AND entry_id = 700",
      ),
    ).toEqual({ group_id: 120 });
  });
});

describe("stageEntry 读取层", () => {
  it("listStageEntries 返回队伍名、按 seed 升序", async () => {
    const { db } = migratedDb();
    const rows = await listStageEntries(db, 70);
    expect(rows.map((r) => r.entryId)).toEqual([500, 501, 502, 503]);
    expect(rows.map((r) => r.teamId)).toEqual([10, 11, 12, 13]);
    expect(rows.map((r) => r.teamName)).toEqual(["红队", "蓝队", "绿队", "黄队"]);
    expect(rows.map((r) => r.seed)).toEqual([1, 2, 3, 4]);
    expect(rows.every((r) => r.entrySource === "initial" && r.status === "active")).toBe(true);
    expect(rows.every((r) => r.groupId === null && r.fromStageId === null)).toBe(true);
  });

  it("listStageEntries 把 active 排在 withdrawn 前（再按 seed）", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("UPDATE stage_entry SET status = 'withdrawn' WHERE stage_id = 70 AND entry_id = 500").run();
    const rows = await listStageEntries(db, 70);
    expect(rows.map((r) => r.entryId)).toEqual([501, 502, 503, 500]);
  });

  it("名册齐全且场次都在名册内 → ok", async () => {
    const { db } = migratedDb();
    expect(await stageRosterState(db, 70)).toBe("ok");
  });

  it("没有任何名册行 → empty", async () => {
    const { db } = migratedDb();
    expect(await stageRosterState(db, 73)).toBe("empty");
  });

  it("首阶段一行 active 都没有（0 行）→ missing_initial，不是 empty", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 70").run();
    expect(await stageRosterState(db, 70)).toBe("missing_initial");
  });

  it("后续阶段全部 withdrawn → empty（不是 matches_outside_roster）", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("UPDATE stage_entry SET status = 'withdrawn' WHERE stage_id = 71").run();
    expect(await stageRosterState(db, 71)).toBe("empty");
  });

  it("第一阶段有报名队缺 active 行 → missing_initial", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 70 AND entry_id = 500").run();
    expect(await stageRosterState(db, 70)).toBe("missing_initial");
    // 行存在但状态是 withdrawn 也算缺 active 行。
    sqlite
      .prepare(
        "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (7, 70, 500, 'initial', 1, 'withdrawn')",
      )
      .run();
    expect(await stageRosterState(db, 70)).toBe("missing_initial");
  });

  it("场次引用了名册外的 entry → matches_outside_roster", async () => {
    const { sqlite, db } = migratedDb();
    // 别的赛事的报名 599：满足 match 的外键，但不在阶段 70 的名册里。
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (8, 1, '邀请赛', 'round_robin', 'running', 1)",
      )
      .run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (599, 8, 10, 1)").run();
    sqlite.prepare("UPDATE match SET home_entry_id = 599 WHERE id = 800").run();
    expect(await stageRosterState(db, 70)).toBe("matches_outside_roster");
  });

  it("场次客队引用了名册外的 entry → matches_outside_roster", async () => {
    const { sqlite, db } = migratedDb();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (8, 1, '邀请赛', 'round_robin', 'running', 1)",
      )
      .run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (599, 8, 10, 1)").run();
    sqlite.prepare("UPDATE match SET away_entry_id = 599 WHERE id = 800").run();
    expect(await stageRosterState(db, 70)).toBe("matches_outside_roster");
  });

  it("ensureInitialStageEntries 只补缺失的报名队并返回新增行数", async () => {
    const { sqlite, db } = migratedDb();
    expect(await ensureInitialStageEntries(db, 7, 70)).toBe(0);
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 70 AND entry_id = 501").run();
    expect(await ensureInitialStageEntries(db, 7, 70)).toBe(1);
    expect(
      sqlGet<{ entry_source: string; seed: number; status: string }>(
        sqlite,
        "SELECT entry_source, seed, status FROM stage_entry WHERE stage_id = 70 AND entry_id = 501",
      ),
    ).toEqual({ entry_source: "initial", seed: 2, status: "active" });
  });

  it("空库跑完整迁移（applyMigrations 覆盖 0043）后名册为空", async () => {
    const { db } = createTestDb();
    expect(await listStageEntries(db, 1)).toEqual([]);
    expect(await stageRosterState(db, 1)).toBe("empty");
  });
});

describe("listStageEntriesForStages 批量名册", () => {
  it("逐阶段结果与 listStageEntries 完全一致（含空阶段与 withdrawn 排序）", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("UPDATE stage_entry SET status = 'withdrawn' WHERE stage_id = 70 AND entry_id = 500").run();
    const ids = [70, 71, 72, 73];
    const batch = await listStageEntriesForStages(db, ids);
    expect([...batch.keys()].sort((a, b) => a - b)).toEqual(ids);
    for (const id of ids) {
      expect(batch.get(id)).toEqual(await listStageEntries(db, id));
    }
    expect(batch.get(73)).toEqual([]);
  });

  it("stageIds 去重，不存在的阶段也返回空数组", async () => {
    const { db } = migratedDb();
    const batch = await listStageEntriesForStages(db, [70, 70, 999]);
    expect([...batch.keys()].sort((a, b) => a - b)).toEqual([70, 999]);
    expect(batch.get(999)).toEqual([]);
    expect(batch.get(70)).toEqual(await listStageEntries(db, 70));
  });

  it("超过 50 个阶段时分块查询并保留每个阶段的条目", async () => {
    const { db } = migratedDb();
    let prepares = 0;
    const counting = {
      prepare(sql: string) {
        prepares++;
        return (db as unknown as { prepare: (s: string) => unknown }).prepare(sql);
      },
    } as unknown as Parameters<typeof listStageEntriesForStages>[0];
    const ids = [...Array.from({ length: 50 }, (_, i) => 1000 + i), 70];
    const batch = await listStageEntriesForStages(counting, ids);
    expect(prepares).toBe(2);
    expect(batch.size).toBe(51);
    for (const id of ids) {
      if (id === 70) continue;
      expect(batch.get(id)).toEqual([]);
    }
    expect(batch.get(70)).toEqual(await listStageEntries(db, 70));
  });

  it("空 stageIds 返回空 map", async () => {
    const { db } = migratedDb();
    expect((await listStageEntriesForStages(db, [])).size).toBe(0);
  });
});

describe("stageRosterStates 批量名册健康度", () => {
  const STAGES_7 = [
    { id: 70, sort_order: 1 },
    { id: 71, sort_order: 2 },
    { id: 72, sort_order: 3 },
    { id: 73, sort_order: 4 },
  ];

  // 逐阶段与单阶段版本比对，返回批量结果供进一步断言。
  async function expectMatchesSingle(
    db: D1Database,
    tournamentId: number,
    stages: { id: number; sort_order: number }[],
  ): Promise<Map<number, StageRosterState>> {
    const batch = await stageRosterStates(db, tournamentId, stages);
    expect([...batch.keys()].sort((a, b) => a - b)).toEqual(stages.map((s) => s.id).sort((a, b) => a - b));
    for (const s of stages) {
      expect(batch.get(s.id)).toBe(await stageRosterState(db, s.id));
    }
    return batch;
  }

  it("ok 与 empty 场景逐阶段与 stageRosterState 一致", async () => {
    const { db } = migratedDb();
    const batch = await expectMatchesSingle(db, 7, STAGES_7);
    expect([70, 71, 72].map((id) => batch.get(id))).toEqual(["ok", "ok", "ok"]);
    expect(batch.get(73)).toBe("empty");
  });

  it("首阶段缺报名队（含 0 行名册）→ missing_initial，与单阶段一致", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 70 AND entry_id = 500").run();
    const batch = await expectMatchesSingle(db, 7, STAGES_7);
    expect(batch.get(70)).toBe("missing_initial");

    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 70").run();
    const empty = await expectMatchesSingle(db, 7, STAGES_7);
    expect(empty.get(70)).toBe("missing_initial");
  });

  it("场次主/客队引用名册外 entry → matches_outside_roster，与单阶段一致", async () => {
    const { sqlite, db } = migratedDb();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (8, 1, '邀请赛', 'round_robin', 'running', 1)",
      )
      .run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (599, 8, 10, 1)").run();
    sqlite.prepare("UPDATE match SET home_entry_id = 599 WHERE id = 800").run();
    let batch = await expectMatchesSingle(db, 7, STAGES_7);
    expect(batch.get(70)).toBe("matches_outside_roster");

    sqlite.prepare("UPDATE match SET home_entry_id = 500, away_entry_id = 599 WHERE id = 800").run();
    batch = await expectMatchesSingle(db, 7, STAGES_7);
    expect(batch.get(70)).toBe("matches_outside_roster");
  });

  it("后续阶段全部 withdrawn → empty，不误报 matches_outside_roster", async () => {
    const { sqlite, db } = migratedDb();
    sqlite.prepare("UPDATE stage_entry SET status = 'withdrawn' WHERE stage_id = 71").run();
    const batch = await expectMatchesSingle(db, 7, STAGES_7);
    expect(batch.get(71)).toBe("empty");
  });

  it("最早幸存阶段（sort_order=2）仍按首阶段判定，缺行 → missing_initial", async () => {
    const { sqlite, db } = migratedFrom(noSortOneDb());
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 100 AND entry_id = 602").run();
    const stages = [{ id: 100, sort_order: 2 }];
    const batch = await expectMatchesSingle(db, 10, stages);
    expect(batch.get(100)).toBe("missing_initial");
  });

  it("多阶段混合：missing / outside / ok / empty 一次调用全部正确", async () => {
    const { sqlite, db } = migratedDb();
    // 70 首阶段缺 500 → missing_initial；71 缺 502 但仍有 active 503，场次 810 引用了名册外 502 → outside；
    // 72 名册齐全无场次 → ok；73 无任何名册行 → empty。
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 70 AND entry_id = 500").run();
    sqlite.prepare("DELETE FROM stage_entry WHERE stage_id = 71 AND entry_id = 502").run();
    const batch = await expectMatchesSingle(db, 7, STAGES_7);
    expect([...batch.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [70, "missing_initial"],
      [71, "matches_outside_roster"],
      [72, "ok"],
      [73, "empty"],
    ]);
  });

  it("空 stages 返回空 map", async () => {
    const { db } = migratedDb();
    expect((await stageRosterStates(db, 7, [])).size).toBe(0);
  });
});
