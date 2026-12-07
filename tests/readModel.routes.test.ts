// 公开读路由统一走 D1 读模型：/toplists、/stats、/matches/:mid/report。
// 口径（2026-12 读模型扩展）：
//   1) 命中 public_read_model → 200，body 原样，cache-control=no-store，x-read-model=d1；
//   2) 未命中且有 COMPUTE → 只写一行 pending background_job，503 + retry-after=10；
//      请求路径绝不调用 DO（这里让 idFromName 直接抛错来钉住）。
//   3) report 只对完赛场可读：不存在/未完赛 404，且不入队。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, sqlAll } from "./d1";

type Env = Record<string, unknown>;
type JobRow = { kind: string; payload: string; status: string };

// 与 tests/standings.rebuild.test.ts 同款最小夹具：赛事 8、阶段 80、报名 600–605、球队 10–15。
// 额外只造一场完赛比赛 800，供战报路由使用。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);

  const iso = "2026-02-01T00:00:00Z";
  const teams: [number, string][] = [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
    [14, "戊队"],
    [15, "己队"],
  ];
  for (const [id, name] of teams) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
    )
    .run(8, "联赛", "round_robin", iso);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)")
    .run(80, 8, "round_robin", 1, "循环赛");
  const e = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)");
  let seed = 1;
  for (const teamId of [10, 11, 12, 13, 14, 15]) e.run(599 + seed, 8, teamId, seed++, null);

  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
       VALUES (800, 80, 1, 1, NULL, 600, 601, 'finished', 600, NULL, '')`
    )
    .run();

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-super", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
const get = (env: Env, path: string) => app.request(path, {}, env, execCtx);

// 请求路径只要碰 DO 就抛错：命中/未命中两条路径都必须不调用它。
const computeThatMustNotBeCalled = { idFromName: () => { throw new Error("不应调用 DO"); } } as never;

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

describe("公开读模型路由：/toplists 与 /stats", () => {
  it("/toplists 命中 D1 读模型时原样返回且不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    const body = JSON.stringify({ players: [], teams: [], scorers: [], assists: [] });
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('toplists', '8', ?)")
      .run(body);
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/8/toplists");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(body);
    expect(jobs(sqlite)).toEqual([]);
  });

  it("/stats 未命中时 503 + retry-after=10，且只入队一行 stats 重建", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/8/stats");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=stats&tid=8", status: "pending" },
    ]);
  });
});

describe("公开读模型路由：/matches/:mid/report", () => {
  it("命中 D1 读模型时返回 {report} 包壳且不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('report', '800', ?)")
      .run(JSON.stringify({ report: { matchId: 800 } }));
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/matches/800/report");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()) as { report: { matchId: number } }).toMatchObject({
      report: { matchId: 800 },
    });
  });

  it("不存在的场次 404 且不入队（只有完赛场才成文）", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/matches/999/report");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: "not_found",
      message: "该比赛暂无战报（仅完赛场自动成文）",
    });
    expect(jobs(sqlite)).toEqual([]);
  });
});
