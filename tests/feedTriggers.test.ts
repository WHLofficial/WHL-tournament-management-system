// Task 5：所有会改变公开 feed 的写路径都要入队 feed 分段重建。
// 约束：请求路径只写一行 pending background_job，绝不调用 ComputeDO。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import {
  applyMigrations,
  createTestDb,
  createTestD1,
  createTestKV,
  insertPlayer,
  sqlAll,
  sqlGet,
} from "./d1";
import { runFinishJob } from "../worker/lib/finish-job-runner";
import { runInjuryRecalcJob } from "../worker/lib/injury-recalc";
import { DbQueryBudgetExceeded } from "../worker/lib/db-budget";
import { runRosterSync } from "../worker/lib/clubRoster";
import { TEAM_RENAME_PATH } from "../worker/lib/clubSync";
import { computeDo, createDoCtx, type FixtureEnv } from "./readModelFixtures";

const feedSpy = vi.hoisted(() => ({
  buildTournamentFeedItems: vi.fn(),
  actual: null as typeof import("../worker/lib/feedNews") | null,
}));

vi.mock("../worker/lib/feedNews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/feedNews")>();
  feedSpy.actual = actual;
  feedSpy.buildTournamentFeedItems.mockImplementation(actual.buildTournamentFeedItems);
  return { ...actual, buildTournamentFeedItems: feedSpy.buildTournamentFeedItems };
});

import { shanghaiMonday } from "../worker/lib/feedNews";

const ISO = "2026-01-01T00:00:00Z";
const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
type Env = Record<string, unknown>;
type JobRow = { kind: string; payload: string; status: string };

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

const feedPayloads = (sqlite: DatabaseSync): string[] =>
  jobs(sqlite)
    .filter((j) => j.kind === "read-model" && j.payload.startsWith("rebuild=feed"))
    .map((j) => j.payload);

const clearJobs = (sqlite: DatabaseSync) => {
  sqlite.prepare("DELETE FROM background_job").run();
};

function stubCompute(env: Env) {
  const idFromName = vi.fn((_name: string) => {
    throw new Error("request path must not call DO");
  });
  env.COMPUTE = { idFromName } as never;
  return { idFromName };
}

function routeEnv(db: D1Database, opts: { compute?: boolean; media?: boolean } = {}): Env {
  const env: Env = {
    DB: db,
    KV: createTestKV(
      new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])
    ) as unknown as KVNamespace,
    MEDIA: opts.media
      ? ({ put: vi.fn(async () => ({})), delete: vi.fn(async () => {}) } as never)
      : ({} as never),
    ASSETS: {} as never,
  };
  if (opts.compute !== false) stubCompute(env);
  return env;
}

function seedUserAndTeams(sqlite: DatabaseSync) {
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  for (const [id, name] of [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, ISO);
  }
}

const execCtx = () => ({ waitUntil: vi.fn(), passThroughOnException: () => {} });

const request = (
  env: Env,
  path: string,
  init: RequestInit = {},
  ctx?: ReturnType<typeof execCtx>
): Promise<Response> =>
  ctx ? app.request(path, init, env, ctx as never) : app.request(path, init, env);

const post = (env: Env, path: string, body: unknown = {}, ctx?: ReturnType<typeof execCtx>) =>
  request(env, path, { method: "POST", headers: AUTH, body: JSON.stringify(body) }, ctx);

const put = (env: Env, path: string, body: unknown = {}, ctx?: ReturnType<typeof execCtx>) =>
  request(env, path, { method: "PUT", headers: AUTH, body: JSON.stringify(body) }, ctx);

const patch = (env: Env, path: string, body: unknown = {}, ctx?: ReturnType<typeof execCtx>) =>
  request(env, path, { method: "PATCH", headers: AUTH, body: JSON.stringify(body) }, ctx);

const del = (env: Env, path: string, ctx?: ReturnType<typeof execCtx>) =>
  request(env, path, { method: "DELETE", headers: AUTH }, ctx);

beforeEach(() => {
  feedSpy.buildTournamentFeedItems.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 赛事 7：两队循环赛，800/801/802 三场（默认 pending）。 */
function coreFixture() {
  const { sqlite, db } = createTestDb();
  seedUserAndTeams(sqlite);
  insertPlayer(sqlite, { id: 1, teamId: 10, name: "甲一", number: "9" });
  insertPlayer(sqlite, { id: 2, teamId: 10, name: "甲二", number: "7" });
  insertPlayer(sqlite, { id: 3, teamId: 11, name: "乙一", number: "9" });
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (70, 7, 'round_robin', 1, '循环赛')"
    )
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  for (let i = 0; i < 3; i++) {
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, 70, 1, ?, 500, 501, 'pending')"
      )
      .run(800 + i, i + 1);
  }
  return { sqlite, db, env: routeEnv(db) };
}

describe("feed triggers: finish job cron phase", () => {
  it("phaseCron 与 standings/stats 并行入队 feed 重建，不替换原读模型任务", async () => {
    const { sqlite, db } = coreFixture();
    sqlite
      .prepare(
        `INSERT INTO finish_job (
           stage_id, tournament_id, generation, status, phase, cursor_json,
           last_actor_user_id, last_origin, injury_ids_json, created_at, updated_at
         ) VALUES (70, 7, 1, 'pending', 'cron', NULL, NULL, NULL, NULL, ?, ?)`
      )
      .run(ISO, ISO);
    const env = { DB: db, COMPUTE: {} as never } as unknown as Bindings;
    await runFinishJob(env, "70:1:cron", execCtx() as never);
    const payloads = jobs(sqlite)
      .filter((j) => j.kind === "read-model")
      .map((j) => j.payload);
    expect(payloads).toContain("rebuild=standings,stats&tid=7");
    expect(payloads).toContain("rebuild=feed&tid=7");
  });
});

describe("feed triggers: scoring writes", () => {
  it("开赛（pending→live）入队 feed 重建", async () => {
    const { sqlite, env, db } = coreFixture();
    const compute = stubCompute(env);
    const res = await post(env, "/api/admin/matches/800/start", {});
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("live 比赛的事件 POST/PUT/DELETE 均入队 feed 重建", async () => {
    const { sqlite, env } = coreFixture();
    const compute = stubCompute(env);
    await post(env, "/api/admin/matches/800/start", {});
    clearJobs(sqlite);

    const r1 = await post(env, "/api/admin/matches/800/events", {
      type: "goal",
      entryId: 500,
      playerId: 1,
      minute: 10,
    });
    expect(r1.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    const evId = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM match_event WHERE match_id = 800"
    )!.id;
    clearJobs(sqlite);

    const r2 = await put(env, `/api/admin/matches/800/events/${evId}`, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      minute: 20,
    });
    expect(r2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const r3 = await del(env, `/api/admin/matches/800/events/${evId}`);
    expect(r3.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("已完赛比赛的事件 POST/PUT/DELETE + match_rescore 均入队 feed 重建", async () => {
    const { sqlite, env } = coreFixture();
    const compute = stubCompute(env);
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', score_home = 2, score_away = 1, winner_entry_id = 500, finished_at = ? WHERE id = 802"
      )
      .run(ISO);

    const r1 = await post(env, "/api/admin/matches/802/events", {
      type: "goal",
      entryId: 500,
      playerId: 1,
      minute: 12,
    });
    expect(r1.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(jobs(sqlite).map((j) => j.payload)).toContain(
      "rebuild=toplists,stats,report,standings&tid=7&mid=802"
    );
    const evId = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM match_event WHERE match_id = 802"
    )!.id;
    clearJobs(sqlite);

    const r2 = await put(env, `/api/admin/matches/802/events/${evId}`, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      minute: 22,
    });
    expect(r2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const r3 = await del(env, `/api/admin/matches/802/events/${evId}`);
    expect(r3.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const r4 = await post(env, "/api/admin/matches/802/finish", {
      scoreHome: 3,
      scoreAway: 1,
    });
    expect(r4.status).toBe(202);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("pending 比赛事件被拒时不入队 feed", async () => {
    const { sqlite, env } = coreFixture();
    const res = await post(env, "/api/admin/matches/801/events", {
      type: "goal",
      entryId: 500,
      playerId: 1,
      minute: 4,
    });
    expect(res.status).toBe(400);
    expect(feedPayloads(sqlite)).toEqual([]);
  });

  it("已完赛比赛弃权改判（match_walkover）入队 feed；首次弃权终场交由 cron 不入队", async () => {
    const { sqlite, env } = coreFixture();
    const compute = stubCompute(env);
    const first = await post(env, "/api/admin/matches/800/finish", { walkoverSide: "home" });
    expect(first.status).toBe(202);
    expect(feedPayloads(sqlite)).toEqual([]);
    clearJobs(sqlite);

    const rescore = await post(env, "/api/admin/matches/800/finish", { walkoverSide: "away" });
    expect(rescore.status).toBe(202);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });
});

function injuriesFixture() {
  const { sqlite, db } = coreFixture();
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "伤号甲" });
  insertPlayer(sqlite, { id: 101, teamId: 10, name: "伤号乙" });
  insertPlayer(sqlite, { id: 102, teamId: 11, name: "伤号丙" });
  sqlite
    .prepare(
      "UPDATE match SET status = 'finished', score_home = 3, score_away = 1, winner_entry_id = 500, finished_at = ? WHERE id = 800"
    )
    .run(ISO);
  sqlite.prepare("UPDATE match SET status = 'live' WHERE id = 801").run();
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 801, 500, 101, 'injury_minor', 20, 1)"
    )
    .run();
  return { sqlite, db, env: routeEnv(db) };
}

describe("feed triggers: injuries", () => {
  it("POST 伤病登记（finished 与 live 事件）入队 feed 重建", async () => {
    const { sqlite, env } = injuriesFixture();
    const compute = stubCompute(env);

    const res = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
    });
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const res2 = await post(env, "/api/admin/injuries", {
      eventId: 901,
      injuryName: "踝关节扭伤",
    });
    expect(res2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("PUT / heal / unheal / DELETE 伤病均入队 feed 重建", async () => {
    const { sqlite, env } = injuriesFixture();
    const compute = stubCompute(env);
    const created = await post(env, "/api/admin/injuries", {
      eventId: 901,
      injuryName: "踝关节扭伤",
    });
    expect(created.status).toBe(200);
    const id = ((await created.json()) as { id: number }).id;
    clearJobs(sqlite);

    const r1 = await put(env, `/api/admin/injuries/${id}`, { injuryName: "腹股沟不适", note: null });
    expect(r1.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const r2 = await post(env, `/api/admin/injuries/${id}/heal`, {});
    expect(r2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const r3 = await post(env, `/api/admin/injuries/${id}/unheal`, {});
    expect(r3.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const r4 = await del(env, `/api/admin/injuries/${id}`);
    expect(r4.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("不存在或解析不到比赛的伤病路径返回 404 且无 500、不入队", async () => {
    const { sqlite, env } = injuriesFixture();
    const compute = stubCompute(env);
    clearJobs(sqlite);

    const missingDel = await del(env, "/api/admin/injuries/99999");
    expect(missingDel.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);

    const missingHeal = await post(env, "/api/admin/injuries/99999/heal", {});
    expect(missingHeal.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);

    const missingUnheal = await post(env, "/api/admin/injuries/99999/unheal", {});
    expect(missingUnheal.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);

    const missingRecalc = await post(env, "/api/admin/injuries/99999/recalc", {});
    expect(missingRecalc.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);

    const missingBackfill = await post(env, "/api/admin/injuries/99999/backfill", { confirm: true });
    expect(missingBackfill.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("已存在伤病但伤病事件找不到对应比赛时返回 200、无 500、不入队", async () => {
    const { sqlite, env } = injuriesFixture();
    const compute = stubCompute(env);
    sqlite.exec("PRAGMA foreign_keys = OFF");
    try {
      sqlite
        .prepare(
          "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (950, 999999, 500, 100, 'injury_minor', 30, 1)"
        )
        .run();
      sqlite
        .prepare(
          "INSERT INTO injury (id, team_id, player_id, event_id, injury_name) VALUES (50, 10, 100, 950, '踝关节扭伤')"
        )
        .run();
    } finally {
      sqlite.exec("PRAGMA foreign_keys = ON");
    }
    clearJobs(sqlite);

    const res = await del(env, "/api/admin/injuries/50");
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });
});

function teamsFixture() {
  const { sqlite, db } = coreFixture();
  sqlite
    .prepare(
      "UPDATE tournament SET status = 'archived' WHERE id = 7"
    )
    .run();
  sqlite
    .prepare(
      "UPDATE match SET status = 'finished', score_home = 1, score_away = 0, winner_entry_id = 500, finished_at = ? WHERE id = 800"
    )
    .run(ISO);
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (8, 1, '进行中赛事', 'round_robin', 'running', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (80, 8, 'round_robin', 1, '循环赛')"
    )
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600, 8, 12, 1)").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (810, 80, 1, 1, 600, NULL, 'pending')"
    )
    .run();
  return { sqlite, db, env: routeEnv(db, { media: true }) };
}

describe("feed triggers: teams", () => {
  it("PATCH 球队名只对该队有 S 赛事范围时入队（archived 有已完赛 vs running 未开赛）", async () => {
    const { sqlite, env } = teamsFixture();
    const compute = stubCompute(env);

    const r1 = await patch(env, "/api/admin/teams/10", { name: "甲队改" });
    expect(r1.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    // 队 12 只在 8 号赛事（running、只有 pending 场、无事件）→ 不在 S 范围
    const r2 = await patch(env, "/api/admin/teams/12", { name: "乙队改" });
    expect(r2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    clearJobs(sqlite);

    // 队 13 不在任何赛事条目
    const r3 = await patch(env, "/api/admin/teams/13", { name: "丙队改" });
    expect(r3.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("live-red 未完赛但有事件的赛事同样属于 S 范围，球队改名入队", async () => {
    const { sqlite, env } = teamsFixture();
    const compute = stubCompute(env);
    insertPlayer(sqlite, { id: 50, teamId: 12, name: "丙一", number: "8" });
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (9, 1, '进行中', 'round_robin', 'running', 1, ?)"
      )
      .run(ISO);
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (90, 9, 'round_robin', 1, '循环赛')")
      .run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (700, 9, 12, 1)").run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (900, 90, 1, 1, 700, NULL, 'live')"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (950, 900, 700, 50, 'goal', 10, 1)"
      )
      .run();
    clearJobs(sqlite);

    const res = await patch(env, "/api/admin/teams/12", { name: "丙队改" });
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=9"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("PUT / DELETE 球队 logo 入队该队 S 赛事 feed 重建；无赛事范围不入队", async () => {
    const { sqlite, env } = teamsFixture();
    const compute = stubCompute(env);
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const upload = await request(env, "/api/admin/teams/10/logo", {
      method: "PUT",
      headers: { Cookie: "whl_session=tok-admin", "Content-Type": "image/png" },
      body: png,
    });
    expect(upload.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const remove = await del(env, "/api/admin/teams/10/logo");
    expect(remove.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const upload2 = await request(env, "/api/admin/teams/12/logo", {
      method: "PUT",
      headers: { Cookie: "whl_session=tok-admin", "Content-Type": "image/png" },
      body: png,
    });
    expect(upload2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("内部 team-rename 改名入队、幂等未改名不入队", async () => {
    const { sqlite, db, env } = teamsFixture();
    const compute = stubCompute(env);
    env.TEAM_SYNC_SECRET = "feed-test-secret";
    const ts = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ id: 10, name: "内部改名" });
    const sign = createHmac("sha256", "feed-test-secret")
      .update(`POST|${TEAM_RENAME_PATH}|${ts}|${raw}`)
      .digest("hex");
    const headers = {
      "Content-Type": "application/json",
      "x-timestamp": String(ts),
      "x-sign": sign,
    };
    const res = await request(env, TEAM_RENAME_PATH, { method: "POST", headers, body: raw });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { renamed: boolean }).renamed).toBe(true);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    const res2 = await request(env, TEAM_RENAME_PATH, { method: "POST", headers, body: raw });
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { renamed: boolean }).renamed).toBe(false);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });
});

function tournamentFixture(status = "running") {
  const { sqlite, db } = coreFixture();
  insertPlayer(sqlite, { id: 900, teamId: 10, name: "射手" });
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (8, 1, '待改赛事', 'round_robin', ?, 1, ?)"
    )
    .run(status, ISO);
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (80, 8, 'round_robin', 1, '循环赛')"
    )
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600, 8, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (601, 8, 11, 2)").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, winner_entry_id, finished_at) VALUES (880, 80, 1, 1, 600, 601, 1, 0, 'finished', 600, ?)"
    )
    .run(ISO);
  return { sqlite, db, env: routeEnv(db, { media: true }) };
}

describe("feed triggers: tournaments", () => {
  it("PATCH 赛事名 / tiebreakers / 停赛参数 / 重置黄牌 / 封面均入队，仅改 description 不入队", async () => {
    const { sqlite, env } = tournamentFixture();
    const compute = stubCompute(env);

    const r1 = await patch(env, "/api/admin/tournaments/8", { name: "新赛事名" });
    expect(r1.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const r2 = await patch(env, "/api/admin/tournaments/8", { description: "只改描述" });
    expect(r2.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    clearJobs(sqlite);

    const r3 = await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["h2h"] });
    expect(r3.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const r4 = await put(env, "/api/admin/tournaments/8/suspensions", {
      redBan: 2,
      red2yBan: 1,
      yellowThreshold: 3,
    });
    expect(r4.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const r5 = await post(env, "/api/admin/tournaments/8/suspensions/reset-yellows", {});
    expect(r5.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const r6 = await request(env, "/api/admin/tournaments/8/cover", {
      method: "PUT",
      headers: { Cookie: "whl_session=tok-admin", "Content-Type": "image/png" },
      body: png,
    });
    expect(r6.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const r7 = await del(env, "/api/admin/tournaments/8/cover");
    expect(r7.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("状态转换成功后入队 feed 重建（draft→registering）", async () => {
    const { sqlite, env } = tournamentFixture("draft");
    const compute = stubCompute(env);
    const res = await post(env, "/api/admin/tournaments/8/transition", { to: "registering" });
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("扣分写入 / 清空 / 无阶段重算路径均入队 feed；非法请求不入队", async () => {
    const { sqlite, env } = tournamentFixture();
    sqlite.prepare("UPDATE user SET role = 'superadmin' WHERE id = 1").run();
    const compute = stubCompute(env);

    const set = await patch(env, "/api/admin/tournaments/8/entries/600/deduction", {
      items: [{ points: 3, stageId: 80 }],
    });
    expect(set.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    // 清空已有扣分：旧记录参与的阶段仍要重算
    const cleared = await patch(env, "/api/admin/tournaments/8/entries/600/deduction", {
      items: [],
    });
    expect(cleared.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    // 本来就没有扣分且没有可重算阶段（markStage === null 的早期 batch 路径）
    const noopClear = await patch(env, "/api/admin/tournaments/8/entries/601/deduction", {
      items: [],
    });
    expect(noopClear.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const invalid = await patch(env, "/api/admin/tournaments/8/entries/600/deduction", {
      points: 2,
    });
    expect(invalid.status).toBe(400);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });
});

function feedSegmentFixture() {
  const { sqlite, db } = createTestDb();
  seedUserAndTeams(sqlite);
  insertPlayer(sqlite, { id: 900, teamId: 10, name: "射手", number: "9" });
  const monday = shanghaiMonday(new Date());
  const ts = new Date(Date.parse(`${monday}T12:00:00Z`) + 7 * 60_000).toISOString();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛7', 'round_robin', 'running', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (70, 7, 'round_robin', 1, '小组赛')"
    )
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (800, 70, 1, 1, 500, 501, 1, 0, 'finished', ?)"
    )
    .run(ts);
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (801, 70, 1, 2, 500, 501, 'pending')"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by, created_at) VALUES (1, 800, 500, 900, 'goal', 10, 1, ?)"
    )
    .run(ts);
  const env: FixtureEnv = { DB: db, queue: [], bindings: {} };
  const { ctx } = createDoCtx();
  return { sqlite, db, env, ctx };
}

describe("feed triggers: draft/delete clears feed segment", () => {
  it("转 draft 后入队增量 rebuild=feed&tid，重建后 tournament:7 段为空", async () => {
    const fx = feedSegmentFixture();
    const full = await computeDo(fx.env, fx.ctx).fetch(
      new Request("https://compute.internal/rebuild?rebuild=feed")
    );
    expect(full.status).toBe(200);
    const before = sqlGet<{ n: number }>(
      fx.sqlite,
      "SELECT COUNT(*) AS n FROM feed_item WHERE segment = 'tournament:7'"
    )!.n;
    expect(before).toBeGreaterThan(0);

    fx.sqlite.prepare("UPDATE tournament SET status = 'registering' WHERE id = 7").run();
    const env = routeEnv(fx.db);
    const compute = stubCompute(env);
    clearJobs(fx.sqlite);

    const res = await post(env, "/api/admin/tournaments/7/transition", { to: "draft" });
    expect(res.status).toBe(200);
    expect(feedPayloads(fx.sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(sqlGet<{ status: string }>(fx.sqlite, "SELECT status FROM tournament WHERE id = 7")!.status).toBe(
      "draft"
    );
    expect(compute.idFromName).not.toHaveBeenCalled();

    const inc = await computeDo(fx.env, fx.ctx).fetch(
      new Request("https://compute.internal/rebuild?rebuild=feed&tid=7")
    );
    expect(inc.status).toBe(200);
    const after = sqlGet<{ n: number }>(
      fx.sqlite,
      "SELECT COUNT(*) AS n FROM feed_item WHERE segment = 'tournament:7'"
    )!.n;
    expect(after).toBe(0);
    const feed0 = sqlGet<{ body: string }>(
      fx.sqlite,
      "SELECT body FROM public_read_model WHERE kind = 'feed' AND model_key = '0'"
    )!;
    const items = (JSON.parse(feed0.body) as { items: Array<{ tournamentId: number }> }).items;
    expect(items.some((item) => item.tournamentId === 7)).toBe(false);
  });

  it("DELETE 赛事成功后入队增量 rebuild=feed&tid，重建后 tournament:7 段为空", async () => {
    const fx = feedSegmentFixture();
    const full = await computeDo(fx.env, fx.ctx).fetch(
      new Request("https://compute.internal/rebuild?rebuild=feed")
    );
    expect(full.status).toBe(200);
    fx.sqlite.prepare("UPDATE tournament SET status = 'registering' WHERE id = 7").run();
    const env = routeEnv(fx.db);
    const compute = stubCompute(env);
    clearJobs(fx.sqlite);

    const res = await del(env, "/api/admin/tournaments/7");
    expect(res.status).toBe(200);
    expect(feedPayloads(fx.sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(sqlGet(fx.sqlite, "SELECT id FROM tournament WHERE id = 7")).toBeUndefined();
    expect(compute.idFromName).not.toHaveBeenCalled();

    const inc = await computeDo(fx.env, fx.ctx).fetch(
      new Request("https://compute.internal/rebuild?rebuild=feed&tid=7")
    );
    expect(inc.status).toBe(200);
    const after = sqlGet<{ n: number }>(
      fx.sqlite,
      "SELECT COUNT(*) AS n FROM feed_item WHERE segment = 'tournament:7'"
    )!.n;
    expect(after).toBe(0);
    const feed0 = sqlGet<{ body: string }>(
      fx.sqlite,
      "SELECT body FROM public_read_model WHERE kind = 'feed' AND model_key = '0'"
    )!;
    const items = (JSON.parse(feed0.body) as { items: Array<{ tournamentId: number }> }).items;
    expect(items.some((item) => item.tournamentId === 7)).toBe(false);
  });
});

function scheduleFixture() {
  const { sqlite, db } = createTestDb();
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  for (let i = 0; i < 4; i += 1) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(10 + i, `T${10 + i}`, ISO);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (8, 1, '编排赛', 'round_robin', 'draft', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (80, 8, 'round_robin', 1, '循环赛')")
    .run();
  for (let i = 0; i < 4; i += 1) {
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 8, ?, ?)")
      .run(600 + i, 10 + i, i + 1);
  }
  return { sqlite, db, env: routeEnv(db) };
}

describe("feed triggers: schedule", () => {
  it("阶段改名入队 feed 重建", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    const res = await request(env, "/api/admin/tournaments/8/stages/80/name", {
      method: "PATCH",
      headers: AUTH,
      body: JSON.stringify({ name: "新阶段名" }),
    });
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("带入积分设置与清空均入队 feed 重建；非法请求不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (79, 8, 'round_robin', 0, '上游循环赛')"
      )
      .run();
    const compute = stubCompute(env);

    const set = await put(env, "/api/admin/tournaments/8/stages/80/carry", {
      carry: { fromStage: 79, mode: "points", multiplier: 1 },
    });
    expect(set.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const clear = await put(env, "/api/admin/tournaments/8/stages/80/carry", { carry: null });
    expect(clear.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const invalid = await put(env, "/api/admin/tournaments/8/stages/80/carry", {});
    expect(invalid.status).toBe(400);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("生成赛程成功入队 feed 重建；已有开打场次的失败路径不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    const ok = await post(env, "/api/admin/tournaments/8/stages/80/generate", {});
    expect(ok.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
    clearJobs(sqlite);

    sqlite.prepare("UPDATE match SET status = 'finished' WHERE stage_id = 80").run();
    const fail = await post(env, "/api/admin/tournaments/8/stages/80/generate", {});
    expect(fail.status).toBe(409);
    expect(feedPayloads(sqlite)).toEqual([]);
  });

  it("删除待打比赛成功入队；删除已完赛失败不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    await post(env, "/api/admin/tournaments/8/stages/80/generate", {});
    clearJobs(sqlite);

    const pending = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM match WHERE stage_id = 80 AND status = 'pending' ORDER BY id LIMIT 1"
    )!;
    const ok = await del(env, `/api/admin/tournaments/8/matches/${pending.id}`);
    expect(ok.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const other = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM match WHERE stage_id = 80 AND status = 'pending' ORDER BY id LIMIT 1"
    )!;
    sqlite.prepare("UPDATE match SET status = 'finished' WHERE id = ?").run(other.id);
    const fail = await del(env, `/api/admin/tournaments/8/matches/${other.id}`);
    expect(fail.status).toBe(409);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("删除阶段成功入队；阶段已有已完赛场次失败不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    const ok = await del(env, "/api/admin/tournaments/8/stages/80");
    expect(ok.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const { sqlite: s2, env: e2 } = scheduleFixture();
    const compute2 = stubCompute(e2);
    await post(e2, "/api/admin/tournaments/8/stages/80/generate", {});
    s2.prepare("UPDATE match SET status = 'finished' WHERE stage_id = 80").run();
    clearJobs(s2);
    const fail = await del(e2, "/api/admin/tournaments/8/stages/80");
    expect(fail.status).toBe(409);
    expect(feedPayloads(s2)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(compute2.idFromName).not.toHaveBeenCalled();
  });

  it("淘汰赛首轮整批落位（applyBracketChange 路径）入队 feed 重建", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    sqlite.prepare("UPDATE stage SET kind = 'elim' WHERE id = 80").run();
    const res = await put(env, "/api/admin/tournaments/8/stages/80/slots", {
      slots: [
        { homeEntryId: 600, awayEntryId: 601 },
        { homeEntryId: 602, awayEntryId: 603 },
      ],
    });
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("资格赛落位与清空入队 feed 重建", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    sqlite
      .prepare("UPDATE stage SET kind = 'qualifier', config_json = '{\"qualifyCount\":1,\"legs\":1}' WHERE id = 80")
      .run();
    for (const entryId of [600, 601, 602, 603]) {
      sqlite
        .prepare(
          "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (8, 80, ?, 'initial', 0, 'active')"
        )
        .run(entryId);
    }
    const place = await put(env, "/api/admin/tournaments/8/stages/80/qualifier", {
      slots: [
        { tree: 1, slot: 1, homeEntryId: 600, awayEntryId: 601 },
        { tree: 1, slot: 2, homeEntryId: 602, awayEntryId: 603 },
      ],
    });
    expect(place.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const clear = await del(env, "/api/admin/tournaments/8/stages/80/qualifier");
    expect(clear.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const again = await del(env, "/api/admin/tournaments/8/stages/80/qualifier");
    expect(again.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("手动分组（entry 改 group）成功入队 feed 重建", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    sqlite
      .prepare("UPDATE stage SET kind = 'group', config_json = '{\"group_size\":2}' WHERE id = 80")
      .run();
    sqlite
      .prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (900, 80, \'A组\', 1)')
      .run();
    const res = await patch(env, "/api/admin/tournaments/8/stages/80/entries/600/group", {
      groupId: 900,
    });
    expect(res.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("跨轮整批保存（adds/deleteIds）成功入队；空提交失败不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    const ok = await put(env, "/api/admin/tournaments/8/stages/80/matches/batch", {
      adds: [{ round: 1, homeEntryId: 600, awayEntryId: 601 }],
      deleteIds: [],
    });
    expect(ok.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const fail = await put(env, "/api/admin/tournaments/8/stages/80/matches/batch", {
      adds: [],
      deleteIds: [],
    });
    expect(fail.status).toBe(400);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("一键清空阶段场次（reset）成功入队；已无场次时不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    await post(env, "/api/admin/tournaments/8/stages/80/generate", {});
    clearJobs(sqlite);

    const reset = await del(env, "/api/admin/tournaments/8/stages/80/matches");
    expect(reset.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const again = await del(env, "/api/admin/tournaments/8/stages/80/matches");
    expect(again.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("补全双循环成功入队；没有赛程时失败不入队", async () => {
    const { sqlite, env } = scheduleFixture();
    const compute = stubCompute(env);
    await post(env, "/api/admin/tournaments/8/stages/80/generate", {});
    clearJobs(sqlite);

    const ok = await post(env, "/api/admin/tournaments/8/stages/80/complete-double", {});
    expect(ok.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=8"]);
    clearJobs(sqlite);

    const { sqlite: s2, env: e2 } = scheduleFixture();
    const compute2 = stubCompute(e2);
    const fail = await post(e2, "/api/admin/tournaments/8/stages/80/complete-double", {});
    expect(fail.status).toBe(400);
    expect(feedPayloads(s2)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(compute2.idFromName).not.toHaveBeenCalled();
  });
});

function recalcFixture() {
  const { sqlite, db } = createTestDb();
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(ISO);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(ISO);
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
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 7, 'league', 1, NULL, 1, 1, 7)"
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (70, 1, 0, 400, 1)")
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, kickoff_week, kickoff_day, finished_at) VALUES (800, 70, 1, 1, 500, 501, 3, 1, 'finished', 1, 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (801, 70, 1, 2, 501, 500, 'pending', 1, 3)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (802, 70, 1, 3, 500, 501, 'pending', 1, 5)"
    )
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)")
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 501, 101, 'injury_minor', 31, 1)")
    .run();
  return { sqlite, db };
}

/** 同赛季第二个赛事（同一球队 10 参赛），用于验证跨赛事伤停缺阵变化会同时入队两个赛事。 */
function addSecondTournamentWindow(sqlite: DatabaseSync, matchId: number, status = "pending") {
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (8, 1, '联赛8', 'round_robin', 'running', 1)"
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (80, 8, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600, 8, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (601, 8, 11, 2)").run();
  sqlite
    .prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (401, 9, 8, 'league', 1, NULL, 1, 1, 7)"
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (80, 1, 0, 401, 1)")
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, kickoff_week, kickoff_day, finished_at) VALUES (?, 80, 1, 1, 600, 601, ?, ?, ?, 4, 1, ?)"
    )
    .run(
      matchId,
      status === "finished" ? 1 : null,
      status === "finished" ? 0 : null,
      status,
      status === "finished" ? ISO : null
    );
}

function insertAutoInjury(
  sqlite: DatabaseSync,
  id: number,
  opts: { eventId?: number; playerId?: number; teamId?: number; outDays?: number; returnDay?: number | null; healedAt?: string | null; healedSource?: string | null } = {}
) {
  sqlite
    .prepare(
      `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day,
         calendar_season_id, auto_expand, healed_at, healed_source, current_team_id)
       VALUES (?, ?, ?, ?, '踝关节扭伤', ?, ?, 9, 1, ?, ?, NULL)`
    )
    .run(
      id,
      opts.teamId ?? 10,
      opts.playerId ?? 100,
      opts.eventId ?? 900,
      opts.outDays ?? 2,
      opts.returnDay === undefined ? 3 : opts.returnDay,
      opts.healedAt ?? null,
      opts.healedSource ?? null
    );
}

let recalcScopeSeq = 0;
function insertRecalcScope(
  sqlite: DatabaseSync,
  ids: number[],
  opts: { chunkSize?: number; scope?: string; scopeKey?: string } = {}
): number {
  const now = new Date().toISOString();
  const res = sqlite
    .prepare(
      `INSERT INTO injury_recalc_scope (
         scope, scope_key, generation, ids_json, cursor, chunk_size, status, attempts,
         failed_count, skipped_count, last_skipped_code, last_query_count, last_elapsed_ms,
         "trigger", actor_user_id, read_model_queries_json, read_model_enqueued, last_error,
         created_at, updated_at
       ) VALUES (?,?,0,?,0,?,'pending',0,0,0,NULL,NULL,NULL,'cron',NULL,'[]',0,NULL,?,?)`
    )
    .run(
      opts.scope ?? "sweep",
      opts.scopeKey ?? `hour:test:${++recalcScopeSeq}`,
      JSON.stringify(ids),
      opts.chunkSize ?? 10,
      now,
      now
    );
  return Number(res.lastInsertRowid);
}

type Prep = ReturnType<D1Database["prepare"]>;

/** 指定伤病核心读取失败（抛非预算错误或 DbQueryBudgetExceeded），其余读写正常。 */
function failInjuryRead(base: D1Database, injuryId: number, makeError: () => unknown): D1Database {
  const wrap = (sql: string, statement: Prep, bound: unknown[]): Prep =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrap(sql, target.bind(...values), values);
        }
        const value: unknown = Reflect.get(target, prop, target);
        const coreRead =
          (prop === "first" || prop === "all") &&
          /\bFROM injury\b/i.test(sql) &&
          !sql.includes("injury_recalc_scope") &&
          bound[0] === injuryId;
        if (coreRead) return () => Promise.reject(makeError());
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Prep;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => wrap(sql, target.prepare(sql), []);
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
}

describe("feed triggers: injury recalc", () => {
  function envFor(db: D1Database) {
    const env: Env = { DB: db, COMPUTE: { idFromName: vi.fn(() => { throw new Error("DO called"); }) } };
    return env;
  }

  it("added/removed 按赛事入队，且不重复", async () => {
    const { sqlite, db } = recalcFixture();
    insertAutoInjury(sqlite, 1, { outDays: 2, returnDay: 3 });
    insertAutoInjury(sqlite, 2, { eventId: 901, playerId: 101, teamId: 11, outDays: 2, returnDay: 3 });
    const env = envFor(db);
    const scopeId = insertRecalcScope(sqlite, [1, 2]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId }));
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    clearJobs(sqlite);

    sqlite.prepare("UPDATE match SET kickoff_day = 6 WHERE id = 801").run();
    const scope2 = insertRecalcScope(sqlite, [1]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId: scope2 }));
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(
      sqlGet<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM injury_miss WHERE injury_id = 1 AND match_id = 801"
      )!.n
    ).toBe(0);
  });

  it("healed 通过 injury→event→match→stage 找到赛事并入队", async () => {
    const { sqlite, db } = recalcFixture();
    insertAutoInjury(sqlite, 1, { outDays: 1, returnDay: null });
    sqlite.prepare("UPDATE match SET kickoff_day = 4 WHERE id = 801").run();
    sqlite.prepare("UPDATE match SET kickoff_day = 5 WHERE id = 802").run();
    const env = envFor(db);
    const scopeId = insertRecalcScope(sqlite, [1]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId }));
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(
      sqlGet<{ healed_at: string | null }>(sqlite, "SELECT healed_at FROM injury WHERE id = 1")!.healed_at
    ).not.toBeNull();
  });

  it("unhealed 通过 injury→event→match→stage 找到赛事并入队", async () => {
    const { sqlite, db } = recalcFixture();
    insertAutoInjury(sqlite, 1, {
      outDays: 2,
      returnDay: 3,
      healedAt: ISO,
      healedSource: "auto",
    });
    const env = envFor(db);
    const scopeId = insertRecalcScope(sqlite, [1]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId }));
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(
      sqlGet<{ healed_at: string | null }>(sqlite, "SELECT healed_at FROM injury WHERE id = 1")!.healed_at
    ).toBeNull();
  });

  it("skipped 与无变化不触发 feed 入队", async () => {
    const { sqlite, db } = recalcFixture();
    const env = envFor(db);
    const skipScope = insertRecalcScope(sqlite, [999]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId: skipScope }));
    expect(feedPayloads(sqlite)).toEqual([]);

    insertAutoInjury(sqlite, 1, { outDays: 2, returnDay: 3 });
    const first = insertRecalcScope(sqlite, [1]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId: first }));
    expect(feedPayloads(sqlite)).toHaveLength(1);
    clearJobs(sqlite);
    const second = insertRecalcScope(sqlite, [1]);
    await runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId: second }));
    expect(feedPayloads(sqlite)).toEqual([]);
  });

  it("预算在第二条耗尽降级重排时，第一条已落库变化仍触发 feed", async () => {
    const { sqlite, db } = recalcFixture();
    insertAutoInjury(sqlite, 1, { outDays: 2, returnDay: 3 });
    insertAutoInjury(sqlite, 2, { eventId: 901, playerId: 101, teamId: 11, outDays: 2, returnDay: 3 });
    const env = envFor(failInjuryRead(db, 2, () => new DbQueryBudgetExceeded(29, 28)));
    const scopeId = insertRecalcScope(sqlite, [1, 2], { chunkSize: 2 });

    await expect(
      runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId }))
    ).resolves.toBeUndefined();
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    const scope = sqlGet<{ chunk_size: number; cursor: number; status: string }>(
      sqlite,
      "SELECT chunk_size, cursor, status FROM injury_recalc_scope WHERE id = ?",
      scopeId
    )!;
    expect(scope.chunk_size).toBe(1);
    expect(scope.cursor).toBe(1);
    expect(scope.status).toBe("pending");
  });

  it("联赛级 failFast 抛错前，第一条已落库变化仍触发 feed", async () => {
    const { sqlite, db } = recalcFixture();
    insertAutoInjury(sqlite, 1, { outDays: 2, returnDay: 3 });
    insertAutoInjury(sqlite, 2, { eventId: 901, playerId: 101, teamId: 11, outDays: 2, returnDay: 3 });
    const env = envFor(failInjuryRead(db, 2, () => new Error("boom")));
    const scopeId = insertRecalcScope(sqlite, [1, 2], {
      chunkSize: 2,
      scope: "tournament",
      scopeKey: "70:1",
    });

    await expect(
      runInjuryRecalcJob(env as Bindings, JSON.stringify({ phase: "chunk", scopeId }))
    ).rejects.toThrow("boom");
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
  });

  it("recalc 路由成功后入队 feed，dryRun 与不存在路径不入队", async () => {
    const { sqlite, db } = recalcFixture();
    const env = routeEnv(db);
    const compute = stubCompute(env);
    const created = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 10,
      autoExpand: true,
    });
    expect(created.status).toBe(200);
    const id = ((await created.json()) as { id: number }).id;
    addSecondTournamentWindow(sqlite, 850);
    clearJobs(sqlite);

    sqlite.prepare("UPDATE match SET kickoff_week = 4, kickoff_day = 1 WHERE id = 801").run();
    const dry = await post(env, `/api/admin/injuries/${id}/recalc`, { dryRun: true });
    expect(dry.status).toBe(200);
    expect(feedPayloads(sqlite)).toEqual([]);
    clearJobs(sqlite);

    sqlite.prepare("UPDATE match SET kickoff_week = 1, kickoff_day = 4 WHERE id = 850").run();
    const recalc = await post(env, `/api/admin/injuries/${id}/recalc`, {});
    expect(recalc.status).toBe(200);
    expect(feedPayloads(sqlite).sort()).toEqual(["rebuild=feed&tid=7", "rebuild=feed&tid=8"]);

    clearJobs(sqlite);
    const missing = await post(env, "/api/admin/injuries/99999/recalc", {});
    expect(missing.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("backfill 路由成功后入队 feed；未确认或不存在路径不入队", async () => {
    const { sqlite, db } = recalcFixture();
    const env = routeEnv(db);
    const compute = stubCompute(env);
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', score_home = 1, score_away = 0, finished_at = ?, kickoff_week = 4, kickoff_day = 1 WHERE id = 802"
      )
      .run(ISO);
    const created = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 10,
      autoExpand: true,
    });
    expect(created.status).toBe(200);
    const id = ((await created.json()) as { id: number }).id;
    addSecondTournamentWindow(sqlite, 850, "finished");
    clearJobs(sqlite);

    sqlite
      .prepare("UPDATE match SET kickoff_week = 1, kickoff_day = 2 WHERE id = 802")
      .run();
    sqlite
      .prepare("UPDATE match SET kickoff_week = 1, kickoff_day = 4 WHERE id = 850")
      .run();

    const noConfirm = await post(env, `/api/admin/injuries/${id}/backfill`, {});
    expect(noConfirm.status).toBe(400);
    expect(feedPayloads(sqlite)).toEqual([]);
    clearJobs(sqlite);

    const backfill = await post(env, `/api/admin/injuries/${id}/backfill`, { confirm: true });
    expect(backfill.status).toBe(200);
    expect(feedPayloads(sqlite).sort()).toEqual(["rebuild=feed&tid=7", "rebuild=feed&tid=8"]);

    clearJobs(sqlite);
    const missing = await post(env, "/api/admin/injuries/99999/backfill", { confirm: true });
    expect(missing.status).toBe(404);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });
});

function rosterFixture() {
  const { sqlite, db } = createTestDb();
  seedUserAndTeams(sqlite);
  insertPlayer(sqlite, { id: 900, teamId: 10, name: "旧名", number: "9" });
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛7', 'round_robin', 'running', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (70, 7, 'round_robin', 1, '循环赛')")
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (800, 70, 1, 1, 500, 501, 1, 0, 'finished', ?)"
    )
    .run(ISO);
  return { sqlite, db };
}

function rosterEnv(db: D1Database, playerName: string) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/squads")) {
      return new Response(
        JSON.stringify({
          squads: [
            {
              clubId: 10,
              clubName: "甲队",
              players: [{ fcId: 900, name: playerName, number: "9" }],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { ...routeEnv(db), CLUB_API_BASE: "https://club.example.com" };
}

describe("feed triggers: roster sync", () => {
  it("renamed>0 时触发该队 S 赛事 feed 重建；无改名不入队", async () => {
    const { sqlite, db } = rosterFixture();
    const env = rosterEnv(db, "新名");
    const compute = stubCompute(env);
    const out = await runRosterSync(env as Bindings);
    expect(out.ok).toBe(true);
    expect(out.summary?.renamed).toBeGreaterThan(0);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
    clearJobs(sqlite);

    const same = rosterEnv(db, "新名");
    stubCompute(same);
    await runRosterSync(same as Bindings);
    expect(feedPayloads(sqlite)).toEqual([]);
  });

  it("sync-rosters 路由同样使用 renamedTeams 入队，且不外泄该字段", async () => {
    const { sqlite, db } = rosterFixture();
    const env = rosterEnv(db, "新名");
    const compute = stubCompute(env);
    const res = await request(env, "/api/admin/sync-rosters", { method: "POST", headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.renamedTeams).toBeUndefined();
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("改名超过 SAMPLE_CAP（>20 人）时所有涉及球队的 S 赛事都入队（不依赖 renamedSample）", async () => {
    const { sqlite, db } = createTestDb();
    seedUserAndTeams(sqlite);
    for (const [tid, stageId, entryId, awayEntryId, teamId, matchId] of [
      [7, 70, 500, 600, 10, 800],
      [8, 80, 501, 601, 11, 810],
    ] as const) {
      sqlite
        .prepare(
          "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', 'running', 1, ?)"
        )
        .run(tid, `联赛${tid}`, ISO);
      sqlite
        .prepare(
          "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, 'round_robin', 1, '循环赛')"
        )
        .run(stageId, tid);
      sqlite
        .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, 1)")
        .run(entryId, tid, teamId);
      sqlite
        .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, 12, 2)")
        .run(awayEntryId, tid);
      sqlite
        .prepare(
          "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (?, ?, 1, 1, ?, ?, 1, 0, 'finished', ?)"
        )
        .run(matchId, stageId, entryId, awayEntryId, ISO);
    }
    const team10Ids = Array.from({ length: 21 }, (_, i) => 900 + i);
    for (const id of team10Ids) insertPlayer(sqlite, { id, teamId: 10, name: `旧名${id}`, number: "9" });
    insertPlayer(sqlite, { id: 921, teamId: 11, name: "旧名921", number: "9" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/squads")) {
          return new Response(
            JSON.stringify({
              squads: [
                {
                  clubId: 10,
                  clubName: "甲队",
                  players: team10Ids.map((fcId) => ({ fcId, name: `新名${fcId}`, number: "9" })),
                },
                {
                  clubId: 11,
                  clubName: "乙队",
                  players: [{ fcId: 921, name: "新名921", number: "9" }],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })
    );
    const env = { ...routeEnv(db), CLUB_API_BASE: "https://club.example.com" };
    const compute = stubCompute(env);
    const out = await runRosterSync(env as Bindings);
    expect(out.ok).toBe(true);
    expect(out.summary?.renamed).toBe(22);
    expect(out.summary?.renamedSample).toHaveLength(20);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&tid=7", "rebuild=feed&tid=8"]);
    expect(compute.idFromName).not.toHaveBeenCalled();
  });
});

describe("feed triggers: admin repair endpoint", () => {
  it("有权限时入队 rebuild=feed&force=1 并把 seed_attempts 重置为 1；不调用 DO", async () => {
    const { sqlite, db } = createTestDb();
    seedUserAndTeams(sqlite);
    sqlite
      .prepare(
        "INSERT INTO feed_meta (key, value) VALUES ('seeded','1'),('seed_attempts','3'),('seed_last_attempt_at',?)"
      )
      .run(ISO);
    const env = routeEnv(db);
    const compute = stubCompute(env);
    const res = await post(env, "/api/admin/feed/rebuild", {});
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, queued: true });
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed&force=1"]);
    expect(
      sqlGet<{ value: string }>(sqlite, "SELECT value FROM feed_meta WHERE key = 'seed_attempts'")!.value
    ).toBe("1");
    expect(compute.idFromName).not.toHaveBeenCalled();
  });

  it("无 COMPUTE 时返回 202 queued:false", async () => {
    const { sqlite, db } = createTestDb();
    seedUserAndTeams(sqlite);
    const env = routeEnv(db, { compute: false });
    const res = await post(env, "/api/admin/feed/rebuild", {});
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, queued: false });
    expect(feedPayloads(sqlite)).toEqual([]);
  });

  it("无权限 / 未改密按既有 admin 中间件拒绝，不入队", async () => {
    const { sqlite, db } = createTestDb();
    seedUserAndTeams(sqlite);
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (2, '教练', '', 'x', 'coach', 0, 0)"
      )
      .run();
    const env = routeEnv(db);
    env.KV = createTestKV(
      new Map([
        ["sess:tok-admin", JSON.stringify({ userId: 1 })],
        ["sess:tok-user", JSON.stringify({ userId: 2 })],
      ])
    ) as unknown as KVNamespace;
    const res1 = await app.request(
      "/api/admin/feed/rebuild",
      {
        method: "POST",
        headers: { Cookie: "whl_session=tok-user", "Content-Type": "application/json" },
        body: "{}",
      },
      env
    );
    expect(res1.status).toBe(403);
    expect(feedPayloads(sqlite)).toEqual([]);

    sqlite.prepare("UPDATE user SET must_change_pw = 1 WHERE id = 1").run();
    const res2 = await post(env, "/api/admin/feed/rebuild", {});
    expect(res2.status).toBe(403);
    expect(feedPayloads(sqlite)).toEqual([]);
  });
});

describe("feed triggers: 5-minute cron maintenance", () => {
  it("未 seeded 入队 full；seeded 且 feed/0 可用且周报最新不入队、不跑 builder", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    seedUserAndTeams(sqlite);
    const db = createTestD1(sqlite);
    feedSpy.buildTournamentFeedItems.mockClear();
    const env: Env = {
      DB: db,
      COMPUTE: {
        idFromName: vi.fn(() => {
          throw new Error("cron must not call DO");
        }),
      },
      JOB_RUNNER: {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async () => new Response("ok"),
        }),
      },
    };
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} };

    (app as unknown as { scheduled: (e: unknown, env: unknown, ctx: unknown) => void }).scheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now() },
      env,
      ctx
    );
    await Promise.all(waits);
    expect(feedPayloads(sqlite)).toEqual(["rebuild=feed"]);
    clearJobs(sqlite);

    sqlite
      .prepare(
        "INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', '{\"items\":[]}')"
      )
      .run();
    sqlite
      .prepare("INSERT INTO feed_meta (key, value) VALUES ('seeded','1'), ('weekly_week', ?)")
      .run(shanghaiMonday(new Date()));
    waits.length = 0;
    feedSpy.buildTournamentFeedItems.mockClear();
    (app as unknown as { scheduled: (e: unknown, env: unknown, ctx: unknown) => void }).scheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now() },
      env,
      ctx
    );
    await Promise.all(waits);
    expect(feedPayloads(sqlite)).toEqual([]);
    expect(feedSpy.buildTournamentFeedItems).not.toHaveBeenCalled();
  });
});
