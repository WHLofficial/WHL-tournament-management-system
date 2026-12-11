// Task 11 验收：S9 已结算 → 同步创建 S10 → 建三类赛事 → 从 S9 克隆赛历 →
// 资格赛 3 轮 × 2 回合的窗口与 stage_round_window 映射。
// 只新增测试，不改 worker/src/shared/migrations；发现生产问题写 BLOCKED 上报。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { syncClubSeason } from "../worker/lib/seasonSync";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";
import { post } from "./seasonFollow.fixtures";

const iso = "2026-01-01T00:00:00Z";

type Env = Record<string, unknown>;

/**
 * S9 已结算（club_season=9，31 周），三类赛事各带阶段与窗口：
 * 顶级/次级各 2 条联赛窗（顶级第 2 轮已锁定），冠军杯 2 组 + 2 淘汰窗（组赛第 2 轮带时刻覆盖）。
 * S10 不预置，由 syncClubSeason 创建。
 */
function acceptanceEnv(): { env: Env; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO season (id, name, weeks, club_season, status) VALUES (1, 'S9', 31, 9, 'settled')"
    )
    .run();

  const tournament = sqlite.prepare(
    `INSERT INTO tournament
       (id, org_id, name, format, status, created_by, created_at, season_id, competition_type)
     VALUES (?, 1, ?, ?, 'running', 1, ?, 1, ?)`
  );
  tournament.run(101, "S9 | 顶级联赛", "round_robin", iso, "league_premier");
  tournament.run(102, "S9 | 次级联赛", "round_robin", iso, "league_second");
  tournament.run(103, "S9 | 冠军杯", "group_knockout", iso, "champions_cup");

  const stage = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, ?, ?, ?)"
  );
  stage.run(1001, 101, "round_robin", 1);
  stage.run(1002, 102, "round_robin", 1);
  stage.run(1003, 103, "group", 1);
  stage.run(1004, 103, "elim", 2);

  const window = sqlite.prepare(
    `INSERT INTO round_window
       (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end, slot_override, locked_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  window.run(9001, 101, "league", 1, null, 2, 6, 7, null, null);
  window.run(9002, 101, "league", 2, null, 4, 6, 7, null, iso);
  window.run(9003, 102, "league", 1, null, 3, 6, 7, null, null);
  window.run(9004, 102, "league", 2, null, 5, 6, 7, null, null);
  window.run(9005, 103, "group", 1, null, 7, 1, 2, null, null);
  window.run(9006, 103, "group", 2, null, 9, 1, 2, '{"slots":[{"time":"21:00","cap":2}]}', null);
  window.run(9007, 103, "elim", 1, 1, 20, 6, 7, null, null);
  window.run(9008, 103, "elim", 1, 2, 21, 6, 7, null, null);

  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]]);
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

describe("赛季跟随 / 赛历 Task 11 验收", () => {
  it("S9 settled → 同步 S10 → 建赛事 → 克隆窗口 → 资格赛 3 轮双回合映射", async () => {
    const { env, sqlite } = acceptanceEnv();

    // ---- 1. Club 最新赛季 S10 preparing：同步创建 S10，周数沿用 S9。 ----
    const sync = await syncClubSeason(env.DB as D1Database, {
      all: [{ season: 9, status: "settled" }],
      latest: { season: { season: 10, status: "preparing" }, tournaments: [] },
    });
    expect(sync).toMatchObject({ createdSeason: 10, updatedSeasons: 1, issues: [] });
    expect(sqlGet(sqlite, "SELECT status FROM season WHERE club_season = 9")).toEqual({
      status: "settled",
    });
    const s10 = sqlGet<{ id: number; weeks: number; status: string }>(
      sqlite,
      "SELECT id, weeks, status FROM season WHERE club_season = 10"
    );
    expect(s10).toMatchObject({ weeks: 31, status: "preparing" });
    const s10Id = s10!.id;

    // ---- 2. 在 S10 建三类赛事（类型与源赛季一一对应）。 ----
    const createTournament = async (name: string, format: string, competitionType: string) => {
      const res = await post(env, "/api/admin/tournaments", {
        name,
        format,
        seasonId: s10Id,
        competitionType,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: number };
      return body.id;
    };
    const premierId = await createTournament("S10 | 顶级联赛", "round_robin", "league_premier");
    const secondId = await createTournament("S10 | 次级联赛", "round_robin", "league_second");
    const cupId = await createTournament("S10 | 冠军杯", "group_knockout", "champions_cup");

    // ---- 3. 克隆 S9 → S10：3 场赛事、窗口数一致、锁定不复制、类型映射正确。 ----
    const cloneRes = await post(env, `/api/admin/seasons/${s10Id}/windows/clone`, {
      fromSeasonId: 1,
    });
    expect(cloneRes.status).toBe(200);
    expect(await cloneRes.json()).toEqual({ ok: true, created: 8, skipped: 0, missing: [] });

    expect(
      sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM tournament WHERE season_id = ?", s10Id)
        ?.n
    ).toBe(3);
    const sourceWindows = sqlGet<{ n: number }>(
      sqlite,
      "SELECT COUNT(*) AS n FROM round_window WHERE season_id = ?",
      1
    )!.n;
    const cloneWindows = sqlGet<{ n: number }>(
      sqlite,
      "SELECT COUNT(*) AS n FROM round_window WHERE season_id = ?",
      s10Id
    )!.n;
    expect(cloneWindows).toBe(sourceWindows);
    expect(cloneWindows).toBe(8);
    // 源赛季确实有一条锁定窗口，保证「克隆后 locked_at 全空」不是空断言。
    expect(
      sqlGet<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM round_window WHERE season_id = ? AND locked_at IS NOT NULL",
        1
      )!.n
    ).toBe(1);
    expect(
      sqlGet<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM round_window WHERE season_id = ? AND locked_at IS NOT NULL",
        s10Id
      )!.n
    ).toBe(0);

    const byType = sqlAll<{ competition_type: string; tournament_id: number; n: number }>(
      sqlite,
      `SELECT t.competition_type, t.id AS tournament_id, COUNT(rw.id) AS n
         FROM tournament t JOIN round_window rw ON rw.tournament_id = t.id
        WHERE t.season_id = ?
        GROUP BY t.id ORDER BY t.id`,
      s10Id
    );
    expect(byType).toEqual([
      { competition_type: "league_premier", tournament_id: premierId, n: 2 },
      { competition_type: "league_second", tournament_id: secondId, n: 2 },
      { competition_type: "champions_cup", tournament_id: cupId, n: 4 },
    ]);

    // 逐列核对克隆内容：除赛事归属与 locked_at 外与源窗口一致（含时刻覆盖）。
    const rowSql = `SELECT t.competition_type, rw.stream, rw.round, rw.leg, rw.week,
                           rw.day_start, rw.day_end, rw.slot_override
                      FROM round_window rw JOIN tournament t ON t.id = rw.tournament_id
                     WHERE rw.season_id = ?
                     ORDER BY t.competition_type, rw.stream, rw.round, COALESCE(rw.leg, 0)`;
    const sourceRows = sqlAll(sqlite, rowSql, 1);
    expect(sqlAll(sqlite, rowSql, s10Id)).toEqual(sourceRows);

    // 克隆后按目标赛事阶段重算映射：顶级/次级各 1 阶段，冠军杯组赛 + 淘汰各 1。
    const cloneMappings = sqlAll<{ competition_type: string; kind: string; n: number }>(
      sqlite,
      `SELECT t.competition_type, s.kind, COUNT(*) AS n
         FROM stage_round_window srw
         JOIN stage s ON s.id = srw.stage_id
         JOIN tournament t ON t.id = s.tournament_id
        WHERE t.season_id = ?
        GROUP BY s.id ORDER BY t.id, s.sort_order`,
      s10Id
    );
    expect(cloneMappings).toEqual([
      { competition_type: "league_premier", kind: "round_robin", n: 2 },
      { competition_type: "league_second", kind: "round_robin", n: 2 },
      { competition_type: "champions_cup", kind: "group", n: 2 },
      { competition_type: "champions_cup", kind: "elim", n: 2 },
    ]);

    // ---- 4. 资格赛：8 队 Q=2，3 轮 × 2 回合生成 6 条窗口。 ----
    const qualifierId = await createTournament("S10 | 资格赛", "custom", "qualifying");
    const teamStmt = sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (?, 1, ?)");
    const entryStmt = sqlite.prepare(
      "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)"
    );
    for (let i = 1; i <= 8; i++) {
      teamStmt.run(i, `资格队 ${i}`);
      entryStmt.run(200 + i, qualifierId, i, i);
    }
    const stageRes = await post(env, `/api/admin/tournaments/${qualifierId}/stages`, {
      kind: "qualifier",
      legs: 2,
      qualifyCount: 2,
    });
    expect(stageRes.status).toBe(201);
    const stageBody = (await stageRes.json()) as { stageId: number; shape: { n: number } };
    expect(stageBody.shape.n).toBe(8);
    const stageRow = sqlGet<{ kind: string; config_json: string }>(
      sqlite,
      "SELECT kind, config_json FROM stage WHERE id = ?",
      stageBody.stageId
    );
    expect(stageRow?.kind).toBe("qualifier");
    expect(JSON.parse(stageRow!.config_json)).toEqual({ legs: 2, qualifyCount: 2 });

    const generate = (leg: 1 | 2) =>
      post(env, `/api/admin/seasons/${s10Id}/windows/generate`, {
        tournamentId: qualifierId,
        stream: "qualifier",
        roundFrom: 1,
        roundTo: 3,
        leg,
        startWeek: leg === 1 ? 10 : 11,
        weekStep: 2,
        dayStart: 2,
        dayEnd: 3,
      });

    const leg1Res = await generate(1);
    expect(leg1Res.status).toBe(200);
    expect(await leg1Res.json()).toEqual({ ok: true, created: 3, skipped: 0 });
    const leg2Res = await generate(2);
    expect(leg2Res.status).toBe(200);
    expect(await leg2Res.json()).toEqual({ ok: true, created: 3, skipped: 0 });

    const qualifierWindows = sqlAll<{
      stream: string;
      round: number;
      leg: number;
      week: number;
      day_start: number;
      day_end: number;
    }>(
      sqlite,
      `SELECT stream, round, leg, week, day_start, day_end
         FROM round_window WHERE tournament_id = ? ORDER BY round, leg`,
      qualifierId
    );
    expect(qualifierWindows).toHaveLength(6);
    expect(qualifierWindows).toEqual([
      { stream: "qualifier", round: 1, leg: 1, week: 10, day_start: 2, day_end: 3 },
      { stream: "qualifier", round: 1, leg: 2, week: 11, day_start: 2, day_end: 3 },
      { stream: "qualifier", round: 2, leg: 1, week: 12, day_start: 2, day_end: 3 },
      { stream: "qualifier", round: 2, leg: 2, week: 13, day_start: 2, day_end: 3 },
      { stream: "qualifier", round: 3, leg: 1, week: 14, day_start: 2, day_end: 3 },
      { stream: "qualifier", round: 3, leg: 2, week: 15, day_start: 2, day_end: 3 },
    ]);

    // 生成后重算映射：轮次即 stage_round，双回合 leg 1/2，display_round 显示轮次。
    const qualifierMappings = sqlAll<{
      stage_round: number;
      leg: number;
      display_round: number;
      stream: string;
      round: number;
    }>(
      sqlite,
      `SELECT srw.stage_round, srw.leg, srw.display_round, rw.stream, rw.round
         FROM stage_round_window srw JOIN round_window rw ON rw.id = srw.window_id
        WHERE srw.stage_id = ? ORDER BY srw.stage_round, srw.leg`,
      stageBody.stageId
    );
    expect(qualifierMappings).toHaveLength(6);
    expect(qualifierMappings).toEqual(
      [1, 2, 3].flatMap((round) =>
        [1, 2].map((leg) => ({
          stage_round: round,
          leg,
          display_round: round,
          stream: "qualifier",
          round,
        }))
      )
    );

    // ---- 5. 唯一键与总量：S10 无重复 (tournament, stream, round, leg)，总量 = 8 + 6。 ----
    const duplicates = sqlAll<{ tournament_id: number; stream: string; round: number; leg0: number }>(
      sqlite,
      `SELECT tournament_id, stream, round, COALESCE(leg, 0) AS leg0, COUNT(*) AS n
         FROM round_window WHERE season_id = ?
        GROUP BY tournament_id, stream, round, COALESCE(leg, 0)
       HAVING COUNT(*) > 1`,
      s10Id
    );
    expect(duplicates).toEqual([]);

    const total = sqlGet<{ n: number }>(
      sqlite,
      "SELECT COUNT(*) AS n FROM round_window WHERE season_id = ?",
      s10Id
    )!.n;
    expect(total).toBe(cloneWindows + 6);
    expect(total).toBe(14);
    expect(
      sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM tournament WHERE season_id = ?", s10Id)
        ?.n
    ).toBe(4);
  });
});
