// 读模型触发点（plan 2026-12-07 Task 4）：终场报分与「已完赛场」的事件补录/修正。
// 约束只有一条：请求路径只写一行 pending background_job，绝不调用 ComputeDO、
// 也不为读模型挂 waitUntil——重建由 JobRunnerDO 的 alarm 消费（Free CPU 预算）。
// 终场仍有缓存 purge 的 waitUntil（out of scope），所以 finish 用例不断言 waitUntil 未被调用，
// 只断言 DO 没被调用；读模型/伤停入队由后台 cron phase 完成，用例先 drain 再断言队列。
import { afterEach, describe, it, expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import { processBackgroundJobs } from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import { applyMigrations, createTestD1, createTestKV, insertPlayer, sqlAll, sqlGet } from "./d1";
import { drainFinish } from "./finishDrain";
import { fullEnv as fullSeasonEnv, routeEnvOf } from "./kickoff-season.fixtures";

// 并行全量运行时这组重 SQLite fixture/多请求测试会超过默认 5s；仅本文件放宽，非逻辑挂死。
vi.setConfig({ testTimeout: 20_000 });

type Env = Record<string, unknown>;

// T6b1：赛程写路径不再请求内重算/直接入队读模型，统一入队 injury-recalc scan；
// 读模型由 scan 落库（终态或空 scope）时入队，下面的用例只钉住请求路径的入队形态。
const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };

// 赛事 7：循环赛阶段 70（含一场轮空、一场对阵未定）+ 淘汰赛阶段 72（两场首轮 + 决赛壳场）
// 与 tests/scoring.finish.routes.test.ts 的 fixture 同源：这里的触发点走的是同一批路由。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);

  const iso = "2026-01-01T00:00:00Z";
  for (const [id, name] of [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  const s = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, 7, ?, ?, ?)"
  );
  s.run(70, "round_robin", 1, "循环赛");
  s.run(72, "elim", 2, "淘汰赛");

  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 7, ?, ?, NULL)"
  );
  e.run(500, 10, 1);
  e.run(501, 11, 2);
  e.run(502, 12, 3);
  e.run(503, 13, 4);

  const m = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, '')`
  );
  m.run(800, 70, 1, 1, 500, 501, "pending", null, null);
  m.run(801, 70, 1, 2, 502, 503, "pending", null, null);
  m.run(802, 70, 2, 1, 500, null, "pending", 500, "轮空");
  m.run(803, 70, 2, 2, null, null, "pending", null, null);
  m.run(810, 72, 1, 1, 500, 501, "pending", null, null);
  m.run(811, 72, 1, 2, 502, 503, "pending", null, null);
  m.run(812, 72, 2, 1, null, null, "pending", null, null);

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

function addPlayers(sqlite: DatabaseSync) {
  insertPlayer(sqlite, { id: 1, teamId: 10, name: "甲射手", number: "9" });
  insertPlayer(sqlite, { id: 2, teamId: 10, name: "甲助攻", number: "7" });
  insertPlayer(sqlite, { id: 3, teamId: 11, name: "乙球员", number: "4" });
}

// 有 COMPUTE 才会入队（enqueueReadModelRebuild 的开关），但任何 DO 调用都立刻炸：
// 请求路径碰 DO 会变成 500，用例直接红。断言里再看一眼 idFromName 没被调用。
function stubCompute(env: Env) {
  const idFromName = vi.fn((_name: string) => {
    throw new Error("request path must not call DO");
  });
  env.COMPUTE = { idFromName } as never;
  return { idFromName };
}

type JobRow = { kind: string; payload: string; status: string };
const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

// T6b1：赛程写路径不再直接入队读模型，只入队一条 injury-recalc scan；
// 读模型由 scan 落库（终态或空 scope）时入队。这里只取 scan 行做断言。
const injuryScans = (sqlite: DatabaseSync): Array<Record<string, unknown>> =>
  jobs(sqlite)
    .filter((j) => j.kind === "injury-recalc")
    .map((j) => JSON.parse(j.payload) as Record<string, unknown>)
    .filter((p) => p.phase === "scan");

const stageScan = (
  stageId: number,
  trigger: string,
  readModelQueries: string[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  phase: "scan",
  scope: "stage",
  scopeKey: String(stageId),
  generation: 0,
  trigger,
  actorUserId: 1,
  ...extra,
  stageId,
  readModelQueries,
});

// 赛程任务已改为入队，测试里手动驱动一遍 JobRunnerDO 的 handler map 到终态。
const runQueue = (env: Env) =>
  processBackgroundJobs(env.DB as unknown as D1Database, createJobHandlers(env as unknown as Bindings));
const clearJobs = (sqlite: DatabaseSync) => sqlite.prepare("DELETE FROM background_job").run();

const execCtx = () => ({ waitUntil: vi.fn(), passThroughOnException: () => {} });

const request = (
  env: Env,
  path: string,
  init: RequestInit,
  ctx?: ReturnType<typeof execCtx>,
): Promise<Response> => (ctx ? app.request(path, init, env, ctx as never) : app.request(path, init, env));

const post = (env: Env, path: string, body: unknown, ctx?: ReturnType<typeof execCtx>) =>
  request(env, path, { method: "POST", headers: AUTH, body: JSON.stringify(body) }, ctx);

const finish = (env: Env, matchId: number, body: Record<string, unknown> = {}) =>
  post(env, `/api/admin/matches/${matchId}/finish`, body);
// 202 受理后把后台阶段跑完：读模型/伤停入队发生在 cron phase
const finishAndDrain = async (env: Env, matchId: number, body: Record<string, unknown> = {}) => {
  const res = await finish(env, matchId, body);
  if (res.status === 202) await drainFinish(env, matchId);
  return res;
};
const start = (env: Env, matchId: number, ctx?: ReturnType<typeof execCtx>) =>
  post(env, `/api/admin/matches/${matchId}/start`, {}, ctx);

const eventUrl = (matchId: number) => `/api/admin/matches/${matchId}/events`;
const postEvent = (env: Env, matchId: number, body: Record<string, unknown>, ctx?: ReturnType<typeof execCtx>) =>
  post(env, eventUrl(matchId), body, ctx);
const putEvent = (
  env: Env,
  matchId: number,
  eventId: number,
  body: Record<string, unknown>,
  ctx?: ReturnType<typeof execCtx>,
) =>
  request(
    env,
    `${eventUrl(matchId)}/${eventId}`,
    { method: "PUT", headers: AUTH, body: JSON.stringify(body) },
    ctx,
  );
const delEvent = (env: Env, matchId: number, eventId: number, ctx?: ReturnType<typeof execCtx>) =>
  request(env, `${eventUrl(matchId)}/${eventId}`, { method: "DELETE", headers: AUTH }, ctx);

// 终场后的事件已经存在于库里（补录/修正的对象）：直接落一行，不经过 POST（POST 会顺带入队）
function insertFinishedEvent(sqlite: DatabaseSync): number {
  sqlite
    .prepare(
      "INSERT INTO match_event (match_id, entry_id, player_id, type, minute, created_by) VALUES (?, ?, ?, ?, ?, 1)"
    )
    .run(800, 500, 1, "goal", 12);
  return sqlGet<{ id: number }>(sqlite, "SELECT id FROM match_event WHERE match_id = 800")!.id;
}

// 已完赛场上补一条伤病事件：登记路由只认已存在的事件，事件本身不经过 scoring POST
// （POST 会顺带入队 toplists/stats/report，干扰断言）。
function insertInjuryEvent(sqlite: DatabaseSync): number {
  sqlite
    .prepare(
      "INSERT INTO match_event (match_id, entry_id, player_id, type, minute, created_by) VALUES (800, 500, 1, 'injury_minor', 30, 1)"
    )
    .run();
  return sqlGet<{ id: number }>(sqlite, "SELECT MAX(id) AS id FROM match_event")!.id;
}

// 入队失败环境：只有 background_job 的 prepare 抛错，比分/事件/审计等其它语句照常执行。
// 用来证明 best-effort 语义：读模型入队失败不能把已经成功的写入变成 500。
function failingEnqueueEnv(env: Env): Env {
  const base = env.DB as unknown as Record<string, unknown>;
  const prepare = base.prepare as (sql: string) => unknown;
  return {
    ...env,
    DB: {
      ...base,
      prepare(sql: string) {
        if (sql.includes("background_job")) throw new Error("模拟入队失败");
        return prepare(sql);
      },
    } as unknown as D1Database,
  };
}

// 赛事 8：draft 状态的独立小赛事。报名只在 draft/registering 可改，赛程生成也要求
// 阶段尚未开打——这些触发点借用不了 running 的 7 号赛事，所以单独建一套。
function seedTournament8(sqlite: DatabaseSync, opts: { loops?: 2 } = {}) {
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (8, 1, '杯赛', 'round_robin', 'draft', 1, ?)"
    )
    .run(iso);
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (80, 8, 'round_robin', 1, '循环赛', ?)"
    )
    .run(JSON.stringify(opts.loops === 2 ? { loops: 2 } : {}));
  sqlite
    .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (14, 1, '戊队', ?)")
    .run(iso);
  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 8, ?, ?, NULL)"
  );
  e.run(600, 10, 1);
  e.run(601, 11, 2);
  e.run(602, 12, 3);
  e.run(603, 13, 4);
}

// 小组赛生成分支：把 80 号阶段改成 group 并抽好 A/B 两组（每组 2 队）。
// 该分支与单循环分支各自入队，两边都要有「先重算、再入队」的顺序证据。
function seedGroupStage8(sqlite: DatabaseSync) {
  sqlite.prepare("UPDATE stage SET kind = 'group' WHERE id = 80").run();
  const g = sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (?, 80, ?, ?)');
  g.run(900, "A", 1);
  g.run(901, "B", 2);
  const e = sqlite.prepare("UPDATE entry SET group_id = ? WHERE id = ?");
  e.run(900, 600);
  e.run(900, 601);
  e.run(901, 602);
  e.run(901, 603);
}

describe("读模型触发：终场报分", () => {
  it("终场 202 入队 finish 任务，drain 后 cron phase 入队伤停 scan + 读模型，请求路径不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    const compute = stubCompute(env);

    const res = await finishAndDrain(env, 800, { scoreHome: 2, scoreAway: 1 });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      ok: true,
      accepted: true,
      finish: { stageId: 70, generation: 1, status: "pending", phase: "standings", winner: 500 },
    });

    expect(compute.idFromName).not.toHaveBeenCalled();
    const rows = jobs(sqlite);
    // 请求批次只排一条 finish 任务；读模型在 cron phase 才入队
    expect(rows.filter((j) => j.kind === "finish").map((j) => j.payload)).toContain("70:1:standings");
    const scans = rows.filter((j) => j.kind === "injury-recalc");
    expect(scans).toHaveLength(1);
    expect(JSON.parse(scans[0].payload)).toEqual({
      phase: "scan",
      scope: "tournament",
      generation: 1,
      trigger: "finish",
      actorUserId: 1,
      injuryIds: [],
      stageId: 70,
      tournamentId: 7,
      readModelQueries: ["rebuild=toplists&tid=7"],
    });
    expect(rows.filter((j) => j.kind === "read-model").map((j) => j.payload)).toEqual([
      "rebuild=standings,stats&tid=7",
      "rebuild=feed&tid=7",
    ]);
  });

  it("202 只受理不入队读模型：drain 到 cron phase 才入队", async () => {
    const { env, sqlite } = freshEnv();
    stubCompute(env);

    const res = await finish(env, 800, { scoreHome: 2, scoreAway: 0 });
    expect(res.status).toBe(202);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([]);
    expect(jobs(sqlite).filter((j) => j.kind === "injury-recalc")).toEqual([]);

    await drainFinish(env, 800);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model").map((j) => j.payload)).toEqual([
      "rebuild=standings,stats&tid=7",
      "rebuild=feed&tid=7",
    ]);
    expect(jobs(sqlite).filter((j) => j.kind === "injury-recalc")).toHaveLength(1);
  });

  it("终场入队与比分同批：入队语句失败 → 终场整体失败，不留半截", async () => {
    const { env, sqlite } = freshEnv();
    stubCompute(env);

    const res = await finish(failingEnqueueEnv(env), 800, { scoreHome: 2, scoreAway: 1 });
    expect(res.status).toBe(500);
    // 不会出现「比分已落库但没人结算」：整批回滚，比赛仍是 pending
    expect(
      sqlGet<{ status: string; score_home: number | null; score_away: number | null }>(
        sqlite,
        "SELECT status, score_home, score_away FROM match WHERE id = 800",
      ),
    ).toEqual({ status: "pending", score_home: null, score_away: null });
    expect(jobs(sqlite)).toEqual([]);
  });
});

describe("读模型触发：开赛", () => {
  it("开赛 POST 成功入队 rebuild=matches&tid=7 与 feed 分段重建，请求路径不调用 DO/waitUntil", async () => {
    const { env, sqlite } = freshEnv();
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await start(env, 800, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });
});

describe("读模型触发：已完赛场事件修正", () => {
  it("POST 补录事件入队 toplists/stats/report，且不挂 waitUntil", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    const compute = stubCompute(env);
    await finishAndDrain(env, 800, { scoreHome: 2, scoreAway: 1 });
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, minute: 50 }, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists,stats,report,standings&tid=7&mid=800", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("入队失败不影响完赛场事件写入：仍 200、无 job、console.error 两次", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    stubCompute(env);
    await finishAndDrain(env, 800, { scoreHome: 2, scoreAway: 1 });
    clearJobs(sqlite);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await postEvent(failingEnqueueEnv(env), 800, {
        type: "goal",
        entryId: 500,
        playerId: 1,
        minute: 50,
      });
      expect(res.status).toBe(200);
      expect(jobs(sqlite)).toEqual([]);
      // 事件本身照常落库：只有读模型入队失败
      expect(
        sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match_event WHERE match_id = 800")!.n,
      ).toBe(1);
      expect(errSpy).toHaveBeenCalledTimes(2);
      expect(errSpy).toHaveBeenCalledWith("read-model enqueue failed:", "模拟入队失败");
      expect(errSpy).toHaveBeenCalledWith("feed enqueue failed:", "模拟入队失败");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("PUT 修正事件入队 toplists/stats/report", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    const compute = stubCompute(env);
    await finishAndDrain(env, 800, { scoreHome: 2, scoreAway: 1 });
    const eventId = insertFinishedEvent(sqlite);
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await putEvent(env, 800, eventId, { type: "goal", entryId: 500, playerId: 1, minute: 30 }, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists,stats,report,standings&tid=7&mid=800", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("DELETE 误录事件入队 toplists/stats/report", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    const compute = stubCompute(env);
    await finishAndDrain(env, 800, { scoreHome: 2, scoreAway: 1 });
    const eventId = insertFinishedEvent(sqlite);
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await delEvent(env, 800, eventId, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists,stats,report,standings&tid=7&mid=800", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("live 场录事件 POST/PUT/DELETE 同时入队 matches 与 feed 分段重建（不调用 DO/waitUntil）", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    const compute = stubCompute(env);
    sqlite.prepare("UPDATE match SET status = 'live' WHERE id = 800").run();

    const postCtx = execCtx();
    const postRes = await postEvent(
      env,
      800,
      { type: "goal", entryId: 500, playerId: 1, minute: 10 },
      postCtx,
    );
    expect(postRes.status).toBe(200);
    expect(postCtx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
    const eventId = sqlGet<{ id: number }>(sqlite, "SELECT id FROM match_event WHERE match_id = 800")!.id;
    clearJobs(sqlite);

    const putCtx = execCtx();
    const putRes = await putEvent(
      env,
      800,
      eventId,
      { type: "goal", entryId: 500, playerId: 1, minute: 30 },
      putCtx,
    );
    expect(putRes.status).toBe(200);
    expect(putCtx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
    clearJobs(sqlite);

    const delCtx = execCtx();
    const delRes = await delEvent(env, 800, eventId, delCtx);
    expect(delRes.status).toBe(200);
    expect(delCtx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("pending 场录事件被拒（400），不入队", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    const compute = stubCompute(env);

    const res = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1 });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("比赛还没开打，开赛后才能录事件");
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });
});

describe("读模型触发：伤病/名单/球队", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 伤病变更只影响 toplists（伤病状态会进球员榜单的展示口径），
  // 且只有挂靠的比赛已完赛才入队——live/pending 的伤停不进读模型。
  const injurySetup = async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    const compute = stubCompute(env);
    await finishAndDrain(env, 800, { scoreHome: 2, scoreAway: 1 });
    const eventId = insertInjuryEvent(sqlite);
    return { env, sqlite, compute, eventId };
  };

  const createInjury = async (env: Env, eventId: number): Promise<void> => {
    const res = await post(env, "/api/admin/injuries", { eventId });
    expect(res.status).toBe(200);
  };

  it("伤病登记 POST 入队 rebuild=toplists&tid=7，请求路径不调用 DO/waitUntil", async () => {
    const { env, sqlite, compute, eventId } = await injurySetup();
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await post(env, "/api/admin/injuries", { eventId }, ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("伤病 DELETE 先解析再删除，成功入队 rebuild=toplists&tid=7", async () => {
    const { env, sqlite, compute, eventId } = await injurySetup();
    await createInjury(env, eventId);
    const injuryId = sqlGet<{ id: number }>(sqlite, "SELECT id FROM injury WHERE event_id = ?", eventId)!.id;
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await request(env, `/api/admin/injuries/${injuryId}`, { method: "DELETE", headers: AUTH }, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
    expect(sqlGet(sqlite, "SELECT id FROM injury WHERE id = ?", injuryId)).toBeUndefined();
  });

  it("伤愈 heal 成功入队 rebuild=toplists&tid=7", async () => {
    const { env, sqlite, compute, eventId } = await injurySetup();
    await createInjury(env, eventId);
    const injuryId = sqlGet<{ id: number }>(sqlite, "SELECT id FROM injury WHERE event_id = ?", eventId)!.id;
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await post(env, `/api/admin/injuries/${injuryId}/heal`, {}, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists&tid=7", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("名单同步成功入队球员维度伤停扫描，不再直接入队 read-model", async () => {
    const { env, sqlite } = freshEnv();
    const compute = stubCompute(env);
    env.CLUB_API_BASE = "https://club.example.com";
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            squads: [
              { clubId: 10, clubName: "甲队", players: [{ fcId: 239085, name: "哈兰德", number: "9" }] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const ctx = execCtx();
    const res = await request(env, "/api/admin/sync-rosters", { method: "POST", headers: AUTH }, ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    const player = sqlGet<{ id: number }>(sqlite, "SELECT id FROM player WHERE name = '哈兰德'")!;
    const rows = jobs(sqlite);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("injury-recalc");
    expect(JSON.parse(rows[0].payload)).toEqual({
      phase: "scan",
      scope: "players",
      generation: 0,
      trigger: "player_transfer",
      actorUserId: 1,
      playerIds: [player.id],
      readModelQueries: ["rebuild=active&kinds=toplists,stats"],
    });
  });

  it("球队改名 PATCH 成功入队 rebuild=active&kinds=standings,toplists,stats", async () => {
    const { env, sqlite } = freshEnv();
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/teams/10",
      { method: "PATCH", headers: AUTH, body: JSON.stringify({ name: "甲队改名" }) },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(sqlGet<{ name: string }>(sqlite, "SELECT name FROM team WHERE id = 10")).toEqual({
      name: "甲队改名",
    });
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=active&kinds=standings,toplists,stats", status: "pending" },
    ]);
  });

  it("已归档（已完赛）赛事球队改名入队 active 与 rebuild=matches&tid=8（7 号 running 赛事不重复入队）", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    sqlite.prepare("UPDATE tournament SET status = 'archived' WHERE id = 8").run();
    const compute = stubCompute(env);
    clearJobs(sqlite);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/teams/10",
      { method: "PATCH", headers: AUTH, body: JSON.stringify({ name: "甲队新名" }) },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=active&kinds=standings,toplists,stats", status: "pending" },
      { kind: "read-model", payload: "rebuild=matches&tid=8", status: "pending" },
    ]);
  });

  it("入队失败不影响球队改名：仍 200、无 job、console.error 一次", async () => {
    const { env, sqlite } = freshEnv();
    stubCompute(env);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await request(failingEnqueueEnv(env), "/api/admin/teams/10", {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({ name: "甲队改名" }),
      });
      expect(res.status).toBe(200);
      // 改名本身照常落库：只有读模型入队失败
      expect(sqlGet<{ name: string }>(sqlite, "SELECT name FROM team WHERE id = 10")).toEqual({
        name: "甲队改名",
      });
      expect(jobs(sqlite)).toEqual([]);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith("read-model enqueue failed:", "模拟入队失败");
    } finally {
      errSpy.mockRestore();
    }
  });
});

// Task 5b：赛事/报名/赛程写入成功后排一行重建——请求路径不碰 DO，失败只记日志。
describe("读模型触发：赛事/报名/赛程", () => {
  it("手动重算积分榜成功入队 rebuild=all&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await post(env, "/api/admin/tournaments/8/rebuild-standings", {}, ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=all&tid=8", status: "pending" },
    ]);
  });

  it("赛事改名 PATCH 入队 feed 分段重建（读模型 body 不嵌赛事名）", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/8",
      { method: "PATCH", headers: AUTH, body: JSON.stringify({ name: "杯赛改名" }) },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(sqlGet<{ name: string }>(sqlite, "SELECT name FROM tournament WHERE id = 8")).toEqual({
      name: "杯赛改名",
    });
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("同分规则 PATCH 入队 rebuild=standings&tid=8（影响积分榜排序）", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/8",
      { method: "PATCH", headers: AUTH, body: JSON.stringify({ tiebreakers: ["h2h", "gd"] }) },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(
      JSON.parse(
        sqlGet<{ config_json: string }>(sqlite, "SELECT config_json FROM tournament WHERE id = 8")!
          .config_json,
      ),
    ).toMatchObject({ tiebreakers: ["h2h", "gd"] });
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=standings&tid=8", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("排名段标记 PATCH 入队 rebuild=standings&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/8",
      {
        method: "PATCH",
        headers: AUTH,
        body: JSON.stringify({
          rankZones: {
            style: "strip",
            zones: [
              { id: "a", name: "升级区", from: 1, to: 2, color: "#16a34a", scope: { kind: "all" } },
            ],
          },
        }),
      },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=standings&tid=8", status: "pending" },
    ]);
  });

  it("非法排名段标记 PATCH 返回 400，不入队", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const res = await request(env, "/api/admin/tournaments/8", {
      method: "PATCH",
      headers: AUTH,
      body: JSON.stringify({ rankZones: { style: "strip", zones: [{ name: "", from: 1, to: 2 }] } }),
    });
    expect(res.status).toBe(400);
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });

  it("停赛参数 PUT 入队 rebuild=toplists&tid=8（toplists 嵌 suspended）", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/8/suspensions",
      {
        method: "PUT",
        headers: AUTH,
        body: JSON.stringify({ redBan: 2, red2yBan: 1, yellowThreshold: 3 }),
      },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists&tid=8", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("重置黄牌 POST 入队 rebuild=toplists&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await post(env, "/api/admin/tournaments/8/suspensions/reset-yellows", {}, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists&tid=8", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("单场落场入队 matches scan，并直接入队 feed 分段重建、不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await post(
      env,
      "/api/admin/tournaments/8/stages/80/matches",
      { round: 1, homeEntryId: 600, awayEntryId: 601 },
      ctx,
    );
    expect(res.status).toBe(201);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(injuryScans(sqlite)).toEqual([
      expect.objectContaining({
        phase: "scan",
        scope: "matches",
        trigger: "schedule_add",
        actorUserId: 1,
        stageId: 80,
        matchIds: [expect.any(Number)],
        readModelQueries: ["rebuild=toplists&tid=8"],
      }),
    ]);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("批量落场入队 stage scan（schedule_bulk），并直接入队 feed 分段重建", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await post(
      env,
      "/api/admin/tournaments/8/stages/80/matches/bulk",
      {
        round: 1,
        pairs: [
          { homeEntryId: 600, awayEntryId: 601 },
          { homeEntryId: 602, awayEntryId: 603 },
        ],
      },
      ctx,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).created).toBe(2);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(injuryScans(sqlite)).toEqual([
      stageScan(80, "schedule_bulk", ["rebuild=toplists,stats&tid=8"]),
    ]);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("单场落场入队失败不影响落库：仍 201、无 job、console.warn 一次", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    stubCompute(env);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await post(failingEnqueueEnv(env), "/api/admin/tournaments/8/stages/80/matches", {
        round: 1,
        homeEntryId: 600,
        awayEntryId: 601,
      });
      expect(res.status).toBe(201);
      expect(jobs(sqlite)).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toBe("injury_schedule_scan_failed");
      // 场次本身照常落库：只有伤停入队失败
      expect(
        sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match WHERE stage_id = 80")!.n,
      ).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("不存在的赛事 PATCH 返回 404，不入队", async () => {
    const { env, sqlite } = freshEnv();
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/999",
      { method: "PATCH", headers: AUTH, body: JSON.stringify({ tiebreakers: ["gd"] }) },
      ctx,
    );
    expect(res.status).toBe(404);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });

  it("仅改 description 的 PATCH 不入队", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const res = await request(env, "/api/admin/tournaments/8", {
      method: "PATCH",
      headers: AUTH,
      body: JSON.stringify({ description: "说明" }),
    });
    expect(res.status).toBe(200);
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });

  it("新增报名成功入队 rebuild=toplists,stats&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await post(env, "/api/admin/tournaments/8/entries", { teamId: 14 }, ctx);
    expect(res.status).toBe(201);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists,stats&tid=8", status: "pending" },
    ]);
  });

  it("批量报名成功入队 rebuild=toplists,stats&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const res = await post(env, "/api/admin/tournaments/8/entries/bulk", { lines: ["700 己队"] });
    expect(res.status).toBe(201);
    expect((await res.json()).createdEntries).toBe(1);
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists,stats&tid=8", status: "pending" },
    ]);
  });

  it("移除报名成功入队 rebuild=toplists,stats&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/8/entries/600",
      { method: "DELETE", headers: AUTH },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=toplists,stats&tid=8", status: "pending" },
    ]);
  });

  it("单循环赛程生成入队 stage scan，请求路径不直接入队读模型", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    const compute = stubCompute(env);

    const res = await post(env, "/api/admin/tournaments/8/stages/80/generate", {});
    expect(res.status).toBe(200);
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(injuryScans(sqlite)).toEqual([
      stageScan(80, "schedule_generate", ["rebuild=toplists,stats&tid=8"]),
    ]);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("小组赛程生成：先入队 schedule 任务，消费后入队 stage scan", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    seedGroupStage8(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await post(env, "/api/admin/tournaments/8/stages/80/generate", {}, ctx);
    // P2-D2：请求路径只入队 schedule 任务，赛程由 JobRunnerDO 消费。
    expect(res.status).toBe(202);
    expect((await res.json()).status).toBe("pending");
    // 成功路径也必须不挂 waitUntil（Free 请求 CPU 只有 10ms）
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([{ kind: "schedule", payload: "1", status: "pending" }]);

    await runQueue(env);
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job")?.status).toBe("done");
    expect(compute.idFromName).not.toHaveBeenCalled();
    // 任务消费后只入队 scan；读模型由 scan 落库时入队
    expect(jobs(sqlite).map((j) => [j.kind, j.status])).toEqual([
      ["schedule", "done"],
      ["injury-recalc", "pending"],
      ["read-model", "pending"],
    ]);
    expect(injuryScans(sqlite)).toEqual([
      stageScan(80, "schedule_generate", ["rebuild=toplists,stats&tid=8"]),
    ]);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("双循环异步任务成功后入队 stage scan", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite, { loops: 2 });
    const compute = stubCompute(env);

    // P2-D2：请求路径只入队，赛程由 JobRunnerDO 消费后再入队 scan。
    const ctx = execCtx();
    const res = await post(env, "/api/admin/tournaments/8/stages/80/generate", { mode: "asymmetric" }, ctx);
    expect(res.status).toBe(202);
    expect((await res.json()).status).toBe("pending");
    // 成功路径也必须不挂 waitUntil（Free 请求 CPU 只有 10ms）
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([{ kind: "schedule", payload: "1", status: "pending" }]);

    await runQueue(env);
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job")?.status).toBe("done");
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite).map((j) => [j.kind, j.status])).toEqual([
      ["schedule", "done"],
      ["injury-recalc", "pending"],
      ["read-model", "pending"],
    ]);
    expect(injuryScans(sqlite)).toEqual([
      stageScan(80, "schedule_generate", ["rebuild=toplists,stats&tid=8"]),
    ]);
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
  });

  it("入队失败不影响手动重算：仍 200、无 job、console.error 一次", async () => {
    const { env, sqlite } = freshEnv();
    seedTournament8(sqlite);
    stubCompute(env);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await post(
        failingEnqueueEnv(env),
        "/api/admin/tournaments/8/rebuild-standings",
        {},
      );
      expect(res.status).toBe(200);
      expect((await res.json()).ok).toBe(true);
      expect(jobs(sqlite)).toEqual([]);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith("read-model enqueue failed:", "模拟入队失败");
    } finally {
      errSpy.mockRestore();
    }
  });
});

// 开球时刻链路：窗口/单场时刻一变，伤停窗口归属就重算，toplists 的 injured 随之变化。
// 夹具只给 7 号赛事的第 1 轮铺一条窗口（700），够窗口清空与单场改期两种落点。
function seedWindow7(sqlite: DatabaseSync) {
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)").run();
  sqlite
    .prepare(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (700, 1, 7, 'league', 1, NULL, 1, 1, 7)`
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (70, 1, 0, 700, 1)"
    )
    .run();
}

const patchKickoff = (
  env: Env,
  matchId: number,
  body: unknown,
  ctx?: ReturnType<typeof execCtx>,
) =>
  request(
    env,
    `/api/admin/tournaments/7/matches/${matchId}/kickoff`,
    { method: "PATCH", headers: AUTH, body: JSON.stringify(body) },
    ctx,
  );

describe("读模型触发：开球时刻变更", () => {
  it("窗口清空时刻只入队 matches scan（tid=7），请求路径不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    seedWindow7(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await request(
      env,
      "/api/admin/tournaments/7/windows/700/schedule",
      { method: "DELETE", headers: AUTH },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    const queued = jobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: "injury-recalc", status: "pending" });
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      phase: "scan",
      scope: "matches",
      generation: 0,
      trigger: "kickoff_clear",
      readModelQueries: ["rebuild=toplists,stats&tid=7"],
    });
  });

  it("单场改期只入队 matches scan（tid=7），请求路径不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    seedWindow7(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await patchKickoff(
      env,
      800,
      { week: 1, day: 1, time: "20:00", reason: "转播调整" },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    const queued = jobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe("injury-recalc");
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      scope: "matches",
      trigger: "kickoff_patch",
      matchIds: [800],
      readModelQueries: ["rebuild=toplists,stats&tid=7"],
    });
  });

  it("单场清空时刻只入队 matches scan（tid=7）", async () => {
    const { env, sqlite } = freshEnv();
    seedWindow7(sqlite);
    stubCompute(env);

    const ctx = execCtx();
    const res = await patchKickoff(env, 801, {}, ctx);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    const queued = jobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe("injury-recalc");
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      scope: "matches",
      trigger: "kickoff_clear",
      matchIds: [801],
      readModelQueries: ["rebuild=toplists,stats&tid=7"],
    });
  });

  it("单场改期参数非法 400，不入队", async () => {
    const { env, sqlite } = freshEnv();
    seedWindow7(sqlite);
    const compute = stubCompute(env);

    const ctx = execCtx();
    const res = await patchKickoff(env, 800, { week: 1, day: 1, time: "25:00" }, ctx);
    expect(res.status).toBe(400);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });

  it("单场改期入队失败不影响落库：仍 200、无 job、console.error 一次", async () => {
    const { env, sqlite } = freshEnv();
    seedWindow7(sqlite);
    stubCompute(env);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await patchKickoff(failingEnqueueEnv(env), 800, {
        week: 1,
        day: 1,
        time: "20:00",
        reason: "转播调整",
      });
      expect(res.status).toBe(200);
      expect(jobs(sqlite)).toEqual([]);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith("injury scan enqueue failed:", "模拟入队失败");
      // 场次时刻本身照常落库：只有 scan 入队失败
      expect(
        sqlGet<{ kickoff_time: string }>(sqlite, "SELECT kickoff_time FROM match WHERE id = 800")!
          .kickoff_time,
      ).toBe("20:00");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("赛季提交跨赛事时入队 active 读模型重建的 matches scan", async () => {
    // 赛季路由的 :id 是赛季 id，读模型的 tid 是赛事 id：多赛事不能拿赛季 id 当 tid。
    const { sqlite } = fullSeasonEnv();
    const env = routeEnvOf(sqlite);
    const compute = stubCompute(env);

    const previewRes = await post(env, "/api/admin/seasons/1/schedule/preview");
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      candidates: Array<{ key: string; hash: string }>;
    };
    const pick = preview.candidates[0];

    const ctx = execCtx();
    const res = await post(
      env,
      "/api/admin/seasons/1/schedule/commit",
      { key: pick.key, hash: pick.hash },
      ctx,
    );
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(compute.idFromName).not.toHaveBeenCalled();
    const queued = jobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe("injury-recalc");
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      scope: "matches",
      trigger: "season_commit",
      readModelQueries: ["rebuild=active&kinds=standings,toplists,stats"],
    });
  });
});
