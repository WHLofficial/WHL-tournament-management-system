// Task 6：feed 读路径、/home 拆分与守卫式 miss 入队。
// 钉住：
//   1) /feed（无 before）读 feed/0，10s 缓存；withReactions=1 才返回 reactions；
//   2) miss 不裸 readModelMiss：unseeded → 全量 seed，seeded 但缺 feed/0 → top 刷新，均受退避/去重守卫；
//   3) /home?feed=0 跳过 feed/reactions，不因 feed 缺失 503；默认 /home 形状保持兼容；
//   4) ?before 仍 live；坏 feed/0 不 500；
//   5) Home.tsx 三请求拆分与 withReadModelRetry 接线。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { FeedItemDTO } from "../shared/news";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";

const feedMock = vi.hoisted(() => ({
  buildFeed: vi.fn(),
  buildWeekly: vi.fn(),
}));

vi.mock("../worker/lib/feedNews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/feedNews")>();
  return {
    ...actual,
    buildFeed: feedMock.buildFeed,
    buildWeekly: feedMock.buildWeekly,
    buildRoundRecap: vi.fn(),
  };
});

const interactMock = vi.hoisted(() => ({ buildReactionCounts: vi.fn() }));

vi.mock("../worker/routes/interact", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/routes/interact")>();
  return {
    ...actual,
    buildReactionCounts: interactMock.buildReactionCounts,
  };
});

const buildFeed = feedMock.buildFeed;
const buildWeekly = feedMock.buildWeekly;
const buildReactionCounts = interactMock.buildReactionCounts;

const item = (i: number): FeedItemDTO => ({
  id: `match:${900000 + i}`,
  kind: "match",
  at: "2026-03-01T10:00:00Z",
  title: `快讯 ${i}`,
  body: `正文 ${i}`,
});

const allItems = Array.from({ length: 60 }, (_, i) => item(i));

// pubCache：match 恒 miss，保证每次请求都走真实 D1 路径；put 吃掉 clone。
(globalThis as unknown as { caches: unknown }).caches = {
  default: { match: async () => undefined, put: async () => {} },
};

beforeEach(() => {
  buildFeed.mockReset();
  buildFeed.mockImplementation(async (_db: unknown, opts?: { limit?: number }) =>
    allItems.slice(0, opts?.limit ?? 15),
  );
  buildWeekly.mockReset();
  buildReactionCounts.mockReset();
  buildReactionCounts.mockImplementation(async (_db: unknown, ids: string[]) => {
    const out: Record<string, { fire: number }> = {};
    for (const id of ids) out[id] = { fire: 1 };
    return out;
  });
});

type Env = Record<string, unknown>;
type JobRow = { kind: string; payload: string; status: string };

// 与 home.route.test.ts 同款夹具：running 赛事 7 + draft 赛事 8、pending 比赛 801、两条公告。
function freshEnv() {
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

const computeThatMustNotBeCalled = {
  idFromName: () => {
    throw new Error("请求路径不应调用 DO");
  },
  get: () => {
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

const seedMeta = (sqlite: DatabaseSync, key: string, value: string) =>
  sqlite.prepare("INSERT INTO feed_meta (key, value) VALUES (?, ?)").run(key, value);

function seedFeed(sqlite: DatabaseSync, items: FeedItemDTO[]) {
  sqlite
    .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
    .run(JSON.stringify({ items }));
  const insertItem = sqlite.prepare(
    "INSERT INTO feed_item (id, segment, at, body) VALUES (?, ?, ?, ?)",
  );
  items.forEach((it, i) => {
    const segment = i < 30 ? "tournament:7" : i < 50 ? "tournament:8" : "weekly";
    insertItem.run(it.id, segment, it.at, JSON.stringify(it));
  });
}

type FeedBody = { items: FeedItemDTO[]; reactions?: Record<string, Record<string, number>> };
type HomeBody = {
  tournaments: { id: number }[];
  upcoming: { matchId: number }[];
  announcement: { id: number; title: string } | null;
  feed: FeedItemDTO[];
  reactions: Record<string, Record<string, number>>;
};

describe("/api/public/feed 读路径", () => {
  it("命中 feed/0：limit=3、x-read-model=d1、10 秒缓存，buildFeed/buildWeekly 零调用", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems);

    const res = await get(env, "/api/public/feed?limit=3");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("public, max-age=10");
    const body = (await res.json()) as FeedBody;
    expect(body.items.map((i) => i.id)).toEqual(["match:900000", "match:900001", "match:900002"]);
    expect(buildFeed).not.toHaveBeenCalled();
    expect(buildWeekly).not.toHaveBeenCalled();
  });

  it("withReactions=1 对返回 id 调 buildReactionCounts 并返回 reactions；无参数保持 {items}", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems);

    const res = await get(env, "/api/public/feed?limit=3&withReactions=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as FeedBody;
    expect(body.items).toHaveLength(3);
    expect(body.reactions).toEqual({
      "match:900000": { fire: 1 },
      "match:900001": { fire: 1 },
      "match:900002": { fire: 1 },
    });
    expect(buildReactionCounts).toHaveBeenCalledWith(env.DB, [
      "match:900000",
      "match:900001",
      "match:900002",
    ]);
    expect(buildFeed).not.toHaveBeenCalled();

    buildReactionCounts.mockClear();
    const plain = await get(env, "/api/public/feed?limit=3");
    const plainBody = (await plain.json()) as Record<string, unknown>;
    expect(Object.keys(plainBody)).toEqual(["items"]);
    expect(buildReactionCounts).not.toHaveBeenCalled();
  });

  it("无 COMPUTE 的 live 回退也支持 withReactions=1", async () => {
    const { env, sqlite } = freshEnv();
    buildFeed.mockResolvedValueOnce([item(0), item(1), item(2)]);

    const res = await get(env, "/api/public/feed?limit=3&withReactions=1");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBeNull();
    const body = (await res.json()) as FeedBody;
    expect(body.items.map((i) => i.id)).toEqual(["match:900000", "match:900001", "match:900002"]);
    expect(body.reactions).toEqual({
      "match:900000": { fire: 1 },
      "match:900001": { fire: 1 },
      "match:900002": { fire: 1 },
    });
    expect(buildFeed).toHaveBeenCalledWith(env.DB, { limit: 3 });
    expect(buildReactionCounts).toHaveBeenCalledWith(env.DB, [
      "match:900000",
      "match:900001",
      "match:900002",
    ]);
    expect(jobs(sqlite)).toEqual([]);
  });

  it("?before 仍走 live buildFeed，不读 D1、不入队", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems);
    buildFeed.mockResolvedValueOnce([item(30)]);

    const res = await get(env, "/api/public/feed?limit=30&before=2026-03-01T00%3A00%3A00.000Z");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBeNull();
    expect(buildFeed).toHaveBeenCalledWith(env.DB, {
      limit: 30,
      before: "2026-03-01T00:00:00.000Z",
    });
    const body = (await res.json()) as FeedBody;
    expect(body.items.map((i) => i.id)).toEqual(["match:900030"]);
    expect(jobs(sqlite)).toEqual([]);
  });

  it("?before 搭配 withReactions=1：仍 live 现算，并按返回 items 计算 reactions", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems);
    buildFeed.mockResolvedValueOnce([item(30), item(31)]);

    const res = await get(
      env,
      "/api/public/feed?limit=2&before=2026-03-01T00%3A00%3A00.000Z&withReactions=1",
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBeNull();
    expect(buildFeed).toHaveBeenCalledWith(env.DB, {
      limit: 2,
      before: "2026-03-01T00:00:00.000Z",
    });
    const body = (await res.json()) as FeedBody;
    expect(body.items.map((i) => i.id)).toEqual(["match:900030", "match:900031"]);
    expect(body.reactions).toEqual({
      "match:900030": { fire: 1 },
      "match:900031": { fire: 1 },
    });
    expect(buildReactionCounts).toHaveBeenCalledWith(env.DB, ["match:900030", "match:900031"]);
    expect(jobs(sqlite)).toEqual([]);
  });

  it.each(["{ 不是 JSON", "{}", "null", '{"items":null}'])(
    "坏 feed/0 body（%s）当 miss 处理：/feed 返回 503 不 500",
    async (badBody) => {
      const { env, sqlite } = freshEnv();
      env.COMPUTE = computeThatMustNotBeCalled;
      sqlite
        .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
        .run(badBody);

      const res = await get(env, "/api/public/feed");

      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("10");
      expect(await res.json()).toEqual({
        error: "read_model_missing",
        message: "数据准备中，请稍后重试",
      });
      expect(jobs(sqlite)).toEqual([
        { kind: "read-model", payload: "rebuild=feed", status: "pending" },
      ]);
      expect(buildFeed).not.toHaveBeenCalled();
    },
  );

  it("items 数组里坏元素（null/非对象/无字符串 id）被过滤，不因 map(i=>i.id) 抛 500", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    const good = item(5);
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
      .run(JSON.stringify({ items: [null, "bad", 42, [], { id: 99 }, { title: "无 id" }, good] }));

    const res = await get(env, "/api/public/feed?limit=10&withReactions=1");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    const body = (await res.json()) as FeedBody;
    expect(body.items).toEqual([good]);
    expect(body.reactions).toEqual({ [good.id]: { fire: 1 } });
    expect(buildReactionCounts).toHaveBeenCalledWith(env.DB, [good.id]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("过滤后为空数组仍算读模型命中：{\"items\":[null]} 返回 200 空 items，不 500 不 503", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
      .run(JSON.stringify({ items: [null] }));

    const res = await get(env, "/api/public/feed?withReactions=1");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    const body = (await res.json()) as FeedBody;
    expect(body.items).toEqual([]);
    expect(body.reactions).toEqual({});
    expect(buildFeed).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });
});

describe("feed 读模型 miss 的受守卫入队", () => {
  it("未 seeded 的 /feed miss：503 + 只入队一条 rebuild=feed，退避期内第二次不重复写", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const first = await get(env, "/api/public/feed");
    expect(first.status).toBe(503);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("retry-after")).toBe("10");
    expect(await first.json()).toEqual({
      error: "read_model_missing",
      message: "数据准备中，请稍后重试",
    });
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
    expect(sqlGet<{ value: string }>(sqlite, "SELECT value FROM feed_meta WHERE key = 'seed_attempts'")?.value).toBe("1");
    expect(buildFeed).not.toHaveBeenCalled();

    const second = await get(env, "/api/public/feed");
    expect(second.status).toBe(503);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
    expect(sqlGet<{ value: string }>(sqlite, "SELECT value FROM feed_meta WHERE key = 'seed_attempts'")?.value).toBe("1");
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("seeded 但 feed/0 缺失的 /feed miss：只入队一条 rebuild=feed&top=1，60 秒内不重复", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedMeta(sqlite, "seeded", "1");

    const first = await get(env, "/api/public/feed");
    expect(first.status).toBe(503);
    expect(await first.json()).toEqual({
      error: "read_model_missing",
      message: "数据准备中，请稍后重试",
    });
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed&top=1", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();

    const second = await get(env, "/api/public/feed");
    expect(second.status).toBe(503);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed&top=1", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("seeded 但 feed/0 坏行的 /feed miss：走 top=1 刷新，不重新全量 seed", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedMeta(sqlite, "seeded", "1");
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('feed', '0', ?)")
      .run("{ 不是 JSON");

    const res = await get(env, "/api/public/feed");

    expect(res.status).toBe(503);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed&top=1", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("默认 /home 的 miss 走同一守卫：未 seeded 只写一条 rebuild=feed，不重复", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const first = await get(env, "/api/public/home?limit=16");
    expect(first.status).toBe(503);
    expect(first.headers.get("retry-after")).toBe("10");
    expect(await first.json()).toEqual({
      error: "read_model_missing",
      message: "数据准备中，请稍后重试",
    });
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();

    const second = await get(env, "/api/public/home?limit=16");
    expect(second.status).toBe(503);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();
  });

  it("默认 /home 的 seeded miss 只入队一条 rebuild=feed&top=1", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedMeta(sqlite, "seeded", "1");

    const res = await get(env, "/api/public/home?limit=16");
    expect(res.status).toBe(503);
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=feed&top=1", status: "pending" },
    ]);
    expect(buildFeed).not.toHaveBeenCalled();
  });
});

describe("/api/public/home 拆分", () => {
  it("?feed=0 跳过 feed/reactions：返回空 feed/reactions、300 秒缓存，不调构建器也不碰 DO", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await get(env, "/api/public/home?feed=0&limit=2");

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("x-read-model")).toBeNull();
    const body = (await res.json()) as HomeBody;
    expect(body.tournaments.map((t) => t.id)).toEqual([7]);
    expect(body.upcoming.map((u) => u.matchId)).toEqual([801]);
    expect(body.announcement).toMatchObject({ id: 2, title: "新公告" });
    expect(body.feed).toEqual([]);
    expect(body.reactions).toEqual({});
    expect(buildFeed).not.toHaveBeenCalled();
    expect(buildReactionCounts).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([]);
  });

  it("默认 /home 保持含 feed/reactions 的响应形状与 300 秒缓存", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = computeThatMustNotBeCalled;
    seedFeed(sqlite, allItems);

    const res = await get(env, "/api/public/home?limit=16");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await res.json()) as HomeBody;
    expect(Object.keys(body).sort()).toEqual([
      "announcement",
      "feed",
      "reactions",
      "tournaments",
      "upcoming",
    ]);
    expect(body.feed).toHaveLength(16);
    expect(body.feed[0].id).toBe("match:900000");
    expect(Object.keys(body.reactions)).toEqual(body.feed.map((i) => i.id));
    expect(buildReactionCounts).toHaveBeenCalledWith(env.DB, body.feed.map((i) => i.id));
    expect(buildFeed).not.toHaveBeenCalled();
  });
});

describe("Home.tsx 三请求拆分（静态断言）", () => {
  const home = readFileSync("src/pages/Home.tsx", "utf8");

  it("并行请求 /home?feed=0、/feed?withReactions=1（均包 withReadModelRetry）与 /live", () => {
    expect(home).toMatch(
      /withReadModelRetry\(\(\) =>[\s\S]{0,500}?"\/api\/public\/home\?feed=0&limit=16"/,
    );
    expect(home).toMatch(
      /withReadModelRetry\(\(\) =>[\s\S]{0,500}?"\/api\/public\/feed\?limit=16&withReactions=1"/,
    );
    expect(home).toMatch(/api<\{ live: LiveDTO\[\] \}>\("\/api\/public\/live"\)/);
    // 不再让 feed 走默认 /home 聚合
    expect(home).not.toContain("/api/public/home?limit=16");
  });

  it("首页壳用 /home 结果，feed/reactions 用 /feed 结果", () => {
    expect(home).toContain("setList(h.tournaments)");
    expect(home).toContain("setUpcoming(h.upcoming)");
    expect(home).toContain("setAnnouncement(h.announcement)");
    expect(home).toContain("setFeed(f.items)");
    expect(home).toContain("setReactions(f.reactions)");
    expect(home).toContain("setLiveList(l.live)");
  });
});
