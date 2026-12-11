// 赛事级结算写闸门（T4b）：只要同一赛事还有 finish_job 在 pending/running，
// 会跟后台终场链（积分重算/晋级/自动补位/伤停）抢数据的写操作一律 409 stage_settling。
// 这里钉四件事：
//   1) 列出的写路径全部被挡，且响应形状固定（{ error } + cache-control: no-store）
//   2) 读、开赛 start、终场 finish、live 场次事件不被挡
//   3) 别家赛事的写不受本赛事任务影响
//   4) 非拦截路径不追加结算查询；拦截路径只多一条 finish_job 查询
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, sqlGet } from "./d1";

type Env = Record<string, unknown>;

const ISO = "2026-01-01T00:00:00Z";
const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };

// 赛事 7：循环赛阶段 70（800 待开打 / 801 进行中 / 802 已完赛）+ 阶段 71（空名册，可加人）。
// 赛事 8 用来验证结算闸门只对本赛事生效。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);

  for (const [id, name] of [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, ISO);
  }
  const t = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
  );
  t.run(7, "联赛", "round_robin", ISO);
  t.run(8, "别的赛事", "round_robin", ISO);

  const s = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)"
  );
  s.run(70, 7, "round_robin", 1, "循环赛");
  s.run(71, 7, "round_robin", 2, "排名赛");
  s.run(80, 8, "round_robin", 1, "循环赛");

  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, NULL)"
  );
  e.run(500, 7, 10, 1);
  e.run(501, 7, 11, 2);
  e.run(502, 7, 12, 3);
  e.run(503, 7, 13, 4);
  e.run(600, 8, 10, 1);
  e.run(601, 8, 11, 2);

  const m = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, '')`
  );
  m.run(800, 70, 1, 1, 500, 501, "pending");
  m.run(801, 70, 1, 2, 502, 503, "live");
  m.run(802, 70, 1, 3, 500, 502, "finished");
  m.run(900, 80, 1, 1, 600, 601, "pending");

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

function seedJob(sqlite: DatabaseSync, status: "pending" | "running" | "done" = "pending") {
  sqlite
    .prepare(
      `INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, created_at, updated_at)
       VALUES (70, 7, 1, ?, 'standings', ?, ?)`
    )
    .run(status, ISO, ISO);
}

const setJobStatus = (sqlite: DatabaseSync, status: "pending" | "running" | "done") =>
  sqlite.prepare("UPDATE finish_job SET status = ?, updated_at = ? WHERE stage_id = 70").run(status, ISO);

const send = (env: Env, method: string, path: string, body?: unknown) =>
  app.request(
    path,
    {
      method,
      headers: AUTH,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env
  );

const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

// 包一层 DB：记录所有 prepare 的 SQL，用来证明闸门只在拦截路径上加查询。
function withQueryLog(env: Env) {
  const queries: string[] = [];
  const db = env.DB as unknown as D1Database;
  const wrapped = {
    prepare(sql: string) {
      queries.push(sql);
      return db.prepare(sql);
    },
    batch(stmts: unknown[]) {
      return db.batch(stmts as never);
    },
  } as unknown as D1Database;
  return { env: { ...env, DB: wrapped } as Env, queries };
}

const gateQueries = (queries: string[]) =>
  queries.filter((sql) => sql.includes("FROM finish_job WHERE tournament_id"));

// 每个请求都会先按 session 查一次 user（全局中间件，与闸门无关）：成本对比只看业务查询
const businessQueries = (queries: string[]) => queries.filter((sql) => !sql.includes("FROM user WHERE id = ?"));

describe("赛事级结算闸门：被挡的写", () => {
  it("finish_job pending：阶段/名册/重算/状态/窗口/场次删改一律 409 stage_settling", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "pending");

    const cases: [string, string, unknown?][] = [
      ["POST", "/api/admin/tournaments/7/stages", { kind: "round_robin" }],
      ["POST", "/api/admin/tournaments/7/stages/70/generate", {}],
      ["POST", "/api/admin/tournaments/7/stages/70/slots", { slots: [] }],
      ["PUT", "/api/admin/tournaments/7/stages/70/slots/1", { week: 1, day: 1, time: "20:00" }],
      ["POST", "/api/admin/tournaments/7/stages/70/draw", {}],
      ["POST", "/api/admin/tournaments/7/stages/70/complete-double", {}],
      ["DELETE", "/api/admin/tournaments/7/stages/70/matches"],
      ["POST", "/api/admin/tournaments/7/stages/71/entries", { entryIds: [500] }],
      ["DELETE", "/api/admin/tournaments/7/stages/71/entries/500"],
      ["POST", "/api/admin/tournaments/7/entries", { teamId: 10 }],
      ["PATCH", "/api/admin/tournaments/7/entries/500/deduction", { items: [] }],
      ["DELETE", "/api/admin/tournaments/7/entries/500"],
      ["POST", "/api/admin/tournaments/7/rebuild-standings", {}],
      ["POST", "/api/admin/tournaments/7/transition", { to: "archived" }],
      ["POST", "/api/admin/tournaments/7/windows/1/schedule/commit", {}],
      ["DELETE", "/api/admin/tournaments/7/windows/1/schedule"],
      ["POST", "/api/admin/tournaments/7/windows/1/publish", {}],
      ["POST", "/api/admin/tournaments/7/windows/1/unlock", {}],
      ["POST", "/api/admin/tournaments/7/windows/1/restore/1", {}],
      ["DELETE", "/api/admin/tournaments/7/matches/800"],
      ["PATCH", "/api/admin/tournaments/7/matches/800/kickoff", { week: 2, day: 3, time: "20:00" }],
      ["DELETE", "/api/admin/tournaments/7"],
      ["DELETE", "/api/admin/matches/800"],
      ["POST", "/api/admin/matches/802/events", { type: "goal", entryId: 500, minute: 10 }],
      ["PUT", "/api/admin/matches/802/events/1", { type: "goal", entryId: 500, minute: 10 }],
      ["DELETE", "/api/admin/matches/802/events/1"],
    ];

    for (const [method, path, body] of cases) {
      const res = await send(env, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(await res.json(), `${method} ${path}`).toEqual({ error: "stage_settling" });
      expect(res.headers.get("cache-control"), `${method} ${path}`).toBe("no-store");
    }
  });

  it("running 同样算结算中；done 后同一写放行到正常流程", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "running");
    const blocked = await send(env, "POST", "/api/admin/tournaments/7/rebuild-standings", {});
    expect(blocked.status).toBe(409);
    expect(await errorOf(blocked)).toBe("stage_settling");

    setJobStatus(sqlite, "done");
    const allowed = await send(env, "POST", "/api/admin/tournaments/7/rebuild-standings", {});
    expect(allowed.status).toBe(200);
    expect(await errorOf(allowed)).toBeUndefined();
  });

  it("别的赛事的任务不挡本赛事的写（任务按 tournament_id 归属）", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "pending");
    // 赛事 8 没有任务：删它的场次照常走到路由（200）
    const res = await send(env, "DELETE", "/api/admin/matches/900");
    expect(res.status).not.toBe(409);
  });
});

describe("赛事级结算闸门：放行的读与比赛进行中的写", () => {
  it("读接口不受影响", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "pending");
    for (const path of [
      "/api/admin/tournaments/7",
      "/api/admin/tournaments/7/standings",
      "/api/admin/tournaments/7/finish-jobs",
      "/api/admin/tournaments/7/windows",
      "/api/admin/tournaments/7/matches",
      "/api/admin/matches/800/events",
    ]) {
      const res = await send(env, "GET", path);
      expect(res.status, path).toBe(200);
    }
  });

  it("开赛 / 终场 / live 场次事件都不挡", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "pending");

    const start = await send(env, "POST", "/api/admin/matches/800/start");
    expect(start.status).toBe(200);

    const liveEvent = await send(env, "POST", "/api/admin/matches/801/events", {
      type: "goal",
      entryId: 502,
      minute: 10,
    });
    expect(liveEvent.status, "live 事件").not.toBe(409);
    expect(await errorOf(liveEvent)).toBeUndefined();

    const finish = await send(env, "POST", "/api/admin/matches/800/finish", {
      scoreHome: 2,
      scoreAway: 1,
    });
    expect(finish.status, "终场").toBe(202);
    expect(await errorOf(finish)).toBeUndefined();
  });

  it("窗口 preview 是只读：不挡", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "pending");
    const res = await send(env, "POST", "/api/admin/tournaments/7/windows/1/schedule/preview", {});
    expect(res.status).not.toBe(409);
  });
});

describe("赛事级结算闸门：查询成本", () => {
  it("非拦截路径不追加查询；拦截路径只多一条 finish_job 查询", async () => {
    const base = freshEnv();
    seedJob(base.sqlite, "pending");
    const { env, queries } = withQueryLog(base.env);

    // 允许的写（改名）不落结算查询
    const patched = await send(env, "PATCH", "/api/admin/tournaments/7", { name: "改个名" });
    expect(patched.status).toBe(200);
    expect(gateQueries(queries)).toHaveLength(0);
    const before = businessQueries(queries).length;

    // 被挡的写先解析赛事，再查一次 finish_job，命中即返回，不进入路由
    const blocked = await send(env, "POST", "/api/admin/tournaments/7/stages/70/generate", {});
    expect(blocked.status).toBe(409);
    expect(gateQueries(queries)).toHaveLength(1);
    expect(businessQueries(queries).length).toBe(before + 1);
  });

  it("match 路径把「查所属赛事」压成一条 JOIN 查询", async () => {
    const base = freshEnv();
    seedJob(base.sqlite, "pending");
    const { env, queries } = withQueryLog(base.env);

    const blocked = await send(env, "POST", "/api/admin/matches/802/events", {
      type: "goal",
      entryId: 500,
      minute: 10,
    });
    expect(blocked.status).toBe(409);
    const joinQueries = queries.filter(
      (sql) => sql.includes("JOIN stage") && sql.includes("WHERE m.id")
    );
    expect(joinQueries).toHaveLength(1);
    expect(gateQueries(queries)).toHaveLength(1);
  });
});

// 闸门不该顺手改库：命中 409 时 finish_job 与比赛状态原样不动。
describe("赛事级结算闸门：只拦不写", () => {
  it("命中 409 不改 finish_job / match", async () => {
    const { env, sqlite } = freshEnv();
    seedJob(sqlite, "pending");
    const jobBefore = sqlGet<{ status: string; updated_at: string }>(
      sqlite,
      "SELECT status, updated_at FROM finish_job WHERE stage_id = 70"
    );
    const matchBefore = sqlGet<{ status: string }>(sqlite, "SELECT status FROM match WHERE id = 800");

    await send(env, "DELETE", "/api/admin/tournaments/7/matches/800");

    expect(
      sqlGet<{ status: string; updated_at: string }>(
        sqlite,
        "SELECT status, updated_at FROM finish_job WHERE stage_id = 70"
      )
    ).toEqual(jobBefore);
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM match WHERE id = 800")).toEqual(
      matchBefore
    );
  });
});
