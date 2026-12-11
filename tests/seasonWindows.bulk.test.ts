// 赛历窗口克隆与批量生成（Task 6）：按赛事类型映射、缺失即整体拒绝、唯一键跳过、生成全有或全无。
// 夹具：S9(running) 有顶级/次级/冠军杯三类赛事与 10 条窗口；S10(preparing) 只有顶级/次级。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";
import { call, post } from "./seasonFollow.fixtures";
import { windowInsertSql } from "../worker/lib/seasonWindows";

type Env = Record<string, unknown>;

const iso = "2026-01-01T00:00:00Z";

const CUP_OVERRIDE = { day: 2, slots: [{ time: "21:00", cap: 2 }] };

function seedTournament(
  sqlite: DatabaseSync,
  row: { id: number; seasonId: number; name: string; competitionType: string }
) {
  sqlite
    .prepare(
      `INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, season_id, competition_type)
       VALUES (?, 1, ?, 'round_robin', 'running', 1, ?, ?, ?)`
    )
    .run(row.id, row.name, iso, row.seasonId, row.competitionType);
}

function seedStage(sqlite: DatabaseSync, row: { id: number; tournamentId: number; kind: string; sortOrder?: number }) {
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, ?, ?, ?, '{}')")
    .run(row.id, row.tournamentId, row.kind, row.sortOrder ?? 1);
}

function addWindow(
  sqlite: DatabaseSync,
  row: {
    id?: number;
    seasonId: number;
    tournamentId: number;
    stream: string;
    round: number;
    leg?: number | null;
    week: number;
    dayStart?: number;
    dayEnd?: number;
    slotOverride?: unknown;
    lockedAt?: string | null;
  }
) {
  sqlite
    .prepare(
      `INSERT INTO round_window
         (season_id, tournament_id, stream, round, leg, week, day_start, day_end, slot_override, locked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      row.seasonId,
      row.tournamentId,
      row.stream,
      row.round,
      row.leg ?? null,
      row.week,
      row.dayStart ?? 6,
      row.dayEnd ?? 7,
      row.slotOverride === undefined ? null : JSON.stringify(row.slotOverride),
      row.lockedAt ?? null
    );
}

/**
 * S9 三类赛事共 10 条窗口（顶级 3 / 次级 2 / 冠军杯 5，含一条小组第 3 轮的 21:00 覆盖
 * 与一条已公布窗口）；S10 只有顶级/次级，用于「缺冠军杯整体拒绝」。
 */
function freshSeasonEnvWithS10() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite
    .prepare("INSERT INTO season (id, name, weeks, club_season, status) VALUES (1, 'S9', 31, 9, 'running')")
    .run();
  sqlite
    .prepare("INSERT INTO season (id, name, weeks, club_season, status) VALUES (2, 'S10', 31, 10, 'preparing')")
    .run();
  sqlite
    .prepare("INSERT INTO season (id, name, weeks, club_season, status) VALUES (3, 'S11', 31, 11, 'settled')")
    .run();

  seedTournament(sqlite, { id: 101, seasonId: 1, name: "S9 | 顶级联赛", competitionType: "league_premier" });
  seedTournament(sqlite, { id: 102, seasonId: 1, name: "S9 | 次级联赛", competitionType: "league_second" });
  seedTournament(sqlite, { id: 103, seasonId: 1, name: "S9 | 冠军杯", competitionType: "champions_cup" });
  seedTournament(sqlite, { id: 201, seasonId: 2, name: "S10 | 顶级联赛", competitionType: "league_premier" });
  seedTournament(sqlite, { id: 202, seasonId: 2, name: "S10 | 次级联赛", competitionType: "league_second" });
  seedTournament(sqlite, { id: 301, seasonId: 3, name: "S11 | 顶级联赛", competitionType: "league_premier" });

  seedStage(sqlite, { id: 1001, tournamentId: 101, kind: "round_robin" });
  seedStage(sqlite, { id: 1002, tournamentId: 102, kind: "round_robin" });
  seedStage(sqlite, { id: 1003, tournamentId: 103, kind: "group" });
  seedStage(sqlite, { id: 1004, tournamentId: 103, kind: "elim", sortOrder: 2 });
  seedStage(sqlite, { id: 2001, tournamentId: 201, kind: "round_robin" });
  seedStage(sqlite, { id: 2002, tournamentId: 202, kind: "round_robin" });

  addWindow(sqlite, { seasonId: 1, tournamentId: 101, stream: "league", round: 1, week: 2 });
  addWindow(sqlite, {
    seasonId: 1,
    tournamentId: 101,
    stream: "league",
    round: 2,
    week: 3,
    lockedAt: iso,
  });
  addWindow(sqlite, { seasonId: 1, tournamentId: 101, stream: "playoff", round: 1, week: 30 });
  addWindow(sqlite, { seasonId: 1, tournamentId: 102, stream: "league", round: 1, week: 2 });
  addWindow(sqlite, { seasonId: 1, tournamentId: 102, stream: "league", round: 2, week: 3 });
  addWindow(sqlite, { seasonId: 1, tournamentId: 103, stream: "group", round: 1, week: 4 });
  addWindow(sqlite, { seasonId: 1, tournamentId: 103, stream: "group", round: 2, week: 6 });
  addWindow(sqlite, {
    seasonId: 1,
    tournamentId: 103,
    stream: "group",
    round: 3,
    week: 8,
    slotOverride: CUP_OVERRIDE,
  });
  addWindow(sqlite, { seasonId: 1, tournamentId: 103, stream: "elim", round: 1, leg: 1, week: 12 });
  addWindow(sqlite, { seasonId: 1, tournamentId: 103, stream: "elim", round: 1, leg: 2, week: 13 });

  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]]);
  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const clone = (env: Env, targetSeasonId: number, fromSeasonId: unknown) =>
  post(env, `/api/admin/seasons/${targetSeasonId}/windows/clone`, { fromSeasonId });

const generate = (env: Env, targetSeasonId: number, body: Record<string, unknown>) =>
  post(env, `/api/admin/seasons/${targetSeasonId}/windows/generate`, body);

const LEAGUE_GENERATE = {
  tournamentId: 201,
  stream: "league",
  roundFrom: 1,
  roundTo: 4,
  leg: null,
  startWeek: 5,
  weekStep: 2,
  dayStart: 6,
  dayEnd: 7,
};

const windowCount = (sqlite: DatabaseSync, where = "1=1", ...params: Array<string | number>) =>
  sqlGet<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM round_window WHERE ${where}`, ...params)!.n;

describe("窗口克隆", () => {
  it("SQL 守卫拒绝向已结算赛季插入窗口", () => {
    const { sqlite } = freshSeasonEnvWithS10();
    sqlite.prepare("UPDATE season SET status = 'settled' WHERE id = 2").run();
    const result = sqlite
      .prepare(windowInsertSql())
      .run(2, 201, "league", 98, null, 5, 6, 7, null, 2);
    expect(result.changes).toBe(0);
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);
  });

  it("缺目标类型的赛事时整体拒绝，不写任何行", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    const res = await clone(env, 2, 1);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.missing).toContainEqual({ competitionType: "champions_cup", tournamentId: null });
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);
    expect(windowCount(sqlite)).toBe(10);
  });

  it("按赛事类型复制三类窗口：带 slotOverride、不复制锁定、写后重映射", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    seedTournament(sqlite, { id: 203, seasonId: 2, name: "S10 | 冠军杯", competitionType: "champions_cup" });
    seedStage(sqlite, { id: 2003, tournamentId: 203, kind: "group" });
    seedStage(sqlite, { id: 2004, tournamentId: 203, kind: "elim", sortOrder: 2 });

    const res = await clone(env, 2, 1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, created: 10, skipped: 0, missing: [] });

    expect(windowCount(sqlite, "season_id = 2")).toBe(10);
    expect(windowCount(sqlite, "season_id = 2 AND locked_at IS NOT NULL")).toBe(0);

    // 除 tournament_id 外，复制行的 stream/round/leg/week/day/slot 与源逐列一致
    const copiedColumns = sqlAll(
      sqlite,
      `SELECT stream, round, leg, week, day_start, day_end, slot_override
         FROM round_window WHERE season_id = 2
        ORDER BY stream, round, leg`
    );
    const sourceColumns = sqlAll(
      sqlite,
      `SELECT stream, round, leg, week, day_start, day_end, slot_override
         FROM round_window WHERE season_id = 1
        ORDER BY stream, round, leg`
    );
    expect(copiedColumns).toEqual(sourceColumns);

    // 顶级/次级/冠军杯分别落到目标赛季同类型赛事
    expect(
      sqlAll(
        sqlite,
        `SELECT rw.tournament_id, COUNT(*) AS n FROM round_window rw
          WHERE rw.season_id = 2 GROUP BY rw.tournament_id ORDER BY rw.tournament_id`
      )
    ).toEqual([
      { tournament_id: 201, n: 3 },
      { tournament_id: 202, n: 2 },
      { tournament_id: 203, n: 5 },
    ]);

    // 杯赛小组第 3 轮的 21:00 覆盖跟着窗口走
    const cupOverride = sqlGet<{ slot_override: string | null }>(
      sqlite,
      "SELECT slot_override FROM round_window WHERE season_id = 2 AND tournament_id = 203 AND stream = 'group' AND round = 3"
    );
    expect(JSON.parse(cupOverride!.slot_override!)).toEqual(CUP_OVERRIDE);

    // 写后按目标赛事阶段重映射：顶级联赛 2 条、小组 3 条、淘汰 2 条
    expect(
      sqlAll(
        sqlite,
        "SELECT stage_id, COUNT(*) AS n FROM stage_round_window GROUP BY stage_id ORDER BY stage_id"
      )
    ).toEqual([
      { stage_id: 2001, n: 2 },
      { stage_id: 2002, n: 2 },
      { stage_id: 2003, n: 3 },
      { stage_id: 2004, n: 2 },
    ]);

    // 再克隆一次：唯一键全部命中，created=0，窗口数不变
    const again = await clone(env, 2, 1);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, created: 0, skipped: 10, missing: [] });
    expect(windowCount(sqlite, "season_id = 2")).toBe(10);
  });

  it("目标周数放不下源窗口时整体拒绝（列出越界窗口）", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    seedTournament(sqlite, { id: 203, seasonId: 2, name: "S10 | 冠军杯", competitionType: "champions_cup" });
    sqlite.prepare("UPDATE season SET weeks = 20 WHERE id = 2").run();

    const res = await clone(env, 2, 1);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.windows).toContainEqual({
      competitionType: "league_premier",
      round: 1,
      leg: null,
      week: 30,
    });
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);
  });

  it("源赛季不存在 404、fromSeasonId 不合法 400、目标已结算 409", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    const missing = await clone(env, 2, 99);
    expect(missing.status).toBe(404);
    expect((await missing.json()).message).toContain("源赛季");

    expect((await clone(env, 2, "1")).status).toBe(400);
    expect((await clone(env, "2a", 1)).status).toBe(400);

    const settled = await clone(env, 3, 1);
    expect(settled.status).toBe(409);
    expect((await settled.json()).message).toContain("已结算");
    expect(windowCount(sqlite, "season_id = 3")).toBe(0);
  });
});

describe("批量生成窗口", () => {
  it("按轮次范围与周间隔生成，写后重映射", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    const res = await generate(env, 2, LEAGUE_GENERATE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, created: 4, skipped: 0 });

    expect(
      sqlAll(sqlite, "SELECT round, week, leg, day_start, day_end FROM round_window WHERE season_id = 2 ORDER BY round")
    ).toEqual([
      { round: 1, week: 5, leg: null, day_start: 6, day_end: 7 },
      { round: 2, week: 7, leg: null, day_start: 6, day_end: 7 },
      { round: 3, week: 9, leg: null, day_start: 6, day_end: 7 },
      { round: 4, week: 11, leg: null, day_start: 6, day_end: 7 },
    ]);
    expect(
      sqlAll(sqlite, "SELECT stage_round FROM stage_round_window WHERE stage_id = 2001 ORDER BY stage_round")
    ).toEqual([{ stage_round: 1 }, { stage_round: 2 }, { stage_round: 3 }, { stage_round: 4 }]);
  });

  it("轮次范围倒挂 / 周次越界 / 唯一键冲突都整体拒绝，不半写", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();

    const reversed = await generate(env, 2, { ...LEAGUE_GENERATE, roundFrom: 5, roundTo: 3 });
    expect(reversed.status).toBe(409);
    expect((await reversed.json()).message).toContain("轮次");
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);

    const overflow = await generate(env, 2, { ...LEAGUE_GENERATE, startWeek: 30 });
    expect(overflow.status).toBe(409);
    expect((await overflow.json()).message).toContain("超出");
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);

    addWindow(sqlite, { seasonId: 2, tournamentId: 201, stream: "league", round: 3, week: 20 });
    const dup = await generate(env, 2, LEAGUE_GENERATE);
    expect(dup.status).toBe(409);
    const dupBody = await dup.json();
    expect(dupBody.rounds).toEqual([3]);
    expect(dupBody.message).toContain("第 3 轮");
    expect(windowCount(sqlite, "season_id = 2")).toBe(1);
  });

  it("联赛最后一轮正好落在赛季末周可以生成", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    const res = await generate(env, 2, { ...LEAGUE_GENERATE, roundFrom: 28, roundTo: 31, startWeek: 25 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, created: 4, skipped: 0 });
    expect(
      sqlGet<{ week: number }>(sqlite, "SELECT week FROM round_window WHERE season_id = 2 AND round = 31")
    ).toEqual({ week: 31 });
  });

  it("值域/赛事归属/结算状态在写入前拦住", async () => {
    const { env, sqlite } = freshSeasonEnvWithS10();
    const bad: Array<{ patch: Record<string, unknown>; status: number; message: string }> = [
      { patch: { stream: "cup" }, status: 400, message: "stream" },
      { patch: { leg: 3 }, status: 400, message: "leg" },
      { patch: { dayStart: 0 }, status: 400, message: "dayStart" },
      { patch: { dayEnd: 8 }, status: 400, message: "dayEnd" },
      { patch: { dayStart: 7, dayEnd: 6 }, status: 400, message: "dayStart" },
      { patch: { weekStep: 0 }, status: 409, message: "间隔" },
      { patch: { roundFrom: 1.5 }, status: 400, message: "round" },
      { patch: { tournamentId: 101 }, status: 409, message: "不属于" },
      { patch: { tournamentId: 999 }, status: 404, message: "赛事不存在" },
    ];
    for (const item of bad) {
      const res = await generate(env, 2, { ...LEAGUE_GENERATE, ...item.patch });
      expect(res.status, JSON.stringify(item.patch)).toBe(item.status);
      expect((await res.json()).message).toContain(item.message);
    }
    expect((await call(env, "/api/admin/seasons/99/windows/generate", {
      method: "POST",
      body: JSON.stringify(LEAGUE_GENERATE),
    })).status).toBe(404);
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);

    sqlite.prepare("UPDATE season SET status = 'settled' WHERE id = 2").run();
    const settled = await generate(env, 2, LEAGUE_GENERATE);
    expect(settled.status).toBe(409);
    expect((await settled.json()).message).toContain("已结算");
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);
  });
});
