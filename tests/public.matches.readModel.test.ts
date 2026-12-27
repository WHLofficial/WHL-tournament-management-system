// 公开赛程列表 /api/public/tournaments/:id/matches 改读 D1 读模型（单行直出）。
// 口径（2026-12 读模型扩展 Task 4）：
//   1) 命中 public_read_model(kind='matches', model_key='8|s=80|r=1') → 200 body 原样，
//      x-read-model=d1、cache-control=no-store，不调用 DO、不入队；
//   2) 有 COMPUTE 且合法查询未命中 → 503 + retry-after=10，只入队一行
//      read-model rebuild=matches&tid=8，请求路径不碰 DO；
//   3) 过滤条件不在 meta 内（不存在的 stage/round）→ 200 {matches:[]}，不入队；
//   4) meta 缺失（或 JSON 损坏）按 miss 处理 → 503 + 入队；
//   5) 无 COMPUTE（测试/本地）→ live 回退（800/801 与 800 的 3 个事件），no-store、不产生 503/job。
import { describe, it, expect } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { freshEnv } from "./readModelFixtures";
import { sqlAll } from "./d1";

type Env = { DB: D1Database; COMPUTE?: unknown; [key: string]: unknown };
type JobRow = { kind: string; payload: string; status: string };

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
const get = (env: Env, path: string) => app.request(path, {}, env as never, execCtx);

// 请求路径只要碰 DO 就抛错：命中/未命中两条路径都必须不调用它。
const computeThatMustNotBeCalled = {
  idFromName: () => {
    throw new Error("不应调用 DO");
  },
} as never;

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

const insertReadModel = (sqlite: DatabaseSync, kind: string, key: string, body: string) =>
  sqlite
    .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES (?, ?, ?)")
    .run(kind, key, body);

// 夹具（赛事 8、阶段 80、round 1）的赛程元信息：只有 stage 80 的 round 1。
const META = JSON.stringify({ stages: [80], rounds: [1], stageRounds: [[80, 1]] });

describe("公开赛程 /matches 读模型直出", () => {
  it("命中：body 原样返回，x-read-model=d1、no-store，不调用 DO、不入队", async () => {
    const { env, sqlite } = freshEnv();
    const body = JSON.stringify({ matches: [{ id: 999 }] });
    insertReadModel(sqlite, "matches", "8|s=80|r=1", body);
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/8/matches?stageId=80&round=1");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(body);
    expect(jobs(sqlite)).toEqual([]);
  });

  it("合法查询未命中：503 + retry-after=10，只入队一行 rebuild=matches&tid=8", async () => {
    const { env, sqlite } = freshEnv();
    insertReadModel(sqlite, "matches", "8|__meta", META);
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/8/matches?stageId=80&round=1");

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=8", status: "pending" },
    ]);
  });

  it("非法查询（stage/round 不在 meta 内）：200 {matches:[]}，不入队", async () => {
    const { env, sqlite } = freshEnv();
    insertReadModel(sqlite, "matches", "8|__meta", META);
    env.COMPUTE = computeThatMustNotBeCalled;

    for (const q of ["stageId=999", "round=9"]) {
      const res = await get(env, `/api/public/tournaments/8/matches?${q}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ matches: [] });
    }
    expect(jobs(sqlite)).toEqual([]);
  });

  it("meta 缺失按 miss 处理：503 + 入队，不调用 DO", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/8/matches?stageId=80");

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=8", status: "pending" },
    ]);
  });

  it("meta 损坏（非法 JSON）同样按缺失处理：503 + 入队", async () => {
    const { env, sqlite } = freshEnv();
    insertReadModel(sqlite, "matches", "8|__meta", "{ 不是 JSON");
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/8/matches?stageId=80");

    expect(res.status).toBe(503);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=matches&tid=8", status: "pending" },
    ]);
  });

  it("无 COMPUTE：live 回退返回 800/801 与 800 的 3 个事件，不产生 503/入队", async () => {
    const { env, sqlite } = freshEnv();

    const res = await get(env, "/api/public/tournaments/8/matches?stageId=80&round=1");

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-read-model")).toBeNull();
    const body = (await res.json()) as { matches: { id: number; events: unknown[] }[] };
    expect(body.matches.map((m) => m.id)).toEqual([800, 801]);
    expect(body.matches.find((m) => m.id === 800)!.events).toHaveLength(3);
    expect(jobs(sqlite)).toEqual([]);
  });

  it("赛事不可见：404 文案不变且不入队", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/tournaments/999/matches");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "赛事不存在或未发布" });
    expect(jobs(sqlite)).toEqual([]);
  });
});
