// 伤停迁移口径测试。
// 0041：存量 return_day 统一 +1、legacy_lifecycle=1，新行默认 0。
// 0042：球队快照与缺阵归属列、保守回填、无赛季存量冻结、外键 ON DELETE SET NULL。
// 这里不复用 applyMigrations（它一次跑完全部），而是先跑到上一份、造存量行、再单独跑目标文件。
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

// 0042 球队快照夹具（0041 状态）：队 10 红（受伤队）、11 蓝（球员 100 的开放窗口）、
// 13 绿（未报名任何赛事，用于外键删除用例）；赛季 9；登记 1 旧赛季 + auto 缺阵行、
// 登记 2 无赛季映射 + 缺阵行全部完赛、登记 3 无赛季映射 + 一条 pending 缺阵行。
function snapshotDb(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyUpTo(sqlite, "0041_injury_lifecycle.sql");
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)")
    .run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(iso);
  // 队 10 不写 logo_key：迁移后 team_logo_key_snapshot 必须保持 NULL。
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(iso);
  sqlite.prepare("UPDATE team SET logo_key = 'team/11.png' WHERE id = 11").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (13, 1, '绿队', ?)").run(iso);
  insertPlayer(sqlite, { id: 100, teamId: 11, name: "张三" });
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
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
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (801, 70, 1, 2, 500, 501, 'finished')")
    .run();
  sqlite
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (802, 70, 2, 1, 500, 501, 'pending')")
    .run();
  for (const id of [901, 902, 903]) {
    sqlite
      .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, created_by) VALUES (?, 800, 500, 100, 'injury_major', 1)")
      .run(id);
  }
  // 登记 1：受伤队 10、旧赛季 9、auto、带一条 auto 缺阵行（已完赛）。
  sqlite
    .prepare(
      "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, calendar_season_id, auto_expand) VALUES (1, 10, 100, 901, '脚踝扭伤', 3, 9, 1)",
    )
    .run();
  // 登记 2：受伤队 10、无赛季映射、缺阵行全部完赛 → 迁移应直接冻结。
  sqlite
    .prepare(
      "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, calendar_season_id, auto_expand) VALUES (2, 10, 100, 902, '膝伤', 2, NULL, 0)",
    )
    .run();
  // 登记 3：受伤队 10、无赛季映射、带一条 pending 缺阵行 → 不冻结。
  sqlite
    .prepare(
      "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, calendar_season_id, auto_expand) VALUES (3, 10, 100, 903, '拉伤', 4, NULL, 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (1, 800, 'auto')").run();
  sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (2, 801, 'manual')").run();
  sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (3, 802, 'auto')").run();
  return sqlite;
}

describe("0042 球队快照与缺阵归属迁移", () => {
  it("给 injury/injury_miss 补七个可空列，并保守回填（current_team_id = team_id、无赛季存量冻结）", () => {
    const sqlite = snapshotDb();
    // 单独执行新文件：applyUpTo 的 f <= last 是字符串比较，0042_injury… 排在
    // 0042_public… 之前，不能靠文件区间截断把新迁移排除在外。
    sqlite.exec(readFileSync(dir + "0042_injury_team_snapshot.sql", "utf8"));

    const injuryCols = sqlite.prepare("PRAGMA table_info(injury)").all() as Array<{ name: string }>;
    const injuryMissCols = sqlite.prepare("PRAGMA table_info(injury_miss)").all() as Array<{ name: string }>;
    const names = new Set(injuryCols.map((c) => c.name));
    for (const col of [
      "team_name_snapshot",
      "team_logo_key_snapshot",
      "current_team_id",
      "season_end_team_id",
      "season_end_team_name_snapshot",
      "season_end_team_logo_key_snapshot",
    ]) {
      expect(names.has(col), `injury.${col}`).toBe(true);
    }
    expect(injuryMissCols.map((c) => c.name)).toContain("team_id");

    // 受伤时快照取 team 当前值；队 10 没有 logo_key，快照必须保持 NULL。
    expect(
      sqlite.prepare("SELECT team_name_snapshot, team_logo_key_snapshot FROM injury WHERE id = 1").get(),
    ).toEqual({ team_name_snapshot: "红队", team_logo_key_snapshot: null });

    // 旧赛季登记 + 球员已转会：回填不取现在的开放窗口，展示队仍是受伤队 10（不是 11）。
    expect(
      sqlite
        .prepare(
          "SELECT current_team_id, COALESCE(season_end_team_id, current_team_id, team_id) AS display_team_id FROM injury WHERE id = 1",
        )
        .get(),
    ).toEqual({ current_team_id: 10, display_team_id: 10 });

    // injury_miss.team_id 回填为 injury.team_id。
    expect(sqlite.prepare("SELECT DISTINCT team_id FROM injury_miss").all()).toEqual([{ team_id: 10 }]);

    // 登记 2（无赛季映射、缺阵行全部完赛）直接冻结成受伤队；登记 3（有 pending）不冻结。
    expect(
      sqlite
        .prepare(
          "SELECT season_end_team_id, season_end_team_name_snapshot, season_end_team_logo_key_snapshot FROM injury WHERE id = 2",
        )
        .get(),
    ).toEqual({ season_end_team_id: 10, season_end_team_name_snapshot: "红队", season_end_team_logo_key_snapshot: null });
    expect(sqlite.prepare("SELECT season_end_team_id FROM injury WHERE id = 3").get()).toEqual({
      season_end_team_id: null,
    });
    // 有赛季映射的登记 1 也不冻结（赛季关闭交给代码）。
    expect(sqlite.prepare("SELECT season_end_team_id FROM injury WHERE id = 1").get()).toEqual({
      season_end_team_id: null,
    });
  });

  it("三个新外键都是 ON DELETE SET NULL：删队后 current_team_id/season_end_team_id/injury_miss.team_id 置空", () => {
    const sqlite = snapshotDb();
    sqlite.exec(readFileSync(dir + "0042_injury_team_snapshot.sql", "utf8"));
    sqlite
      .prepare("UPDATE injury SET current_team_id = 13, season_end_team_id = 13 WHERE id = 1")
      .run();
    sqlite.prepare("UPDATE injury_miss SET team_id = 13 WHERE injury_id = 1").run();

    expect(() => sqlite.prepare("DELETE FROM team WHERE id = 13").run()).not.toThrow();

    expect(
      sqlite.prepare("SELECT current_team_id, season_end_team_id FROM injury WHERE id = 1").get(),
    ).toEqual({ current_team_id: null, season_end_team_id: null });
    expect(sqlite.prepare("SELECT team_id FROM injury_miss WHERE injury_id = 1").get()).toEqual({ team_id: null });
    // 受伤队列不随删队变化（team_id 是 NOT NULL 的级联外键，这里队 10 没删）。
    expect(sqlite.prepare("SELECT team_id FROM injury WHERE id = 1").get()).toEqual({ team_id: 10 });
  });
});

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
