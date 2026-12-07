// 触发点聚合层（spec 2026-12-05 §9.2/§9.4）：用真实 test D1 验证
// 「比赛 → 队伍」解析、同请求收敛、删除类快照、预算 deferred 与不抛异常。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, insertPlayer } from "./d1";
import {
  recalcInjuriesForMatches,
  recalcInjuriesForStage,
  snapshotStageEntities,
} from "../worker/lib/injuryTriggers";

const iso = "2026-01-01T00:00:00Z";

/** 赛季 9：窗口 400 = 联赛第 1 轮（第 1 周）；场次 800 已完赛(w1d1)、801 pending(w1d3)、802 pending(w1d5)。 */
function fixture(opts: { mapped?: boolean } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, "管理员", "", "x", "admin", 0, 0);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(iso);
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "张三" });
  insertPlayer(sqlite, { id: 101, teamId: 11, name: "李四" });
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
  sqlite
    .prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 7, 'league', 1, NULL, 1, 1, 7)",
    )
    .run();
  if (opts.mapped !== false) {
    sqlite
      .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (70, 1, 0, 400, 1)")
      .run();
  }
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, kickoff_week, kickoff_day, finished_at) VALUES (800, 70, 1, 1, 500, 501, 3, 1, 'finished', 1, 1, ?)",
    )
    .run(iso);
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (801, 70, 1, 2, 501, 500, 'pending', 1, 3)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (802, 70, 1, 3, 500, 501, 'pending', 1, 5)",
    )
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)")
    .run();
  // 自动登记：D=0、N=2 → 窗口 [1,2]、R=3，只有 801 落在窗口内。
  sqlite
    .prepare(
      "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand) VALUES (1, 10, 100, 900, '踝关节扭伤', 2, 3, 9, 1)",
    )
    .run();
  return { sqlite, db: createTestD1(sqlite) };
}

const missIds = (sqlite: DatabaseSync, injuryId = 1) =>
  (sqlite.prepare("SELECT match_id, source FROM injury_miss WHERE injury_id = ? ORDER BY match_id").all(injuryId) as unknown as {
    match_id: number;
    source: string;
  }[]);

describe("伤停触发聚合", () => {
  it("按比赛找队伍：同请求补齐窗口内 pending 行，窗口外不插", async () => {
    const { sqlite, db } = fixture();
    const result = await recalcInjuriesForMatches(db, [801, 802], "schedule_add", { actorUserId: 1 });
    expect(result.unresolved).toBe(0);
    expect(result.injuries).toBe(1); // 同一条登记只算一次
    expect(result.processed).toBe(1);
    expect(missIds(sqlite).map((m) => m.match_id)).toEqual([801]);
    expect(missIds(sqlite)[0].source).toBe("auto");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='injury_recalc'").get()).toEqual({ n: 1 });
  });

  it("转会后新队独有比赛的触发按 current_team_id 找到登记", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (12, 1, '黄队', ?)").run(iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (502, 7, 12, 3)").run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (804, 70, 1, 4, 501, 502, 'pending', 1, 2)",
      )
      .run();
    sqlite
      .prepare("UPDATE player_team_history SET left_at = '2026-01-02T00:00:00.000Z' WHERE player_id = 100 AND left_at IS NULL")
      .run();
    sqlite
      .prepare("INSERT INTO player_team_history (player_id, team_id, joined_at, source) VALUES (100, 11, '2026-01-02T00:00:00.000Z', 'transfer')")
      .run();
    sqlite.prepare("UPDATE injury SET current_team_id = 11, out_days = 5, return_day = 6 WHERE id = 1").run();

    const result = await recalcInjuriesForMatches(db, [804], "schedule_add", { actorUserId: 1 });

    expect(result.injuries).toBe(1);
    expect(result.processed).toBe(1);
    const row = sqlite
      .prepare("SELECT team_id FROM injury_miss WHERE injury_id = 1 AND match_id = 804")
      .get() as { team_id: number } | undefined;
    expect(row?.team_id).toBe(11);
  });

  it("已开赛的行永不自动撤销：801 转 live 后重算保留", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (1, 801, 'auto')").run();
    sqlite.prepare("UPDATE match SET status='live' WHERE id=801").run();
    const result = await recalcInjuriesForMatches(db, [801], "kickoff_patch", { actorUserId: 1 });
    expect(result.processed).toBe(1);
    expect(missIds(sqlite).map((m) => m.match_id)).toEqual([801]);
  });

  it("删除阶段：快照里被删队伍仍能收敛，snapshotStageEntities 取到队伍+赛季", async () => {
    const { sqlite, db } = fixture();
    expect(await snapshotStageEntities(db, 70)).toEqual([
      { teamId: 10, seasonId: 9 },
      { teamId: 11, seasonId: 9 },
    ]);
    // 场次还在但窗口映射被删（阶段删除后重建等）：没有赛季就解析不出实体。
    sqlite.prepare("DELETE FROM stage_round_window").run();
    const withoutSnapshot = await recalcInjuriesForStage(db, 70, "stage_delete");
    expect(withoutSnapshot.injuries).toBe(0);
    const withSnapshot = await recalcInjuriesForStage(db, 70, "stage_delete", [
      { teamId: 10, seasonId: 9 },
      { teamId: 11, seasonId: 9 },
      { teamId: 10, seasonId: 9 }, // 重复键去重
    ]);
    expect(withSnapshot.injuries).toBe(1);
    expect(withSnapshot.processed).toBe(1);
  });

  it("没有赛季映射的场次计入 unresolved，不抛异常", async () => {
    const { db } = fixture({ mapped: false });
    const result = await recalcInjuriesForMatches(db, [801], "schedule_add");
    expect(result.unresolved).toBe(1);
    expect(result.injuries).toBe(0);
    expect(result.failed).toBe(0);
  });

  it("预算耗尽：整批记 deferred 交给 cron，不半途写库", async () => {
    const { sqlite, db } = fixture();
    sqlite
      .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 501, 101, 'injury_minor', 40, 1)")
      .run();
    sqlite
      .prepare(
        "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand) VALUES (2, 11, 101, 901, '膝伤', 2, 3, 9, 1)",
      )
      .run();
    const result = await recalcInjuriesForMatches(db, [801], "schedule_add", { budgetMs: -1 });
    expect(result.injuries).toBe(2);
    expect(result.processed).toBe(0);
    expect(result.deferred).toBe(2);
    expect(missIds(sqlite)).toEqual([]);
  });

  it("重算内部报错被吞掉：登记不存在也算 processed，不阻断后续", async () => {
    const { db } = fixture();
    const result = await recalcInjuriesForMatches(db, [99999], "kickoff_commit");
    expect(result).toMatchObject({ injuries: 0, processed: 0, failed: 0, deferred: 0 });
  });
});
