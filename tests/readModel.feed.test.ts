// P2-B（plan 2026-12-09-free-phase2 §P2-B）：feed 全局读模型 + /feed、/home 改读 D1。
// 口径：
//   1) ComputeDO rebuild=feed 不需要 tid，body={items: buildFeed(limit:50)}，
//      写 public_read_model(kind='feed', model_key='0') 与 DO storage read:feed:0；
//   2) /feed（无 before）与 /home 命中读模型时只做 D1 单行 + slice，请求路径不调用 buildFeed；
//   3) 有 COMPUTE 且 miss：只入队一行 read-model rebuild=feed 并 503（请求不碰 DO）；
//   4) 带 before 翻页与无 COMPUTE 环境仍走 live buildFeed（P2-B 已知残留，不假装 Free-safe）。
// 这里整体 mock 掉 lib/feedNews：请求路径上「不该发生的构建」靠零调用断言钉死。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { FeedItemDTO } from "../shared/news";
import app from "../worker/index";
import { readReadModel } from "../worker/lib/read-model";
import { applyMigrations, createTestD1, createTestKV, sqlAll } from "./d1";
import { computeDo, freshEnv as freshDoEnv } from "./readModelFixtures";

const feedMock = vi.hoisted(() => ({ buildFeed: vi.fn() }));

vi.mock("../worker/lib/feedNews", () => ({
  buildFeed: feedMock.buildFeed,
  buildWeekly: vi.fn(),
  buildRoundRecap: vi.fn(),
}));

const buildFeed = feedMock.buildFeed;

const item = (i: number): FeedItemDTO => ({
  id: `match:${900000 + i}`,
  kind: "match",
  at: "2026-03-01T10:00:00Z",
  title: `快讯 ${i}`,
  body: `正文 ${i}`,
});

const allItems = Array.from({ length: 60 }, (_, i) => item(i));

// /feed 与 /home 仍挂 pubCache(300)：match 恒 miss，把边缘缓存桩成空壳，
// 断言看的仍是真实 D1 路径；put 吃掉 clone，避免测试环境报 caches 未定义。
(globalThis as unknown as { caches: unknown }).caches = {
  default: { match: async () => undefined, put: async () => {} },
};

beforeEach(() => {
  buildFeed.mockReset();
  // 默认按真实 buildFeed 的 limit 语义裁切，方便断言「命中不调用 / 回退按 limit 现算」。
  buildFeed.mockImplementation(async (_db: unknown, opts?: { limit?: number }) =>
    allItems.slice(0, opts?.limit ?? 15),
  );
});

type Env = Record<string, unknown>;
type JobRow = { kind: string; payload: string; status: string };

// 与 tests/home.route.test.ts 同款夹具：running 赛事 7 + draft 赛事 8（草稿任何一段都不该出现），
// 一条 active 公告、一场 pending 比赛供 upcoming 段使用。
function freshRouteEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, "管理员", "", "x", "admin", 0, 0);

  const iso = "2026-01-01T00:00:00Z";
  for (const [id, name] of [[10, "红队"], [11, "蓝队"]] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
  }
  for (const [id, name, status, created] of [
    [7, "联赛", "running", "2026-01-01T00:00:00Z"],
    [8, "筹备中", "draft", "2026-03-01T00:00:00Z"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 1, ?)")
      .run(id, name, status, created);
  }
  for (const [id, tid] of [[70, 7], [80, 8]] as const) {
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, 'round_robin', 1, '小组赛')").run(id, tid);
  }
  for (const [id, tid, team, seed] of [[500, 7, 10, 1], [501, 7, 11, 2], [700, 8, 10, 1], [701, 8, 11, 2]] as const) {
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)").run(id, tid, team, seed);
  }
  sqlite
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (800, 70, 1, 1, 500, 501, 3, 1, 'finished', '2026-03-01T10:00:00Z')")
    .run();
  sqlite.prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (801, 70, 2, 1, 501, 500, 'pending')").run();
  sqlite.prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (805, 80, 1, 1, 700, 701, 'pending')").run();

  const ann = sqlite.prepare(
    "INSERT INTO announcement (id, title, body, active, created_by, created_at, updated_at) VALUES (?, ?, '正文', ?, 1, ?, ?)",
  );
  ann.run(1, "旧公告", 0, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  ann.run(2, "新公告", 1, "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map()) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

// 请求路径只要碰 DO 就抛错：命中/未命中两条路径都必须不调用它。
const computeThatMustNotBeCalled = {
  idFromName: () => {
    throw new Error("请求路径不应调用 DO");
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

const get = (env: Env, path: string) => app.request(path, {}, env, recordingCtx().ctx);

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

const seedFeed = (sqlite: DatabaseSync, items: FeedItemDTO[]) =>
  sqlite
    .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
    .run(JSON.stringify({ items }));

type Home = {
  tournaments: { id: number }[];
  upcoming: { matchId: number }[];
  announcement: { id: number; title: string } | null;
  feed: FeedItemDTO[];
  reactions: Record<string, Record<string, number>>;
};

describe("ComputeDO rebuild=feed", () => {
  it("不需要 tid：写 feed/0 行与 read:feed:0，body 为 buildFeed(limit=50)", async () => {
    const { env, store, ctx } = freshDoEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=feed"),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed", tid: null, mid: null });
    expect(buildFeed).toHaveBeenCalledWith(env.DB, { limit: 50 });

    const body = JSON.parse((await readReadModel(env.DB, "feed", 0))!) as { items: FeedItemDTO[] };
    expect(body.items).toHaveLength(50);
    expect(body.items[0].id).toBe("match:900000");
    const stored = JSON.parse(store.get("read:feed:0")!) as { items: FeedItemDTO[] };
    expect(stored.items).toHaveLength(50);
  });

  it("缺 tid 仍只对 standings/toplists/stats 报错：feed 是唯一无需 tid 的种类", async () => {
    const { env, ctx } = freshDoEnv();
    const doInstance = computeDo(env, ctx);

    for (const kind of ["standings", "toplists", "stats"]) {
      const res = await doInstance.fetch(
        new Request(`https://compute.internal/rebuild?rebuild=${kind}`),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, message: "missing tid" });
    }
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("rebuild=all 不包含 feed：赛事级三件套口径不变", async () => {
    const { env, store, ctx } = freshDoEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=all&tid=8"),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kinds: ["standings", "toplists", "stats"] });
    expect(await readReadModel(env.DB, "feed", 0)).toBeNull();
    expect(store.has("read:feed:0")).toBe(false);
    expect(buildFeed).not.toHaveBeenCalled();
  });
});

describe("/api/public/feed 改读 D1 读模型", () => {
  it("命中：返回前 N 条、x-read-model=d1，且不调用 buildFeed", async () => {
    const { env, sqlite } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems.slice(0, 20));

    const res = await get(env, "/api/public/feed?limit=3");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await res.json()) as { items: FeedItemDTO[] };
    expect(body.items.map((i) => i.id)).toEqual(["match:900000", "match:900001", "match:900002"]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("limit 缺省 15、上限 50、下界 1（读模型按同一语义裁切）", async () => {
    const { env, sqlite } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems);

    const dflt = await get(env, "/api/public/feed");
    expect(((await dflt.json()) as { items: FeedItemDTO[] }).items).toHaveLength(15);

    const capped = await get(env, "/api/public/feed?limit=999");
    expect(((await capped.json()) as { items: FeedItemDTO[] }).items).toHaveLength(50);

    // 0.5 不能被 slice 成 0 条：live buildFeed 钳到 1，命中路径必须一致。
    const tinyFeed = await get(env, "/api/public/feed?limit=0.5");
    expect(((await tinyFeed.json()) as { items: FeedItemDTO[] }).items.map((i) => i.id)).toEqual([
      "match:900000",
    ]);
    const tinyHome = await get(env, "/api/public/home?limit=0.5");
    expect(((await tinyHome.json()) as Home).feed.map((i) => i.id)).toEqual(["match:900000"]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("读模型行损坏：当 miss 处理（503 + 入队），不 500、不现算", async () => {
    const { env, sqlite } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
      .run("{ 不是 JSON");

    const res = await get(env, "/api/public/feed");

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("有 COMPUTE 且 miss：503 + retry-after=10，只入队一行 rebuild=feed，不现算", async () => {
    const { env, sqlite } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/feed");

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("?before= 翻页仍走 live buildFeed（P2-B 已知残留）", async () => {
    const { env } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    buildFeed.mockResolvedValueOnce([item(30)]);

    const res = await get(
      env,
      "/api/public/feed?limit=30&before=2026-03-01T00%3A00%3A00.000Z",
    );

    expect(res.status).toBe(200);
    expect(buildFeed).toHaveBeenCalledWith(env.DB, {
      limit: 30,
      before: "2026-03-01T00:00:00.000Z",
    });
    const body = (await res.json()) as { items: FeedItemDTO[] };
    expect(body.items.map((i) => i.id)).toEqual(["match:900030"]);
  });
});

describe("/api/public/home 改读 D1 读模型", () => {
  it("命中：五段聚合原样返回、x-read-model=d1，feed 段不调用 buildFeed", async () => {
    const { env, sqlite } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems.slice(0, 20));

    const res = await get(env, "/api/public/home?limit=16");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await res.json()) as Home;
    expect(Object.keys(body).sort()).toEqual([
      "announcement",
      "feed",
      "reactions",
      "tournaments",
      "upcoming",
    ]);
    expect(body.feed).toHaveLength(16);
    expect(body.feed[0].id).toBe("match:900000");
    expect(body.tournaments.map((t) => t.id)).toEqual([7]);
    expect(body.upcoming.map((u) => u.matchId)).toEqual([801]);
    expect(body.announcement).toMatchObject({ id: 2, title: "新公告" });
    expect(body.reactions).toEqual({});
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("有 COMPUTE 且 miss：503 + 入队 rebuild=feed，不先跑其余聚合", async () => {
    const { env, sqlite } = freshRouteEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/home?limit=16");

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
  });

  it("无 COMPUTE（测试/本地）：/feed 与 /home 仍 live 回退，且不带 x-read-model", async () => {
    const { env } = freshRouteEnv();

    const feed = await get(env, "/api/public/feed?limit=5");
    expect(feed.status).toBe(200);
    expect(feed.headers.get("x-read-model")).toBeNull();
    expect(((await feed.json()) as { items: FeedItemDTO[] }).items).toHaveLength(5);
    expect(buildFeed).toHaveBeenCalledWith(env.DB, { limit: 5 });

    buildFeed.mockClear();
    const home = await get(env, "/api/public/home?limit=16");
    expect(home.status).toBe(200);
    expect(home.headers.get("x-read-model")).toBeNull();
    expect(((await home.json()) as Home).feed).toHaveLength(16);
    expect(buildFeed).toHaveBeenCalledWith(env.DB, { limit: 16 });
  });
});
