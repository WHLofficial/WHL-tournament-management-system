// 赛事生命周期对读模型的维护（plan 2026-12-07 Task 6）：
//   1) 发布/回退/归档不再直调 DO 预热，只写一行 pending background_job；
//   2) 回退 draft 与删除赛事必须先清该赛事的读模型行——清行失败就 500 且状态不动，
//      不能留下「状态已变、读模型还是旧的」；
//   3) 整点 cron 只入队 cron-hourly；cron-hourly 协调器只入队 6 条 cron-task，
//      sweep 入队在 freeze 的 finally 里，read-model 由 scan/chunk 的 terminal state 负责
//      （*/5 档自举执行器并入队全局 feed 重建）。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";

type Env = Record<string, unknown>;
type JobRow = { kind: string; payload: string; status: string };

// 赛事 8 = draft（发布/回退/删除的起点），赛事 9 = registering（对照组：别的赛事不能受波及）。
// 两个赛事各 seed 三行读模型（standings/toplists/stats）。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);
  const iso = "2026-02-01T00:00:00Z";
  const insertTournament = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 1, ?)"
  );
  insertTournament.run(8, "新赛事", "draft", iso);
  insertTournament.run(9, "联赛", "registering", iso);
  const seedReadModel = sqlite.prepare(
    "INSERT INTO public_read_model (kind, model_key, body) VALUES (?, ?, ?)"
  );
  for (const tid of [8, 9]) {
    for (const kind of ["standings", "toplists", "stats"]) {
      seedReadModel.run(kind, String(tid), "{}");
    }
  }
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };

// 请求路径只要碰 DO 就抛错：发布/回退/删除都必须只入队，不做预热。
const computeThatMustNotBeCalled = {
  idFromName: () => {
    throw new Error("请求路径不应直调 DO");
  },
  get: () => {
    throw new Error("请求路径不应直调 DO");
  },
} as never;

function recordingCtx() {
  const waits: Promise<unknown>[] = [];
  return {
    waits,
    ctx: {
      waitUntil: (p: Promise<unknown>) => {
        waits.push(p);
      },
      passThroughOnException: () => {},
    } as never,
  };
}

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

const readModelRows = (sqlite: DatabaseSync, tid: number): number =>
  sqlGet<{ n: number }>(
    sqlite,
    "SELECT COUNT(*) AS n FROM public_read_model WHERE model_key = ?",
    String(tid)
  )!.n;

const post = (env: Env, path: string, body: unknown, ctx: unknown) =>
  app.request(path, { method: "POST", headers: AUTH, body: JSON.stringify(body) }, env, ctx);

// 读模型清行语句直接抛错：模拟 D1 清理失败。
// 只拦 DELETE FROM public_read_model，其它语句照常走。
function dbFailingOnReadModelDelete(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (sql.includes("DELETE FROM public_read_model")) {
            throw new Error("D1 清理失败");
          }
          return target.prepare(sql);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as D1Database;
}

describe("生命周期：发布/回退/删除", () => {
  it("发布到 registering：入队全量重建，不直调 DO、不挂 waitUntil", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    const { ctx, waits } = recordingCtx();

    const res = await post(env, "/api/admin/tournaments/8/transition", { to: "registering" }, ctx);

    expect(res.status).toBe(200);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=all&tid=8", status: "pending" },
      { kind: "read-model", payload: "rebuild=feed&tid=8", status: "pending" },
    ]);
    expect(waits).toEqual([]);
    expect(sqlGet(sqlite, "SELECT status FROM tournament WHERE id = 8")).toEqual({
      status: "registering",
    });
  });

  it("registering → draft：状态更新前清掉该赛事读模型行，别的赛事不受影响", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE tournament SET status = 'registering' WHERE id = 8").run();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await post(env, "/api/admin/tournaments/8/transition", { to: "draft" }, recordingCtx().ctx);

    expect(res.status).toBe(200);
    expect(readModelRows(sqlite, 8)).toBe(0);
    expect(readModelRows(sqlite, 9)).toBe(3);
    expect(sqlGet(sqlite, "SELECT status FROM tournament WHERE id = 8")).toEqual({
      status: "draft",
    });
  });

  it("registering → draft 清行失败：500 且状态不变、读模型行还在", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE tournament SET status = 'registering' WHERE id = 8").run();
    env.DB = dbFailingOnReadModelDelete(env.DB as D1Database);

    const res = await post(env, "/api/admin/tournaments/8/transition", { to: "draft" }, recordingCtx().ctx);

    expect(res.status).toBe(500);
    expect(sqlGet(sqlite, "SELECT status FROM tournament WHERE id = 8")).toEqual({
      status: "registering",
    });
    expect(readModelRows(sqlite, 8)).toBe(3);
    expect(readModelRows(sqlite, 9)).toBe(3);
  });

  it("running → archived：归档后入队全量重建", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE tournament SET status = 'running' WHERE id = 8").run();
    // 归档要生成快照：至少得有两支参赛队（buildSnapshot 对空赛事会拒绝）
    for (const id of [10, 11]) {
      sqlite
        .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, '2026-02-01T00:00:00Z')")
        .run(id, `队${id}`);
    }
    for (const [entryId, teamId] of [
      [600, 10],
      [601, 11],
    ] as const) {
      sqlite
        .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 8, ?, ?)")
        .run(entryId, teamId, entryId - 599);
    }
    env.COMPUTE = computeThatMustNotBeCalled;
    const { ctx, waits } = recordingCtx();

    const res = await post(env, "/api/admin/tournaments/8/transition", { to: "archived" }, ctx);

    expect(res.status).toBe(200);
    expect(sqlGet(sqlite, "SELECT status FROM tournament WHERE id = 8")).toEqual({
      status: "archived",
    });
    expect(sqlGet(sqlite, "SELECT tournament_id FROM tournament_snapshot WHERE tournament_id = 8")).toEqual({
      tournament_id: 8,
    });
    const queued = jobs(sqlite);
    expect(queued).toHaveLength(2);
    const scan = queued.find((j) => j.kind === "injury-recalc");
    expect(scan?.status).toBe("pending");
    expect(JSON.parse(scan!.payload)).toMatchObject({
      scope: "tournament",
      trigger: "tournament_archive",
      tournamentId: 8,
      readModelQueries: ["rebuild=all&tid=8"],
    });
    expect(queued.find((j) => j.kind === "read-model")).toEqual({
      kind: "read-model",
      payload: "rebuild=feed&tid=8",
      status: "pending",
    });
    expect(waits).toEqual([]);
  });

  it("DELETE：先清该赛事读模型行再删赛事，别的赛事不受影响", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await app.request(
      "/api/admin/tournaments/8",
      { method: "DELETE", headers: AUTH },
      env,
      recordingCtx().ctx
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(sqlGet(sqlite, "SELECT id FROM tournament WHERE id = 8")).toBeUndefined();
    expect(readModelRows(sqlite, 8)).toBe(0);
    expect(readModelRows(sqlite, 9)).toBe(3);
  });

  it("DELETE 清行失败：500 且不删赛事、不丢读模型行", async () => {
    const { env, sqlite } = freshEnv();
    env.DB = dbFailingOnReadModelDelete(env.DB as D1Database);

    const res = await app.request(
      "/api/admin/tournaments/8",
      { method: "DELETE", headers: AUTH },
      env,
      recordingCtx().ctx
    );

    expect(res.status).toBe(500);
    expect(sqlGet(sqlite, "SELECT id FROM tournament WHERE id = 8")).toEqual({ id: 8 });
    expect(readModelRows(sqlite, 8)).toBe(3);
    expect(readModelRows(sqlite, 9)).toBe(3);
  });
});

describe("整点 cron 的读模型兜底", () => {
  it("整点只入队 cron-hourly，不直接跑重任务", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    const { ctx, waits } = recordingCtx();

    (app as unknown as {
      scheduled(e: { cron: string }, env: Env, ctx: unknown): void;
    }).scheduled({ cron: "0 * * * *" }, env, ctx);
    await Promise.allSettled(waits);

    expect(jobs(sqlite)).toEqual([
      { kind: "cron-hourly", payload: "hourly", status: "pending" },
    ]);
  });

  it("*/5 自举执行器并入队 feed 重建，scheduled 里不跑重任务", async () => {
    const { env, sqlite } = freshEnv();
    const ensured: string[] = [];
    env.JOB_RUNNER = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string) => {
          ensured.push(url);
          return new Response("ok");
        },
      }),
    };
    env.COMPUTE = computeThatMustNotBeCalled;
    const { ctx, waits } = recordingCtx();

    (app as unknown as {
      scheduled(e: { cron: string }, env: Env, ctx: unknown): void;
    }).scheduled({ cron: "*/5 * * * *" }, env, ctx);
    await Promise.allSettled(waits);

    expect(waits).toHaveLength(1);
    expect(ensured).toEqual(["https://job-runner.internal/ensure"]);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
  });

  it("runHourlyCron 只入队 cron-task 链，不直接入队 sweep 扫描或 read-model", async () => {
    const { env, sqlite } = freshEnv();
    // 只让 enqueueReadModelRebuild 认为有 COMPUTE；runHourlyCron 本身不应碰这个绑定。
    env.COMPUTE = {} as never;

    await runHourlyCron(env as never);

    // sweep 入队与 read-model 由 cron-task 执行器负责，协调器只写 6 条链。
    expect(jobs(sqlite).map((job) => job.kind)).toEqual([
      "cron-task",
      "cron-task",
      "cron-task",
      "cron-task",
      "cron-task",
      "cron-task",
    ]);
  });
});
