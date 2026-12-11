// T6a：整点 cron 与名册同步只入队伤停分片扫描，不再在请求路径里内联重算。
// 这里钉住名册同步后的 current_team 对账 + players scope 入队、空输入短路与入队失败不冒泡。
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { Bindings } from "../worker/env";
import { afterRosterSyncScan } from "../worker/lib/injury-scan-triggers";
import { applyMigrations, createTestD1, insertPlayer, sqlAll, sqlGet } from "./d1";

const iso = "2026-01-01T00:00:00.000Z";

/**
 * 球员 100 的开放窗口在队 11，但未冻结的旧伤登记还挂着展示队 10。
 * calendar_season_id 为 NULL，跳过赛季守卫，只验证 current_team_id 跟随。
 */
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);
  const insertTeam = sqlite.prepare(
    "INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)",
  );
  insertTeam.run(10, "红队", iso);
  insertTeam.run(11, "蓝队", iso);
  insertPlayer(sqlite, { id: 100, teamId: 11, name: "张三" });
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)",
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)")
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id,
                          score_home, score_away, status, kickoff_week, kickoff_day, finished_at)
       VALUES (800, 70, 1, 1, 500, 501, 3, 1, 'finished', 1, 1, ?)`,
    )
    .run(iso);
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, calendar_season_id, auto_expand, current_team_id) VALUES (1, 10, 100, 900, '踝关节扭伤', NULL, 1, 10)",
    )
    .run();
  return { sqlite, db: createTestD1(sqlite) };
}

function jobs(sqlite: DatabaseSync) {
  return sqlAll<{ kind: string; payload: string; status: string }>(
    sqlite,
    "SELECT kind, payload, status FROM background_job ORDER BY id",
  );
}

function envWith(db: D1Database): Bindings {
  return { DB: db } as unknown as Bindings;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("afterRosterSyncScan", () => {
  it("先对账 current_team，再入队一个 players scope 的伤停扫描", async () => {
    const { sqlite, db } = fixture();

    await afterRosterSyncScan(envWith(db), [100, 100]);

    expect(sqlGet<{ current_team_id: number }>(sqlite, "SELECT current_team_id FROM injury WHERE id = 1"))
      .toEqual({ current_team_id: 11 });
    const rows = jobs(sqlite);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("injury-recalc");
    expect(rows[0].status).toBe("pending");
    expect(JSON.parse(rows[0].payload)).toEqual({
      phase: "scan",
      scope: "players",
      generation: 0,
      trigger: "player_transfer",
      actorUserId: null,
      playerIds: [100],
      readModelQueries: ["rebuild=active&kinds=toplists,stats"],
    });
  });

  it("没有触达球员时既不对账也不入队", async () => {
    const { sqlite, db } = fixture();

    await afterRosterSyncScan(envWith(db), []);

    expect(jobs(sqlite)).toEqual([]);
    expect(sqlGet<{ current_team_id: number }>(sqlite, "SELECT current_team_id FROM injury WHERE id = 1"))
      .toEqual({ current_team_id: 10 });
  });

  it("入队失败只记日志，不向名册同步冒泡", async () => {
    const { sqlite, db } = fixture();
    const failing = {
      prepare(sql: string) {
        if (sql.includes("background_job")) throw new Error("d1 down");
        return db.prepare(sql);
      },
      batch(...args: Parameters<D1Database["batch"]>) {
        return db.batch(...args);
      },
    } as unknown as D1Database;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(afterRosterSyncScan(envWith(failing), [100])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith("injury_transfer_scan_failed", {
      players: 1,
      error: "d1 down",
    });
    expect(jobs(sqlite)).toEqual([]);
    // current_team 已经先对账成功，失败发生在入队阶段。
    expect(sqlGet<{ current_team_id: number }>(sqlite, "SELECT current_team_id FROM injury WHERE id = 1"))
      .toEqual({ current_team_id: 11 });
  });
});
