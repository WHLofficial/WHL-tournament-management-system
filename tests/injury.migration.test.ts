// 0041 迁移口径测试：存量 return_day 统一 +1、legacy_lifecycle=1，新行默认 0。
// 这里不复用 applyMigrations（它一次跑完全部），而是先跑到 0040、造存量行、再单独跑 0041。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { insertPlayer } from "./d1";

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));

function applyUpTo(sqlite: DatabaseSync, last: string): void {
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && f <= last)
    .sort()) {
    sqlite.exec(readFileSync(dir + file, "utf8"));
  }
}

function seedInjury(sqlite: DatabaseSync, id: number, returnDay: number | null): void {
  sqlite
    .prepare("INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day) VALUES (?, 10, 100, ?, '脚踝扭伤', 3, ?)")
    .run(id, 900 + id, returnDay);
}

function legacyDb(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyUpTo(sqlite, "0040_injury_calendar.sql");
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)")
    .run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(iso);
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "张三" });
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (800, 70, 1, 1, 500, 501, 'finished')")
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 1)")
    .run();
  for (const id of [901, 902, 903, 904]) {
    sqlite
      .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, created_by) VALUES (?, 800, 500, 100, 'injury_major', 1)")
      .run(id);
  }
  return sqlite;
}

describe("0041 伤停生命周期迁移", () => {
  it("存量 return_day 统一 +1，且全部标记 legacy_lifecycle=1（含无复出日的 0 场记录）", () => {
    const sqlite = legacyDb();
    seedInjury(sqlite, 1, 20);
    seedInjury(sqlite, 2, null);

    sqlite.exec(readFileSync(dir + "0041_injury_lifecycle.sql", "utf8"));

    expect(sqlite.prepare("SELECT return_day, legacy_lifecycle FROM injury WHERE id = 1").get()).toEqual({
      return_day: 21,
      legacy_lifecycle: 1,
    });
    expect(sqlite.prepare("SELECT return_day, legacy_lifecycle FROM injury WHERE id = 2").get()).toEqual({
      return_day: null,
      legacy_lifecycle: 1,
    });
    // 新增生命周期列默认值：未伤愈、未暂停
    expect(
      sqlite.prepare("SELECT healed_at, healed_source, auto_heal_paused FROM injury WHERE id = 1").get(),
    ).toEqual({ healed_at: null, healed_source: null, auto_heal_paused: 0 });
    // 生命周期索引已建
    expect(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_injury_lifecycle'").get(),
    ).toEqual({ name: "idx_injury_lifecycle" });
  });

  it("0041 之后写入的新行 legacy_lifecycle 默认 0", () => {
    const sqlite = legacyDb();
    sqlite.exec(readFileSync(dir + "0041_injury_lifecycle.sql", "utf8"));
    seedInjury(sqlite, 3, 9);
    expect(sqlite.prepare("SELECT return_day, legacy_lifecycle FROM injury WHERE id = 3").get()).toEqual({
      return_day: 9,
      legacy_lifecycle: 0,
    });
  });

  it("healed_source 只允许 auto / manual", () => {
    const sqlite = legacyDb();
    sqlite.exec(readFileSync(dir + "0041_injury_lifecycle.sql", "utf8"));
    seedInjury(sqlite, 4, 9);
    sqlite.prepare("UPDATE injury SET healed_at = '2026-12-05T00:00:00.000Z', healed_source = 'auto' WHERE id = 4").run();
    expect(() =>
      sqlite.prepare("UPDATE injury SET healed_source = 'other' WHERE id = 4").run(),
    ).toThrow(/CHECK constraint failed/);
  });
});
