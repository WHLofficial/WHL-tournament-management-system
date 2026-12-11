// 赛历窗口 CRUD（Task 5）：校验、写守卫、阶段映射与按赛事分组的列表口径。
// 夹具见 seasonFollow.fixtures.ts：S9(running) + 顶级联赛赛事 13 + 阶段 13 + 第 12 周窗口 10。
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { sqlAll, sqlGet } from "./d1";
import { call, freshSeasonEnv, patch, post } from "./seasonFollow.fixtures";

type Env = Record<string, unknown>;

const BASE = "/api/admin/seasons/1/windows";

const LEAGUE = {
  tournamentId: 13,
  stream: "league",
  round: 3,
  leg: null,
  week: 5,
  dayStart: 6,
  dayEnd: 7,
};

const postWindow = (env: Env, body: unknown) => post(env, BASE, body);
const patchWindow = (env: Env, id: number, body: unknown) => patch(env, `${BASE}/${id}`, body);
const deleteWindow = (env: Env, id: number) => call(env, `${BASE}/${id}`, { method: "DELETE" });

const windowCount = (sqlite: DatabaseSync, where = "1=1", ...params: Array<string | number>) =>
  sqlGet<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM round_window WHERE ${where}`, ...params)!.n;

function seedSeason(sqlite: DatabaseSync, row: { id: number; weeks?: number; status?: string }) {
  sqlite
    .prepare("INSERT INTO season (id, name, weeks, club_season, status) VALUES (?, ?, ?, ?, ?)")
    .run(row.id, `S${row.id}`, row.weeks ?? 31, row.id, row.status ?? "preparing");
}

function seedTournament(
  sqlite: DatabaseSync,
  row: { id: number; seasonId: number; name: string; competitionType: string }
) {
  sqlite
    .prepare(
      `INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, season_id, competition_type)
       VALUES (?, 1, ?, 'round_robin', 'running', 1, '2026-01-01T00:00:00Z', ?, ?)`
    )
    .run(row.id, row.name, row.seasonId, row.competitionType);
}

function seedStage(
  sqlite: DatabaseSync,
  row: { id: number; tournamentId: number; kind: string; sortOrder?: number; hasSource?: boolean }
) {
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, ?, ?, ?, ?)"
    )
    .run(
      row.id,
      row.tournamentId,
      row.kind,
      row.sortOrder ?? 1,
      row.hasSource ? JSON.stringify({ source: { from: "group", top: 2 } }) : "{}"
    );
}

/**
 * 模拟「路由预检读完之后、受守卫的写入执行之前」发生的并发占用：
 * 包装 env.DB.prepare，第一次看到匹配的写语句时先插入占用数据，再交给真实执行。
 */
function raceBeforeWrite(env: Env, sql: RegExp, before: () => void): void {
  const db = env.DB as D1Database;
  let fired = false;
  env.DB = new Proxy(db, {
    get(target, prop) {
      if (prop !== "prepare") return Reflect.get(target, prop) as unknown;
      return (text: string) => {
        if (!fired && sql.test(text)) {
          fired = true;
          before();
        }
        return target.prepare(text);
      };
    },
  });
}

describe("赛历窗口 CRUD", () => {
  it("新增窗口后把窗口映射到赛事阶段", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const res = await postWindow(env, LEAGUE);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.window).toMatchObject({
      tournamentId: 13,
      tournamentName: "S9 | 顶级联赛",
      competitionType: "league_premier",
      stream: "league",
      round: 3,
      leg: null,
      week: 5,
      dayStart: 6,
      dayEnd: 7,
      lockedAt: null,
      used: false,
      matchCount: 0,
    });

    const row = sqlGet<{ week: number; day_start: number; day_end: number; slot_override: string | null }>(
      sqlite,
      "SELECT week, day_start, day_end, slot_override FROM round_window WHERE id = ?",
      body.window.id
    );
    expect(row).toEqual({ week: 5, day_start: 6, day_end: 7, slot_override: null });

    // round_robin 无 source：stage_round 对齐窗口 round，单回合 leg=0
    expect(
      sqlAll(
        sqlite,
        "SELECT stage_id, stage_round, leg, display_round FROM stage_round_window WHERE window_id = ?",
        body.window.id
      )
    ).toEqual([{ stage_id: 13, stage_round: 3, leg: 0, display_round: 3 }]);

    // 新增时会补映射已有窗口（第 12 周窗口 10）
    expect(
      sqlAll(
        sqlite,
        "SELECT stage_round FROM stage_round_window WHERE window_id = 10 ORDER BY stage_round"
      )
    ).toEqual([{ stage_round: 11 }]);
  });

  it("同一赛事同一 stream/轮次/回合只能有一个窗口", async () => {
    const { env, sqlite } = freshSeasonEnv();
    expect((await postWindow(env, LEAGUE)).status).toBe(200);
    const dup = await postWindow(env, LEAGUE);
    expect(dup.status).toBe(409);
    expect((await dup.json()).message).toContain("已存在");
    expect(windowCount(sqlite, "tournament_id = 13 AND stream = 'league' AND round = 3")).toBe(1);

    // leg 为 NULL 与唯一键里的 COALESCE(leg,0) 同口径：第 11 周已有窗口
    const existing = await postWindow(env, { ...LEAGUE, round: 11, week: 6 });
    expect(existing.status).toBe(409);
  });

  it("拒绝把窗口挂到别的赛季的赛事上", async () => {
    const { env, sqlite } = freshSeasonEnv();
    seedSeason(sqlite, { id: 2 });
    seedTournament(sqlite, {
      id: 15,
      seasonId: 2,
      name: "S2 | 顶级联赛",
      competitionType: "league_premier",
    });

    const res = await postWindow(env, { ...LEAGUE, tournamentId: 15, week: 1 });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toContain("不属于");
    expect(windowCount(sqlite, "season_id = 2")).toBe(0);
  });

  it("写入前校验 week/day/round/leg/stream", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const cases: Array<{ patch: Record<string, unknown>; message: string }> = [
      { patch: { week: 0 }, message: "week" },
      { patch: { week: 32 }, message: "week" },
      { patch: { week: 5.5 }, message: "week" },
      { patch: { dayStart: 0 }, message: "dayStart" },
      { patch: { dayEnd: 8 }, message: "dayEnd" },
      { patch: { dayStart: 7, dayEnd: 6 }, message: "dayStart" },
      { patch: { round: -1 }, message: "round" },
      { patch: { leg: 3 }, message: "leg" },
      { patch: { leg: 0 }, message: "leg" },
      { patch: { stream: "cup" }, message: "stream" },
      { patch: { tournamentId: "13" }, message: "tournamentId" },
    ];
    for (const item of cases) {
      const res = await postWindow(env, { ...LEAGUE, ...item.patch });
      expect(res.status, JSON.stringify(item.patch)).toBe(400);
      expect((await res.json()).message).toContain(item.message);
    }
    expect(windowCount(sqlite)).toBe(1);
  });

  it("已公布的窗口只读，但不挡同赛事的其他窗口", async () => {
    const { env } = freshSeasonEnv({ lockWeek: 12 });
    const locked = await patchWindow(env, 10, { week: 6 });
    expect(locked.status).toBe(409);
    expect((await locked.json()).message).toContain("锁定");

    const del = await deleteWindow(env, 10);
    expect(del.status).toBe(409);
    expect((await del.json()).message).toContain("锁定");

    // 锁是窗口级的：同一赛事新增另一轮不受影响
    expect((await postWindow(env, { ...LEAGUE, round: 4, week: 6 })).status).toBe(200);
  });

  it("赛季结算后所有窗口写操作都拒绝", async () => {
    const { env, sqlite } = freshSeasonEnv();
    sqlite.prepare("UPDATE season SET status = 'settled' WHERE id = 1").run();

    for (const res of [
      await postWindow(env, LEAGUE),
      await patchWindow(env, 10, { week: 6 }),
      await deleteWindow(env, 10),
    ]) {
      expect(res.status).toBe(409);
      expect((await res.json()).message).toContain("已结算");
    }
    expect(windowCount(sqlite)).toBe(1);
  });

  it("已排期的窗口不能改也不能删：映射场次/快照/排期版本都算占用", async () => {
    const { env, sqlite } = freshSeasonEnv();

    // 1) 映射到窗口的场次落过开球时刻 → used
    const created = await postWindow(env, LEAGUE);
    const mappedId = (await created.json()).window.id;
    sqlite
      .prepare(
        `INSERT INTO match (id, stage_id, round, slot, kickoff_week, kickoff_day, kickoff_time)
         VALUES (501, 13, 3, 1, 5, 6, '20:00')`
      )
      .run();
    const usedPatch = await patchWindow(env, mappedId, { week: 6 });
    expect(usedPatch.status).toBe(409);
    expect((await usedPatch.json()).message).toContain("排期");
    expect((await deleteWindow(env, mappedId)).status).toBe(409);

    // 2) 只有窗口快照也算占用
    const snapshotted = await postWindow(env, { ...LEAGUE, round: 4, week: 6 });
    const snapId = (await snapshotted.json()).window.id;
    sqlite
      .prepare("INSERT INTO schedule_snapshot (window_id, payload) VALUES (?, '{}')")
      .run(snapId);
    expect((await deleteWindow(env, snapId)).status).toBe(409);

    // 3) 排期版本引用（schedule_revision_assignment.segment_id）也算占用
    const assigned = await postWindow(env, { ...LEAGUE, round: 5, week: 7 });
    const assignedId = (await assigned.json()).window.id;
    sqlite
      .prepare(
        "INSERT INTO schedule_revision (id, season_id, revision, hash, status) VALUES (1, 1, 1, 'h', 'draft')"
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO schedule_revision_assignment
           (revision_id, season_id, segment_id, match_id, match_key, week, day, time)
         VALUES (1, 1, ?, 9001, 'k', 7, 6, '20:00')`
      )
      .run(assignedId);
    const assignedPatch = await patchWindow(env, assignedId, { week: 8 });
    expect(assignedPatch.status).toBe(409);
    expect((await assignedPatch.json()).message).toContain("排期");

    // 4) 映射场次还没落开球时刻 → 只算 matchCount，不算 used
    const planned = await postWindow(env, { ...LEAGUE, round: 6, week: 8 });
    const plannedId = (await planned.json()).window.id;
    sqlite.prepare("INSERT INTO match (id, stage_id, round, slot) VALUES (502, 13, 6, 1)").run();
    expect((await patchWindow(env, plannedId, { week: 9 })).status).toBe(200);
  });

  it("删除空闲窗口并级联清掉阶段映射", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const created = await postWindow(env, LEAGUE);
    const id = (await created.json()).window.id;
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window WHERE window_id = ?", id)!.n).toBe(1);

    const res = await deleteWindow(env, id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deleted: id });
    expect(windowCount(sqlite, "id = ?", id)).toBe(0);
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window WHERE window_id = ?", id)!.n).toBe(0);
  });

  it("资格赛窗口按自己的 round/leg 映射到 qualifier 阶段", async () => {
    const { env, sqlite } = freshSeasonEnv();
    seedStage(sqlite, { id: 14, tournamentId: 13, kind: "qualifier", sortOrder: 2 });

    const res = await postWindow(env, {
      tournamentId: 13,
      stream: "qualifier",
      round: 1,
      leg: 1,
      week: 4,
      dayStart: 6,
      dayEnd: 7,
    });
    expect(res.status).toBe(200);
    const id = (await res.json()).window.id;
    expect(
      sqlAll(
        sqlite,
        "SELECT stage_id, stage_round, leg, display_round FROM stage_round_window WHERE window_id = ?",
        id
      )
    ).toEqual([{ stage_id: 14, stage_round: 1, leg: 1, display_round: 1 }]);
  });

  it("PATCH 只改周次/起止天，键不可变", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const created = await postWindow(env, LEAGUE);
    const id = (await created.json()).window.id;

    const ok = await patchWindow(env, id, { week: 6, dayStart: 5, dayEnd: 6 });
    expect(ok.status).toBe(200);
    expect((await ok.json()).window).toMatchObject({ week: 6, dayStart: 5, dayEnd: 6 });
    expect(
      sqlGet<{ week: number; day_start: number; day_end: number }>(
        sqlite,
        "SELECT week, day_start, day_end FROM round_window WHERE id = ?",
        id
      )
    ).toEqual({ week: 6, day_start: 5, day_end: 6 });
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window WHERE window_id = ?", id)!.n).toBe(1);

    for (const body of [{ round: 4 }, { stream: "playoff" }, { leg: 1 }, { tournamentId: 14 }]) {
      const res = await patchWindow(env, id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).message).toContain("不可修改");
    }
    expect((await patchWindow(env, id, {})).status).toBe(400);
    expect((await patchWindow(env, id, { week: 0 })).status).toBe(400);
  });

  it("GET 按赛事分组返回窗口，带占用口径与稳定排序", async () => {
    const { env, sqlite } = freshSeasonEnv();
    // 联赛第 1 / 3 轮走 POST，顺带补映射；小组/淘汰窗口直接落库（没有对应阶段）
    const first = (await (await postWindow(env, { ...LEAGUE, round: 1, week: 2 })).json()).window;
    const third = (await (await postWindow(env, { ...LEAGUE, round: 3, week: 5 })).json()).window;
    sqlite
      .prepare(
        `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
         VALUES (20, 1, 13, 'group', 1, NULL, 3, 6, 7)`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
         VALUES (21, 1, 13, 'elim', 1, 1, 4, 6, 7)`
      )
      .run();

    seedTournament(sqlite, {
      id: 14,
      seasonId: 1,
      name: "S9 | 次级联赛",
      competitionType: "league_second",
    });
    sqlite
      .prepare(
        `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
         VALUES (22, 1, 14, 'league', 1, NULL, 2, 6, 7)`
      )
      .run();

    // 第 1 轮有一场已落时刻 → used=true；第 3 轮只有未排场次 → used=false
    sqlite
      .prepare(
        `INSERT INTO match (id, stage_id, round, slot, kickoff_week, kickoff_day, kickoff_time)
         VALUES (601, 13, 1, 1, 2, 6, '20:00')`
      )
      .run();
    sqlite.prepare("INSERT INTO match (id, stage_id, round, slot) VALUES (602, 13, 3, 1)").run();

    const res = await call(env, BASE);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.season).toEqual({ id: 1, name: "S9", weeks: 31, status: "running" });

    expect(body.tournaments.map((t: { tournamentId: number }) => t.tournamentId)).toEqual([13, 14]);
    const top = body.tournaments[0];
    expect(top).toMatchObject({ tournamentName: "S9 | 顶级联赛", competitionType: "league_premier" });
    // 组内顺序：league(1,3,11) → group → elim
    expect(top.windows.map((w: { id: number }) => w.id)).toEqual([first.id, third.id, 10, 20, 21]);

    const firstRow = top.windows[0];
    expect(firstRow).toMatchObject({
      tournamentId: 13,
      tournamentName: "S9 | 顶级联赛",
      competitionType: "league_premier",
      stream: "league",
      round: 1,
      leg: null,
      week: 2,
      dayStart: 6,
      dayEnd: 7,
      slotOverride: null,
      lockedAt: null,
      used: true,
      matchCount: 1,
      scheduledCount: 1,
      stageCount: 1,
    });
    expect(top.windows[1]).toMatchObject({ used: false, matchCount: 1, scheduledCount: 0 });
    expect(body.tournaments[1].windows).toEqual([
      expect.objectContaining({
        id: 22,
        tournamentName: "S9 | 次级联赛",
        competitionType: "league_second",
        used: false,
      }),
    ]);
  });

  it("未知赛季/窗口/赛事返回 404，非法 id 返回 400", async () => {
    const { env } = freshSeasonEnv();
    expect((await call(env, "/api/admin/seasons/99/windows")).status).toBe(404);
    expect((await call(env, "/api/admin/seasons/abc/windows")).status).toBe(400);
    expect((await patchWindow(env, 999, { week: 6 })).status).toBe(404);
    expect((await deleteWindow(env, 999)).status).toBe(404);
    expect((await postWindow(env, { ...LEAGUE, tournamentId: 999 })).status).toBe(404);
  });

  it("路由参数只认纯数字 id（1e3 / 带空格 / 小数都不是数字）", async () => {
    const { env } = freshSeasonEnv();
    for (const path of [
      "/api/admin/seasons/1e3/windows",
      "/api/admin/seasons/%201%20/windows",
      "/api/admin/seasons/1.5/windows",
    ]) {
      expect((await call(env, path)).status, path).toBe(400);
    }
    expect(
      (await call(env, "/api/admin/seasons/1/windows/1e3", { method: "DELETE" })).status
    ).toBe(400);
    const patched = await call(env, "/api/admin/seasons/1/windows/%201%20", {
      method: "PATCH",
      body: JSON.stringify({ week: 6 }),
    });
    expect(patched.status).toBe(400);
  });

  it("slotOverride 原样落库并随 GET 返回", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const override = { day: 2, slots: [{ time: "18:30", cap: 3 }, { time: "21:00", cap: 2 }] };
    const res = await postWindow(env, { ...LEAGUE, slotOverride: override });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.window.slotOverride).toEqual(override);
    expect(
      JSON.parse(
        sqlGet<{ slot_override: string }>(
          sqlite,
          "SELECT slot_override FROM round_window WHERE id = ?",
          body.window.id
        )!.slot_override
      )
    ).toEqual(override);

    const list = await (await call(env, BASE)).json();
    const row = list.tournaments[0].windows.find((w: { id: number }) => w.id === body.window.id);
    expect(row.slotOverride).toEqual(override);
  });

  it("PATCH 改 slotOverride，null 清空", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const created = await postWindow(env, LEAGUE);
    const id = (await created.json()).window.id;
    const override = { day: 3, slots: [{ time: "21:00", cap: 10 }] };

    const set = await patchWindow(env, id, { slotOverride: override });
    expect(set.status).toBe(200);
    expect((await set.json()).window.slotOverride).toEqual(override);
    expect(
      sqlGet<{ slot_override: string | null }>(
        sqlite,
        "SELECT slot_override FROM round_window WHERE id = ?",
        id
      )!.slot_override
    ).toBe(JSON.stringify(override));

    const cleared = await patchWindow(env, id, { slotOverride: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).window.slotOverride).toBeNull();
    expect(
      sqlGet<{ slot_override: string | null }>(
        sqlite,
        "SELECT slot_override FROM round_window WHERE id = ?",
        id
      )
    ).toEqual({ slot_override: null });
  });

  it("非法 slotOverride 一律 400 且不落库", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const created = await postWindow(env, LEAGUE);
    const id = (await created.json()).window.id;
    const invalid: unknown[] = [
      { day: 0, slots: [{ time: "18:30", cap: 1 }] },
      { day: 8, slots: [{ time: "18:30", cap: 1 }] },
      { day: 2, slots: [] },
      { day: 2, slots: [{ time: "24:00", cap: 1 }] },
      { day: 2, slots: [{ time: "9:00", cap: 1 }] },
      { day: 2, slots: [{ time: "18:30", cap: 0 }] },
      { day: 2, slots: [{ time: "18:30", cap: 1.5 }] },
    ];
    let round = 4;
    for (const slotOverride of invalid) {
      const create = await postWindow(env, { ...LEAGUE, round: round++, week: 6, slotOverride });
      expect(create.status, JSON.stringify(slotOverride)).toBe(400);
      const patchRes = await patchWindow(env, id, { slotOverride });
      expect(patchRes.status, JSON.stringify(slotOverride)).toBe(400);
    }
    expect(windowCount(sqlite, "tournament_id = 13 AND round BETWEEN 4 AND 10")).toBe(0);
    expect(
      sqlGet<{ slot_override: string | null }>(
        sqlite,
        "SELECT slot_override FROM round_window WHERE id = ?",
        id
      )
    ).toEqual({ slot_override: null });
  });

  it("写守卫兜住预检后发生的占用（PATCH 不写库也不动映射）", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const created = await postWindow(env, LEAGUE);
    const id = (await created.json()).window.id;
    raceBeforeWrite(env, /^\s*UPDATE\s+round_window/i, () => {
      sqlite
        .prepare(
          `INSERT INTO match (id, stage_id, round, slot, kickoff_week, kickoff_day, kickoff_time)
           VALUES (701, 13, 3, 1, 5, 6, '20:00')`
        )
        .run();
    });

    const res = await patchWindow(env, id, { week: 7 });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toContain("排期");
    expect(sqlGet<{ week: number }>(sqlite, "SELECT week FROM round_window WHERE id = ?", id)).toEqual({
      week: 5,
    });
    expect(
      sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window WHERE window_id = ?", id)!.n
    ).toBe(1);
  });

  it("写守卫兜住预检后发生的占用（DELETE 不删窗口）", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const created = await postWindow(env, LEAGUE);
    const id = (await created.json()).window.id;
    raceBeforeWrite(env, /^\s*DELETE\s+FROM\s+round_window/i, () => {
      sqlite
        .prepare(
          `INSERT INTO match (id, stage_id, round, slot, kickoff_week, kickoff_day, kickoff_time)
           VALUES (702, 13, 3, 1, 5, 6, '20:00')`
        )
        .run();
    });

    const res = await deleteWindow(env, id);
    expect(res.status).toBe(409);
    expect((await res.json()).message).toContain("排期");
    expect(windowCount(sqlite, "id = ?", id)).toBe(1);
    expect(
      sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window WHERE window_id = ?", id)!.n
    ).toBe(1);
  });
});
