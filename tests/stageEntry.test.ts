// 阶段名册 stage_entry（0043）的迁移回填与读取层。
// 回填断言必须在「存量数据已存在」的库上执行 0043，所以没有用 applyMigrations 一次跑全：
// 先跑到 0042、造赛事/阶段/报名/场次夹具，再单独执行 0043（与 tests/injury.migration.test.ts 同法）。
// 空库整体迁移路径由最后一个用例经 createTestDb（内部调用 applyMigrations）覆盖。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createTestDb, createTestD1, sqlAll, sqlGet } from "./d1";
import {
  ensureInitialStageEntries,
  listStageEntries,
  stageRosterState,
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

// 夹具：赛事 7 —— 阶段 70（第一阶段 round_robin）、71（分组阶段，group 110）、
// 72（历史 source.entries）、73（空阶段）；报名 500-503 = 队 10-13（seed 1-4），
// 502 挂在阶段 71 的 group 110；阶段 70 场次 800（500 vs 501），阶段 71 场次 810（502 vs 503）。
function legacyDb(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyUpToStageEntry(sqlite);
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)",
    )
    .run();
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

function migratedDb(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = legacyDb();
  runStageEntryMigration(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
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
